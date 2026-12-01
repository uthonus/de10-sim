/**
 * Safe child-process execution.
 *
 * Guarantees:
 *  - Only `spawn(cmd, args[])` is used: no shell, no string concatenation,
 *    so user-controlled values can never be interpreted as shell syntax.
 *  - Every child runs in its own process group (`detached: true`) so a
 *    timeout or cancellation kills the whole tree (make -> g++ -> cc1plus)
 *    with SIGKILL, leaving no orphans or zombies.
 *  - Captured output is capped to protect server memory.
 *  - All live groups are tracked and killed if the Node process exits.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Hard wall-clock limit; the process group is SIGKILLed afterwards. */
  readonly timeoutMs: number;
  /** Per-stream capture limit in bytes (default 1 MiB). */
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
}

export interface RunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  /** True when spawning itself failed (e.g. ENOENT). */
  readonly spawnError: string | null;
  readonly durationMs: number;
}

const liveGroups = new Set<number>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  const killAll = (): void => {
    for (const pid of liveGroups) killGroup(pid);
    liveGroups.clear();
  };
  process.once('exit', killAll);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(sig, () => {
      killAll();
      process.exit(128 + (sig === 'SIGINT' ? 2 : sig === 'SIGTERM' ? 15 : 1));
    });
  }
}

/** SIGKILL an entire process group, ignoring "already gone" errors. */
export function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already exited */
    }
  }
}

/** Number of process groups currently alive (used by leak tests). */
export function liveProcessGroupCount(): number {
  return liveGroups.size;
}

/**
 * Registers a long-lived child (e.g. the simulator) so it is killed on exit.
 * Returns an unregister function. The child MUST have been spawned with
 * `detached: true`.
 */
export function trackChild(child: ChildProcess): () => void {
  installExitHook();
  const pid = child.pid;
  if (pid === undefined) return () => undefined;
  liveGroups.add(pid);
  return () => {
    liveGroups.delete(pid);
  };
}

class CappedBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private truncated = false;
  constructor(private readonly limit: number) {}
  push(chunk: Buffer): void {
    if (this.size >= this.limit) {
      this.truncated = true;
      return;
    }
    const room = this.limit - this.size;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (part.length < chunk.length) this.truncated = true;
    this.chunks.push(part);
    this.size += part.length;
  }
  toString(): string {
    const text = Buffer.concat(this.chunks).toString('utf8');
    return this.truncated ? `${text}\n[... output truncated ...]` : text;
  }
}

export function runProcess(cmd: string, args: readonly string[], opts: RunOptions): Promise<RunResult> {
  installExitHook();
  const started = performance.now();
  const limit = opts.maxOutputBytes ?? 1024 * 1024;

  return new Promise<RunResult>((resolve) => {
    const out = new CappedBuffer(limit);
    const err = new CappedBuffer(limit);
    let timedOut = false;
    let aborted = false;
    let settled = false;

    let child: ChildProcess;
    try {
      child = spawn(cmd, [...args], {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        detached: true, // own process group => kill the whole tree
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (e: unknown) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: false,
        spawnError: e instanceof Error ? e.message : String(e),
        durationMs: performance.now() - started,
      });
      return;
    }

    const pid = child.pid;
    if (pid !== undefined) liveGroups.add(pid);

    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (pid !== undefined) {
        // Reap any grandchildren that may still hold the group alive.
        killGroup(pid);
        liveGroups.delete(pid);
      }
      resolve({
        code,
        signal,
        stdout: out.toString(),
        stderr: err.toString(),
        timedOut,
        aborted,
        spawnError,
        durationMs: performance.now() - started,
      });
    };

    const onAbort = (): void => {
      aborted = true;
      if (pid !== undefined) killGroup(pid);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) killGroup(pid);
    }, Math.max(1, opts.timeoutMs));

    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (c: Buffer) => out.push(c));
    child.stderr?.on('data', (c: Buffer) => err.push(c));
    child.once('error', (e: Error) => finish(null, null, e.message));
    // 'close' fires after stdio streams end, so all output is captured.
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => finish(code, signal, null));
  });
}
