/**
 * Hardened Lifecycle Manager for compiled simulation artifacts and active C++ runners.
 *
 * Public Deployment Guardrails:
 *   - `maxActiveSessions` (default 20): hard global cap on concurrent C++ processes
 *   - `maxSessionsPerIp`  (default 2) : per-IP session cap (auto-evicts & SIGKILLs oldest session of same IP)
 *   - `idleTimeoutMs`     (default 10m): auto-notifies client, closes WebSocket, SIGKILLs C++ process & cleans `/tmp`
 *   - `unclaimedTtlMs`    (default 60s): cleans up compiled artifacts never claimed by a WebSocket
 */
import crypto from 'node:crypto';

import type { CompileSuccess } from '../core/types.js';
import { SimRunner } from '../sim/runner.js';

export type EvictReason = 'idle_timeout' | 'evicted_per_ip_limit' | 'server_shutdown';

export interface SessionRecord {
  readonly sessionId: string;
  readonly clientIp: string;
  readonly artifact: CompileSuccess;
  readonly createdAt: number;
  lastActivityAt: number;
  runner: SimRunner | null;
  attached: boolean;
  disposed: boolean;
  /** Registered by `/ws/sim` so server-side eviction/idle-timeout can notify & close the socket cleanly. */
  onServerEvict: ((reason: EvictReason) => void) | null;
}

export interface SessionManagerOptions {
  /** TTL for compiled sessions that have never been attached to a WebSocket (default 60s). */
  readonly unclaimedTtlMs?: number;
  /** Maximum number of idle unattached compiled sessions kept at once (default 8). */
  readonly maxUnclaimedSessions?: number;
  /** Global maximum concurrent active `SimRunner` processes (default 20). */
  readonly maxActiveSessions?: number;
  /** Per-IP maximum concurrent sessions (default 2). */
  readonly maxSessionsPerIp?: number;
  /** Maximum inactivity duration before auto-disconnect & SIGKILL (default 600_000 = 10 min). */
  readonly idleTimeoutMs?: number;
}

