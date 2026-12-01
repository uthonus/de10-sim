/**
 * High-speed binary IPC controller for a compiled C++ Verilator binary (`Vsim`).
 *
 * Manages process lifecycle cleanly:
 *   - Spawns `Vsim` in its own detached process group with `shell: false`
 *   - Decodes fixed 32-byte binary frames from stdout without per-frame JSON overhead
 *   - Correlates command sequence numbers (`seq`) so callers can `await` exact
 *     post-command hardware state (`setInputs`, `step`, `reset`, etc.)
 *   - Guarantees `SIGKILL` teardown and zero zombie processes on `stop()`
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';

import { killGroup, trackChild } from '../core/proc.js';
import {
  COMMAND_SIZE,
  decodeFrame,
  encodeCommand,
  FRAME_SIZE,
  FrameFlag,
  Op,
  type OpCode,
  type SimFrame,
} from './protocol.js';

export interface SimRunnerOptions {
  readonly binaryPath: string;
  /** Working directory for `$readmemh`/`$readmemb` relative files (defaults to `<buildDir>/src`). */
  readonly cwd?: string;
}

interface PendingSeq {
  readonly seq: number;
  readonly resolve: (frame: SimFrame) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class SimRunner extends EventEmitter {
  private child: ChildProcess | null = null;
  private untrack: (() => void) | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private latest: SimFrame | null = null;
  private latestRaw: Buffer | null = null;
  private nextSeq = 0;
  private readonly pending: PendingSeq[] = [];
  private closed = false;
  private readonly stderrLines: string[] = [];
  private logWindowSec = 0;
  private logCountInSec = 0;
  private logThrottleNotified = false;

  private constructor(private readonly opts: SimRunnerOptions) {
    super();
  }

  /** Spawns the binary and resolves once the initial `HELLO` state frame arrives. */
  static async start(opts: SimRunnerOptions, startupTimeoutMs = 5000): Promise<SimRunner> {
    const runner = new SimRunner(opts);
    await runner.spawnAndAwaitHello(startupTimeoutMs);
    return runner;
  }

  get lastFrame(): SimFrame | null {
    return this.latest;
  }

  get lastRawFrame(): Buffer | null {
    return this.latestRaw;
  }

  get isAlive(): boolean {
    return !this.closed && this.child !== null && this.child.exitCode === null;
  }

  get consoleOutput(): readonly string[] {
    return this.stderrLines;
  }

  private spawnAndAwaitHello(timeoutMs: number): Promise<SimFrame> {
    const defaultCwd = path.resolve(path.dirname(this.opts.binaryPath), '..', 'src');
    return new Promise<SimFrame>((resolve, reject) => {
      let helloDone = false;
      const timer = setTimeout(() => {
        if (helloDone) return;
        helloDone = true;
        void this.stop();
        reject(new Error('Timed out waiting for simulator HELLO frame.'));
      }, timeoutMs);

      let child: ChildProcess;
      try {
        child = spawn(this.opts.binaryPath, [], {
          cwd: this.opts.cwd ?? defaultCwd,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
      } catch (e: unknown) {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
        return;
      }

      this.child = child;
      this.untrack = trackChild(child);
      child.stdin?.on('error', () => {
        /* ignore EPIPE when child exits */
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        this.onStdout(chunk, (first) => {
          if (!helloDone) {
            helloDone = true;
            clearTimeout(timer);
            resolve(first);
          }
        });
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const nowSec = Math.floor(Date.now() / 1000);
        if (nowSec !== this.logWindowSec) {
          this.logWindowSec = nowSec;
          this.logCountInSec = 0;
          this.logThrottleNotified = false;
        }
        const text = chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line) continue;
          if (this.stderrLines.length < 200) this.stderrLines.push(line);
          if (this.logCountInSec < 200) {
            this.logCountInSec++;
            this.emit('log', line);
          } else if (!this.logThrottleNotified) {
            this.logThrottleNotified = true;
            this.emit('log', '[Console output throttled: >200 lines/sec]');
          }
        }
      });

      child.once('error', (err: Error) => {
        if (!helloDone) {
          helloDone = true;
          clearTimeout(timer);
          reject(err);
        }
        this.handleExit(null, null);
      });

      child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
        if (!helloDone) {
          helloDone = true;
          clearTimeout(timer);
          reject(
            new Error(
              `Simulator exited before HELLO (code=${String(code)}, signal=${String(signal)}): ${this.stderrLines.join(' | ')}`,
            ),
          );
        }
        this.handleExit(code, signal);
      });
    });
  }

  private onStdout(chunk: Buffer, onFirstFrame: (frame: SimFrame) => void): void {
    this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);
    let offset = 0;
    while (this.rxBuf.length - offset >= FRAME_SIZE) {
      let frame: SimFrame;
      try {
        frame = decodeFrame(this.rxBuf, offset);
      } catch (e: unknown) {
        this.emit('error', e instanceof Error ? e : new Error(String(e)));
        void this.stop();
        return;
      }
      const rawCopy = Buffer.from(this.rxBuf.subarray(offset, offset + FRAME_SIZE));
      offset += FRAME_SIZE;
      const wasFirst = this.latest === null;
      this.latest = frame;
      this.latestRaw = rawCopy;
      if (wasFirst && (frame.flags & FrameFlag.HELLO) !== 0) {
        onFirstFrame(frame);
      }
      this.resolvePendingUpTo(frame);
      this.emit('rawFrame', rawCopy, frame);
      this.emit('frame', frame);
    }
    if (offset > 0) {
      this.rxBuf = this.rxBuf.subarray(offset);
    }
  }

  private resolvePendingUpTo(frame: SimFrame): void {
    // Unsigned 16-bit wrap-around aware comparison: (frame.seq - p.seq) mod 65536 < 32768
    while (this.pending.length > 0) {
      const head = this.pending[0];
      if (!head) break;
      const diff = (frame.seq - head.seq) & 0xffff;
      if (diff < 0x8000) {
        this.pending.shift();
        clearTimeout(head.timer);
        head.resolve(frame);
      } else {
        break;
      }
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed) return;
    this.closed = true;
    this.untrack?.();
    this.untrack = null;
    const err = new Error(`Simulator process exited (code=${String(code)}, signal=${String(signal)})`);
    while (this.pending.length > 0) {
      const p = this.pending.shift();
      if (p) {
        clearTimeout(p.timer);
        p.reject(err);
      }
    }
    this.emit('exit', code, signal);
  }

  private sendRaw(op: OpCode, a = 0, b = 0, timeoutMs = 5000): Promise<SimFrame> {
    if (!this.isAlive || !this.child?.stdin) {
      return Promise.reject(new Error('Simulator is not running.'));
    }
    this.nextSeq = (this.nextSeq + 1) & 0xffff;
    const expectedSeq = this.nextSeq;
    const pkt = encodeCommand(op, a, b);
    if (pkt.length !== COMMAND_SIZE) {
      return Promise.reject(new Error('Invalid command packet size'));
    }

    return new Promise<SimFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pending.findIndex((p) => p.seq === expectedSeq);
        if (idx >= 0) this.pending.splice(idx, 1);
        reject(new Error(`Simulator command op=${op} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.push({ seq: expectedSeq, resolve, reject, timer });
      this.child?.stdin?.write(pkt, (err) => {
        if (err) {
          const idx = this.pending.findIndex((p) => p.seq === expectedSeq);
          if (idx >= 0) this.pending.splice(idx, 1);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  /**
   * Zero-allocation fire-and-forget binary command write for WebSocket streaming.
   * Keeps `nextSeq` synchronized with the C++ harness while avoiding per-packet Promises.
   */
  writeCommand(op: OpCode, a = 0, b = 0): boolean {
    if (!this.isAlive || !this.child?.stdin) return false;
    this.nextSeq = (this.nextSeq + 1) & 0xffff;
    const pkt = encodeCommand(op, a, b);
    return this.child.stdin.write(pkt);
  }

  /**
   * Forwards an 8-byte binary command packet directly from a WebSocket frame to `Vsim` stdin
   * after validating its size and opcode. Returns the opcode or `null` if invalid/closed.
   */
  writeRawPacket(packet: Buffer): OpCode | null {
    if (packet.length !== COMMAND_SIZE) return null;
    const op = packet.readUInt8(0);
    if (op < Op.SET_INPUTS || op > Op.PING) return null;
    if (!this.isAlive || !this.child?.stdin) return null;
    this.nextSeq = (this.nextSeq + 1) & 0xffff;
    // Normalize reserved byte [1] to 0 and clamp STEP cycles if needed
    const clean = Buffer.from(packet);
    clean.writeUInt8(0, 1);
    if (op === Op.STEP) {
      const n = clean.readUInt32LE(4);
      const clamped = n === 0 ? 1 : Math.min(50_000_000, n);
      clean.writeUInt32LE(clamped >>> 0, 4);
    } else if (op === Op.SET_INPUTS) {
      clean.writeUInt16LE(clean.readUInt16LE(2) & 0x3ff, 2);
      clean.writeUInt32LE(clean.readUInt32LE(4) & 0x0f, 4);
    }
    this.child.stdin.write(clean);
    return op as OpCode;
  }

  /**
   * Drives `SW[9:0]` (active-high) and `KEY[3:0]` (active-low: `1` = released, `0` = pressed).
   * Evaluates combinational paths immediately and resolves with the updated board state.
   */
  setInputs(sw: number, key = 0x0f): Promise<SimFrame> {
    return this.sendRaw(Op.SET_INPUTS, sw & 0x3ff, key & 0x0f);
  }

  /** Sets clock frequency in Hz (`0` = unthrottled Max Speed). */
  setFrequency(hz: number): Promise<SimFrame> {
    const clamped = Math.max(0, Math.min(0xffffffff, Math.trunc(hz)));
    return this.sendRaw(Op.SET_FREQ, 0, clamped);
  }

  /** Starts continuous clock execution (streams frames at 60 FPS). */
  run(): Promise<SimFrame> {
    return this.sendRaw(Op.RUN);
  }

  /** Pauses continuous clock execution. */
  pause(): Promise<SimFrame> {
    return this.sendRaw(Op.PAUSE);
  }

  /** Advances `cycles` full `CLOCK_50` cycles (rising edge then falling edge). */
  step(cycles = 1): Promise<SimFrame> {
    const n = Math.max(1, Math.min(50_000_000, Math.trunc(cycles)));
    return this.sendRaw(Op.STEP, 0, n, 15_000);
  }

  /** Hard power-on reset of the Verilated model (preserves current SW/KEY state). */
  reset(): Promise<SimFrame> {
    return this.sendRaw(Op.RESET);
  }

  /** Terminates the simulator process group immediately (`SIGKILL`) and waits for OS reap. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;

    if (child.exitCode !== null || child.signalCode !== null) {
      this.handleExit(child.exitCode, child.signalCode);
      return;
    }

    const exitPromise = new Promise<void>((resolve) => {
      child.once('close', () => resolve());
    });

    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    if (child.pid !== undefined) {
      killGroup(child.pid);
    }
    await exitPromise;
  }
}
