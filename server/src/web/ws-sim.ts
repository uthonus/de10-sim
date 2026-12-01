/**
 * High-speed Binary WebSocket bridge (`/ws/sim`).
 *
 * Downstream (Client -> Server):
 *   - Binary Frame (8 bytes): `[op:u8, 0:u8, a:u16le, b:u32le]`
 *       OP_SET_INPUTS (1) : a = SW[9:0], b = KEY[3:0] (Active-Low)
 *       OP_SET_FREQ   (2) : b = Hz (1, 10, 1000, 1000000, or 0 = Max Speed)
 *       OP_RUN        (3) : Resume / start clock
 *       OP_PAUSE      (4) : Pause clock
 *       OP_STEP       (5) : Single-step (b = cycle count, default 1)
 *       OP_RESET      (6) : Hard power-on reset
 *       OP_QUIT       (7) : Stop & dispose current session
 *       OP_PING       (8) : Ping -> triggers immediate 32-byte ACK frame
 *   - Text JSON Control Frame (lightweight lifecycle management):
 *       `{ "type": "load", "sessionId": "<uuid>", "freqHz"?: number, "sw"?: number, "key"?: number, "autoRun"?: boolean }`
 *       `{ "type": "stop" }`
 *
 * Upstream (Server -> Client):
 *   - Binary Frame (32 bytes): zero-copy pass-through from C++ harness (`LEDR`, `HEX0..5`,
 *     `cycles`, `simHz`, `SW`/`KEY` echo, `flags`), capped at 60 FPS with backpressure coalescing.
 *   - Text JSON Side-Channel:
 *       `{ "type": "status", "state": "ready"|"running"|"paused"|"finished"|"stopped"|"error", "sessionId": string|null, ... }`
 *       `{ "type": "log", "stream": "sim", "line": string, "timestamp": number }`
 */
import type { WebSocket, RawData } from 'ws';

import { COMMAND_SIZE, FRAME_RATE_HZ, FrameFlag, Op, type SimFrame } from '../sim/protocol.js';
import type { SimRunner } from '../sim/runner.js';
import type { EvictReason, SessionManager } from './session-manager.js';

const WS_OPEN = 1;
const WS_CLOSE_IDLE_OR_EVICT = 4000;
const MIN_PERIODIC_INTERVAL_MS = Math.floor(1000 / (FRAME_RATE_HZ + 2)); // ~16ms (60 FPS cap)
const MAX_WS_BUFFERED_BYTES = 64 * 1024;
const MAX_QUEUED_STARTUP_CMDS = 64;

export type LifecycleState = 'ready' | 'running' | 'paused' | 'finished' | 'stopped' | 'error';

export interface StatusMessage {
  readonly type: 'status';
  readonly state: LifecycleState;
  readonly sessionId: string | null;
  readonly reason?: EvictReason | 'capacity_full';
  readonly topModule?: string;
  readonly hasClock?: boolean;
  readonly message?: string;
}

export interface LogMessage {
  readonly type: 'log';
  readonly stream: 'sim';
  readonly line: string;
  readonly timestamp: number;
}

interface LoadControlMsg {
  readonly type: 'load';
  readonly sessionId: string;
  readonly freqHz?: number;
  readonly sw?: number;
  readonly key?: number;
  readonly autoRun?: boolean;
}

interface StopControlMsg {
  readonly type: 'stop';
}

