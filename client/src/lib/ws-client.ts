/**
 * Resilient Binary + JSON WebSocket Client for `/ws/sim`.
 *
 * Features:
 *   - Exponential backoff auto-reconnect (`400ms -> 800ms -> 1600ms -> max 5000ms`)
 *   - Zero-React hot path: 32-byte binary `ArrayBuffer` frames feed directly into `HardwareStore`
 *   - Side-channel JSON frames drive discrete session lifecycle & 500-line capped Console log
 */
import type { HardwareStore } from './hw-store.js';
import { encodeCommand, Op } from './protocol.js';
import type { ConsoleEntry, SimLifecycleState, WsConnectionState } from './types.js';

const MAX_CONSOLE_LINES = 500;

export interface LifecycleDetail {
  readonly hasClock?: boolean;
  readonly reason?: string;
  readonly message?: string;
}

export interface SimWsCallbacks {
  readonly onConnectionChange: (state: WsConnectionState) => void;
  readonly onLifecycleChange: (state: SimLifecycleState, detail?: LifecycleDetail) => void;
  readonly onConsoleUpdate: (entries: readonly ConsoleEntry[]) => void;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function resolveWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/sim`;
}

export class SimWsClient {
  private ws: WebSocket | null = null;
  private disposed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private consoleEntries: ConsoleEntry[] = [];
  private nextLogId = 1;
  private consoleDirtyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly hwStore: HardwareStore,
    private readonly cb: SimWsCallbacks,
  ) {}

  connect(): void {
    if (this.disposed) return;
    this.clearReconnectTimer();
    this.cb.onConnectionChange(this.reconnectAttempt === 0 ? 'connecting' : 'reconnecting');

    let socket: WebSocket;
    try {
      socket = new WebSocket(resolveWsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }

    socket.binaryType = 'arraybuffer';
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket || this.disposed) {
        socket.close();
        return;
      }
      this.reconnectAttempt = 0;
      this.cb.onConnectionChange('connected');
    };

    socket.onmessage = (ev: MessageEvent<unknown>) => {
      if (this.ws !== socket || this.disposed) return;
      if (ev.data instanceof ArrayBuffer) {
        // Hot path: 32-byte binary frame -> HardwareStore (NO React setState!)
        this.hwStore.ingestBinaryFrame(ev.data);
        return;
      }
      if (typeof ev.data === 'string') {
        this.handleJsonMessage(ev.data);
      }
    };

    socket.onclose = (ev: CloseEvent) => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.disposed) {
        this.cb.onConnectionChange('disconnected');
        return;
      }
      // Close code 4000 = intentional server idle-timeout / per-IP eviction; wait for user action
      if (ev.code === 4000) {
        this.cb.onConnectionChange('disconnected');
        return;
      }
      this.cb.onLifecycleChange('idle');
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      // Browser fires onclose immediately after onerror; let onclose drive backoff
    };
  }

  private handleJsonMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObj(parsed) || typeof parsed['type'] !== 'string') return;

    if (parsed['type'] === 'status' && typeof parsed['state'] === 'string') {
      const st = parsed['state'];
      if (
        st === 'ready' ||
        st === 'running' ||
        st === 'paused' ||
        st === 'finished' ||
        st === 'stopped' ||
        st === 'error'
      ) {
        const sessionId = parsed['sessionId'];
        // Initial connection greeting `{ state: "ready", sessionId: null }` means socket is idle
        if (st === 'ready' && (sessionId === null || sessionId === undefined)) {
          this.cb.onLifecycleChange('idle');
          return;
        }
        this.cb.onLifecycleChange(st, {
          ...(typeof parsed['hasClock'] === 'boolean' ? { hasClock: parsed['hasClock'] } : {}),
          ...(typeof parsed['reason'] === 'string' ? { reason: parsed['reason'] } : {}),
          ...(typeof parsed['message'] === 'string' ? { message: parsed['message'] } : {}),
        });
      }
    } else if (parsed['type'] === 'log' && typeof parsed['line'] === 'string') {
      const ts = typeof parsed['timestamp'] === 'number' ? parsed['timestamp'] : Date.now();
      this.consoleEntries.push({ id: this.nextLogId++, timestamp: ts, line: parsed['line'] });
      if (this.consoleEntries.length > MAX_CONSOLE_LINES) {
        this.consoleEntries.splice(0, this.consoleEntries.length - MAX_CONSOLE_LINES);
      }
      // Batch console React updates to <= 15 Hz so heavy $display bursts never jank the UI
      if (this.consoleDirtyTimer === null) {
        this.consoleDirtyTimer = setTimeout(() => {
          this.consoleDirtyTimer = null;
          this.cb.onConsoleUpdate([...this.consoleEntries]);
        }, 65);
      }
    }
  }

  /** Connects immediately (and waits up to `timeoutMs` for OPEN) when user clicks Reconnect / Run. */
  ensureConnected(timeoutMs = 4000): Promise<boolean> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(true);
    }
    this.reconnectAttempt = 0;
    this.connect();
    return new Promise<boolean>((resolve) => {
      const started = Date.now();
      const poll = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          clearInterval(poll);
          resolve(true);
        } else if (this.disposed || Date.now() - started >= timeoutMs) {
          clearInterval(poll);
          resolve(false);
        }
      }, 40);
    });
  }

  clearConsole(): void {
    this.consoleEntries = [];
    if (this.consoleDirtyTimer !== null) {
      clearTimeout(this.consoleDirtyTimer);
      this.consoleDirtyTimer = null;
    }
    this.cb.onConsoleUpdate([]);
  }

  loadSession(opts: {
    readonly sessionId: string;
    readonly freqHz: number;
    readonly sw: number;
    readonly key: number;
    readonly autoRun: boolean;
  }): boolean {
    return this.sendText(
      JSON.stringify({
        type: 'load',
        sessionId: opts.sessionId,
        freqHz: opts.freqHz,
        sw: opts.sw,
        key: opts.key,
        autoRun: opts.autoRun,
      }),
    );
  }

  stopSession(): void {
    this.sendText(JSON.stringify({ type: 'stop' }));
  }

  sendInputs(sw: number, keyActiveLow: number): void {
    this.sendBinary(encodeCommand(Op.SET_INPUTS, sw & 0x3ff, keyActiveLow & 0x0f));
  }

  sendFrequency(hz: number): void {
    this.sendBinary(encodeCommand(Op.SET_FREQ, 0, Math.max(0, Math.trunc(hz))));
  }

  sendRun(): void {
    this.sendBinary(encodeCommand(Op.RUN));
  }

  sendPause(): void {
    this.sendBinary(encodeCommand(Op.PAUSE));
  }

  sendStep(cycles = 1): void {
    this.sendBinary(encodeCommand(Op.STEP, 0, Math.max(1, Math.trunc(cycles))));
  }

  sendReset(): void {
    this.sendBinary(encodeCommand(Op.RESET));
  }

  private sendBinary(buf: ArrayBuffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(buf);
    return true;
  }

  private sendText(text: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(text);
    return true;
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    const delay = Math.min(5000, 400 * Math.pow(2, Math.min(4, this.reconnectAttempt)));
    this.reconnectAttempt++;
    this.cb.onConnectionChange('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearReconnectTimer();
    if (this.consoleDirtyTimer !== null) {
      clearTimeout(this.consoleDirtyTimer);
      this.consoleDirtyTimer = null;
    }
    if (this.ws) {
      const s = this.ws;
      this.ws = null;
      s.close();
    }
  }
}