export class CapacityError extends Error {
  readonly statusCode = 503;
  constructor(message: string) {
    super(message);
    this.name = 'CapacityError';
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly pendingDisposals = new Set<Promise<void>>();
  private readonly unclaimedTtlMs: number;
  private readonly maxUnclaimed: number;
  readonly maxActiveSessions: number;
  readonly maxSessionsPerIp: number;
  readonly idleTimeoutMs: number;
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private shuttingDown = false;

  constructor(opts: SessionManagerOptions = {}) {
    this.unclaimedTtlMs = opts.unclaimedTtlMs ?? 60_000;
    this.maxUnclaimed = opts.maxUnclaimedSessions ?? 8;
    this.maxActiveSessions = opts.maxActiveSessions ?? 20;
    this.maxSessionsPerIp = opts.maxSessionsPerIp ?? 2;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 600_000;

    const minWindow = Math.min(this.unclaimedTtlMs, this.idleTimeoutMs);
    const intervalMs = Math.min(5000, Math.max(100, Math.floor(minWindow / 3)));
    this.sweepTimer = setInterval(() => {
      void this.sweepExpired();
    }, intervalMs);
    this.sweepTimer.unref();
  }

  get totalSessions(): number {
    return this.sessions.size;
  }

  get activeRunnerCount(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.runner && s.runner.isAlive) count++;
    }
    return count;
  }

  /** Checks whether `clientIp` can allocate a session without exceeding global `maxActiveSessions`. */
  canAcceptCompileForIp(clientIp: string): boolean {
    if (this.activeRunnerCount < this.maxActiveSessions) return true;
    // If global active slots are full, allow only if this IP already owns >= maxSessionsPerIp (it will evict its own slot)
    let ownedActive = 0;
    for (const s of this.sessions.values()) {
      if (s.clientIp === clientIp && s.runner && s.runner.isAlive) ownedActive++;
    }
    return ownedActive >= this.maxSessionsPerIp;
  }

  /** Registers a freshly compiled artifact for `clientIp`, enforcing per-IP & unclaimed quotas. */
  async register(artifact: CompileSuccess, clientIp = 'local'): Promise<string> {
    if (this.shuttingDown) {
      await artifact.dispose();
      throw new Error('Server is shutting down.');
    }

    // 1. Enforce MAX_SESSIONS_PER_IP: evict oldest session(s) owned by this same IP
    const sameIpSessions: SessionRecord[] = [];
    for (const rec of this.sessions.values()) {
      if (rec.clientIp === clientIp && !rec.disposed) {
        sameIpSessions.push(rec);
      }
    }
    sameIpSessions.sort((a, b) => a.createdAt - b.createdAt);
    while (sameIpSessions.length >= this.maxSessionsPerIp) {
      const oldest = sameIpSessions.shift();
      if (oldest) {
        await this.evictSession(oldest.sessionId, 'evicted_per_ip_limit');
      }
    }

    // 2. Enforce global maxActiveSessions check
    if (this.activeRunnerCount >= this.maxActiveSessions) {
      await artifact.dispose();
      throw new CapacityError(
        `Máy chủ đã đạt giới hạn tối đa ${this.maxActiveSessions} phiên mô phỏng đồng thời. Vui lòng thử lại sau ít phút.`,
      );
    }

    // 3. Evict oldest unattached sessions if unclaimed pool is full
    const unattached: SessionRecord[] = [];
    for (const rec of this.sessions.values()) {
      if (!rec.attached && !rec.runner) unattached.push(rec);
    }
    while (unattached.length >= this.maxUnclaimed) {
      const oldest = unattached.shift();
      if (oldest) await this.disposeSession(oldest.sessionId);
    }

    const now = Date.now();
    const sessionId = crypto.randomUUID();
    this.sessions.set(sessionId, {
      sessionId,
      clientIp,
      artifact,
      createdAt: now,
      lastActivityAt: now,
      runner: null,
      attached: false,
      disposed: false,
      onServerEvict: null,
    });
    return sessionId;
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  /** Marks client interaction so `idleTimeoutMs` resets. */
  touch(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (rec && !rec.disposed) {
      rec.lastActivityAt = Date.now();
    }
  }

  /**
   * Attaches to `sessionId` and spawns its `SimRunner`.
   * Enforces `maxActiveSessions` and SIGKILLs any prior runner on the same record.
   */
  async startRunner(
    sessionId: string,
    onServerEvict?: (reason: EvictReason) => void,
  ): Promise<{ record: SessionRecord; runner: SimRunner }> {
    const rec = this.sessions.get(sessionId);
    if (!rec || rec.disposed) {
      throw new Error(`Session "${sessionId}" not found or already disposed.`);
    }
    if (rec.runner) {
      const prev = rec.runner;
      rec.runner = null;
      await prev.stop();
    }

    if (this.activeRunnerCount >= this.maxActiveSessions) {
      await this.disposeSession(sessionId);
      throw new CapacityError(
        `Máy chủ đã đạt giới hạn tối đa ${this.maxActiveSessions} phiên mô phỏng đồng thời. Vui lòng thử lại sau.`,
      );
    }

    rec.attached = true;
    rec.lastActivityAt = Date.now();
    rec.onServerEvict = onServerEvict ?? null;

    const runner = await SimRunner.start({ binaryPath: rec.artifact.binaryPath });
    if (rec.disposed || this.shuttingDown) {
      await runner.stop();
      throw new Error(`Session "${sessionId}" was disposed during startup.`);
    }
    rec.runner = runner;
    return { record: rec, runner };
  }

  private async evictSession(sessionId: string, reason: EvictReason): Promise<void> {
    const rec = this.sessions.get(sessionId);
    if (!rec) return;
    const notify = rec.onServerEvict;
    rec.onServerEvict = null;
    try {
      notify?.(reason);
    } catch {
      /* ignore socket callback error */
    }
    await this.disposeSession(sessionId);
  }

  /**
   * Stops the `SimRunner` (SIGKILL process group) AND deletes the temporary build directory.
   * Idempotent and safe to call concurrently.
   */
  async disposeSession(sessionId: string): Promise<void> {
    const rec = this.sessions.get(sessionId);
    if (!rec) {
      if (this.pendingDisposals.size > 0) await Promise.all([...this.pendingDisposals]);
      return;
    }
    this.sessions.delete(sessionId);
    if (rec.disposed) return;
    rec.disposed = true;
    rec.onServerEvict = null;

    const work = (async (): Promise<void> => {
      const runner = rec.runner;
      rec.runner = null;
      if (runner) {
        await runner.stop().catch(() => undefined);
      }
      await rec.artifact.dispose().catch(() => undefined);
    })();
    this.pendingDisposals.add(work);
    try {
      await work;
    } finally {
      this.pendingDisposals.delete(work);
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingDisposals.size > 0) {
      await Promise.all([...this.pendingDisposals]);
    }
  }

  /** Sweeps both unclaimed expired artifacts AND active sessions exceeding `idleTimeoutMs`. */
  async sweepExpired(): Promise<void> {
    const now = Date.now();
    const unclaimedExpired: string[] = [];
    const idleExpired: string[] = [];

    for (const rec of this.sessions.values()) {
      if (rec.disposed) continue;
      if (!rec.attached && !rec.runner) {
        if (now - rec.createdAt > this.unclaimedTtlMs) {
          unclaimedExpired.push(rec.sessionId);
        }
      } else if (now - rec.lastActivityAt > this.idleTimeoutMs) {
        idleExpired.push(rec.sessionId);
      }
    }

    for (const id of unclaimedExpired) {
      await this.disposeSession(id);
    }
    for (const id of idleExpired) {
      await this.evictSession(id, 'idle_timeout');
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    clearInterval(this.sweepTimer);
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.evictSession(id, 'server_shutdown')));
    await this.waitForIdle();
  }
}