type ClientControlMsg = LoadControlMsg | StopControlMsg;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseControlMsg(text: string): ClientControlMsg | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed['type'] !== 'string') return null;
  if (parsed['type'] === 'stop') return { type: 'stop' };
  if (parsed['type'] === 'load' && typeof parsed['sessionId'] === 'string' && parsed['sessionId'].length > 0) {
    return {
      type: 'load',
      sessionId: parsed['sessionId'],
      ...(typeof parsed['freqHz'] === 'number' && Number.isFinite(parsed['freqHz']) ? { freqHz: parsed['freqHz'] } : {}),
      ...(typeof parsed['sw'] === 'number' && Number.isFinite(parsed['sw']) ? { sw: parsed['sw'] } : {}),
      ...(typeof parsed['key'] === 'number' && Number.isFinite(parsed['key']) ? { key: parsed['key'] } : {}),
      ...(typeof parsed['autoRun'] === 'boolean' ? { autoRun: parsed['autoRun'] } : {}),
    };
  }
  return null;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function attachSimWebSocket(
  socket: WebSocket,
  sessions: SessionManager,
  initialSessionId?: string,
): void {
  let currentSessionId: string | null = null;
  let currentRunner: SimRunner | null = null;
  let startingSession = false;
  let socketClosed = false;
  let lastPeriodicSentAt = 0;
  let pendingCoalescedFrame: Buffer | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const startupCmdQueue: Buffer[] = [];
  let lifecycleQueue: Promise<void> = Promise.resolve();

  const sendJson = (msg: StatusMessage | LogMessage): void => {
    if (socketClosed || socket.readyState !== WS_OPEN) return;
    try {
      socket.send(JSON.stringify(msg));
    } catch {
      /* socket closing */
    }
  };

  const flushCoalesced = (): void => {
    drainTimer = null;
    if (socketClosed || socket.readyState !== WS_OPEN || !pendingCoalescedFrame) return;
    if (socket.bufferedAmount <= MAX_WS_BUFFERED_BYTES) {
      const frame = pendingCoalescedFrame;
      pendingCoalescedFrame = null;
      lastPeriodicSentAt = performance.now();
      socket.send(frame, { binary: true });
    } else {
      drainTimer = setTimeout(flushCoalesced, 16);
    }
  };

  const sendBinaryFrame = (rawBuf: Buffer, meta: SimFrame): void => {
    if (socketClosed || socket.readyState !== WS_OPEN) return;

    const isPriority =
      (meta.flags & (FrameFlag.HELLO | FrameFlag.ACK | FrameFlag.FINISHED)) !== 0;

    if (!isPriority) {
      const now = performance.now();
      if (now - lastPeriodicSentAt < MIN_PERIODIC_INTERVAL_MS || socket.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        // Coalesce intermediate periodic frames so slow links never lag or leak memory
        pendingCoalescedFrame = rawBuf;
        if (!drainTimer) {
          drainTimer = setTimeout(flushCoalesced, MIN_PERIODIC_INTERVAL_MS);
        }
        return;
      }
      pendingCoalescedFrame = null;
      lastPeriodicSentAt = now;
    }

    try {
      socket.send(rawBuf, { binary: true });
    } catch {
      /* socket closing */
    }
  };

  const stopActiveSession = async (emitStatus: boolean): Promise<void> => {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    pendingCoalescedFrame = null;
    startupCmdQueue.length = 0;

    const prevId = currentSessionId;
    currentSessionId = null;
    currentRunner = null;

    if (prevId) {
      await sessions.disposeSession(prevId);
      if (emitStatus) {
        sendJson({ type: 'status', state: 'stopped', sessionId: prevId });
      }
    }
  };

  const loadSession = async (ctrl: LoadControlMsg): Promise<void> => {
    startingSession = true;
    try {
      // Kill & clean up any previous session on this WebSocket first (strictly <= 1 process/client)
      await stopActiveSession(false);
      if (socketClosed) {
        // Client disconnected before new session even started -> dispose requested session too
        await sessions.disposeSession(ctrl.sessionId);
        return;
      }

      const { record, runner } = await sessions.startRunner(ctrl.sessionId, (reason) => {
        if (socketClosed) return;
        const msgText =
          reason === 'idle_timeout'
            ? 'Phiên mô phỏng đã tự động đóng do không có thao tác trong thời gian chờ (Idle Timeout).'
            : reason === 'evicted_per_ip_limit'
              ? 'Phiên cũ đã tự động đóng do vượt quá số phiên đồng thời tối đa trên mỗi địa chỉ IP.'
              : 'Máy chủ đang bảo trì hoặc khởi động lại.';
        sendJson({
          type: 'status',
          state: 'stopped',
          sessionId: ctrl.sessionId,
          reason,
          message: msgText,
        });
        socketClosed = true;
        currentSessionId = null;
        currentRunner = null;
        try {
          socket.close(WS_CLOSE_IDLE_OR_EVICT, reason);
        } catch {
          /* ignore */
        }
      });
      if (socketClosed) {
        await sessions.disposeSession(ctrl.sessionId);
        return;
      }

      currentSessionId = ctrl.sessionId;
      currentRunner = runner;
      const hasClock = (runner.lastFrame?.flags ?? 0) & FrameFlag.HAS_CLOCK ? true : false;

      runner.on('rawFrame', (rawBuf: Buffer, parsed: SimFrame) => {
        if (currentRunner !== runner) return;
        sendBinaryFrame(rawBuf, parsed);
        if ((parsed.flags & FrameFlag.FINISHED) !== 0) {
          sendJson({ type: 'status', state: 'finished', sessionId: ctrl.sessionId, topModule: record.artifact.top });
        }
      });

      runner.on('log', (line: string) => {
        if (currentRunner !== runner) return;
        sendJson({ type: 'log', stream: 'sim', line, timestamp: Date.now() });
      });

      runner.on('exit', () => {
        if (currentRunner !== runner) return;
        currentRunner = null;
        if (!socketClosed) {
          sendJson({ type: 'status', state: 'stopped', sessionId: ctrl.sessionId });
        }
      });

      sendJson({
        type: 'status',
        state: 'ready',
        sessionId: ctrl.sessionId,
        topModule: record.artifact.top,
        hasClock,
      });

      // Deliver initial HELLO 32-byte binary frame immediately
      if (runner.lastRawFrame && runner.lastFrame) {
        sendBinaryFrame(runner.lastRawFrame, runner.lastFrame);
      }

      // Apply optional initial settings from `load` message
      if (ctrl.sw !== undefined || ctrl.key !== undefined) {
        runner.writeCommand(Op.SET_INPUTS, (ctrl.sw ?? 0) & 0x3ff, (ctrl.key ?? 0x0f) & 0x0f);
      }
      if (ctrl.freqHz !== undefined) {
        runner.writeCommand(Op.SET_FREQ, 0, Math.max(0, Math.trunc(ctrl.freqHz)));
      }
      if (ctrl.autoRun) {
        runner.writeCommand(Op.RUN);
        sendJson({ type: 'status', state: 'running', sessionId: ctrl.sessionId, topModule: record.artifact.top, hasClock });
      }

      // Flush any 8-byte binary commands that arrived while `SimRunner.start` was spawning
      while (startupCmdQueue.length > 0 && currentRunner === runner) {
        const pkt = startupCmdQueue.shift();
        if (pkt) handleBinaryPacket(pkt);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const isCapacity = err instanceof Error && err.name === 'CapacityError';
      sendJson({
        type: 'status',
        state: 'error',
        sessionId: ctrl.sessionId,
        ...(isCapacity ? { reason: 'capacity_full' as const } : {}),
        message,
      });
    } finally {
      startingSession = false;
    }
  };

  const enqueueLifecycle = (task: () => Promise<void>): void => {
    lifecycleQueue = lifecycleQueue.then(task).catch(() => undefined);
  };

  const handleBinaryPacket = (buf: Buffer): void => {
    if (buf.length !== COMMAND_SIZE) {
      sendJson({
        type: 'status',
        state: 'error',
        sessionId: currentSessionId,
        message: `Invalid binary command length (${buf.length} bytes, expected ${COMMAND_SIZE}).`,
      });
      return;
    }

    if (startingSession && !currentRunner) {
      if (startupCmdQueue.length < MAX_QUEUED_STARTUP_CMDS) {
        startupCmdQueue.push(Buffer.from(buf));
      }
      return;
    }

    if (!currentRunner || !currentSessionId) {
      sendJson({
        type: 'status',
        state: 'error',
        sessionId: null,
        message: 'No active simulation session loaded.',
      });
      return;
    }

    const op = buf.readUInt8(0);
    if (op === Op.QUIT) {
      enqueueLifecycle(() => stopActiveSession(true));
      return;
    }

    const sentOp = currentRunner.writeRawPacket(buf);
    if (sentOp === Op.RUN) {
      sendJson({ type: 'status', state: 'running', sessionId: currentSessionId });
    } else if (sentOp === Op.PAUSE) {
      sendJson({ type: 'status', state: 'paused', sessionId: currentSessionId });
    } else if (sentOp === null) {
      sendJson({
        type: 'status',
        state: 'error',
        sessionId: currentSessionId,
        message: `Rejected invalid command opcode 0x${op.toString(16)}.`,
      });
    }
  };

  socket.on('message', (data: RawData, isBinary: boolean) => {
    if (socketClosed) return;
    if (currentSessionId) {
      sessions.touch(currentSessionId);
    }
    if (isBinary) {
      handleBinaryPacket(rawDataToBuffer(data));
      return;
    }
    const text = rawDataToBuffer(data).toString('utf8');
    const ctrl = parseControlMsg(text);
    if (!ctrl) {
      sendJson({
        type: 'status',
        state: 'error',
        sessionId: currentSessionId,
        message: 'Malformed JSON control message.',
      });
      return;
    }
    if (ctrl.type === 'stop') {
      enqueueLifecycle(() => stopActiveSession(true));
    } else {
      enqueueLifecycle(() => loadSession(ctrl));
    }
  });

  const onDisconnect = (): void => {
    if (socketClosed) return;
    socketClosed = true;
    enqueueLifecycle(() => stopActiveSession(false));
  };

  socket.once('close', onDisconnect);
  socket.once('error', onDisconnect);

  if (initialSessionId && initialSessionId.trim().length > 0) {
    enqueueLifecycle(() => loadSession({ type: 'load', sessionId: initialSessionId.trim() }));
  } else {
    sendJson({ type: 'status', state: 'ready', sessionId: null });
  }
}
