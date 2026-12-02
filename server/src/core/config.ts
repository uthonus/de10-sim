/**
 * Engine & Public-Deployment Hardening Configuration.
 * Reads safe defaults tuned for a 2 GB RAM Linux/Docker instance, all overridable via env vars.
 */
import os from 'node:os';
import path from 'node:path';
import { runProcess } from './proc.js';

export interface EngineConfig {
  readonly verilatorBin: string;
  readonly verilatorVersion: string;
  readonly makeBin: string;
  /** Optional compiler cache wrapper ("ccache") or empty string. */
  readonly objCache: string;
  /** Total wall-clock budget for one compile (all stages). */
  readonly compileTimeoutMs: number;
  /** Parallel make jobs for a single compile (env: DE10_MAKE_JOBS, default 2). */
  readonly makeJobs: number;
  /** Root for temporary build directories (local Linux FS, e.g. /tmp). */
  readonly tmpRoot: string;
  /** Persistent cache for prebuilt Verilator runtime objects. */
  readonly cacheDir: string;
  /** Maximum number of compiles allowed to run simultaneously (env: MAX_CONCURRENT_COMPILES, default 2). */
  readonly maxConcurrentCompiles: number;
  /** Maximum number of compiles waiting in queue before returning HTTP 503 (env: MAX_COMPILE_QUEUE, default 6). */
  readonly maxCompileQueue: number;
  /** Total concurrent C++ simulation processes across the whole server (env: MAX_ACTIVE_SESSIONS, default 20). */
  readonly maxActiveSessions: number;
  /** Maximum concurrent sessions per client IP (env: MAX_SESSIONS_PER_IP, default 2). */
  readonly maxSessionsPerIp: number;
  /** Auto-disconnect & SIGKILL simulator after inactivity in ms (env: SESSION_IDLE_TIMEOUT_MS, default 600000 = 10m). */
  readonly sessionIdleTimeoutMs: number;
  /** Max `POST /api/compile` requests per minute per IP (env: COMPILE_RATE_LIMIT_PER_MIN, default 10). */
  readonly compileRateLimitPerMin: number;
  /** Max `POST /api/discover` requests per minute per IP (env: DISCOVER_RATE_LIMIT_PER_MIN, default 30). */
  readonly discoverRateLimitPerMin: number;
}

const VERSION_RE = /^Verilator\s+(\d+)\.(\d+)/;

function envInt(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

async function probeVerilator(bin: string): Promise<string | null> {
  const r = await runProcess(bin, ['--version'], { timeoutMs: 5000, maxOutputBytes: 4096 });
  if (r.code !== 0) return null;
  const m = VERSION_RE.exec(r.stdout.trim());
  if (!m) return null;
  const major = Number(m[1]);
  if (major < 5) return null;
  return r.stdout.trim();
}

async function probeTool(bin: string, args: readonly string[]): Promise<boolean> {
  const r = await runProcess(bin, args, { timeoutMs: 5000, maxOutputBytes: 4096 });
  return r.code === 0;
}

let cached: Promise<EngineConfig> | null = null;

export function loadEngineConfig(overrides: Partial<EngineConfig> = {}): Promise<EngineConfig> {
  if (cached && Object.keys(overrides).length === 0) return cached;
  const p = (async (): Promise<EngineConfig> => {
    const candidates = [
      process.env['VERILATOR_BIN'],
      '/usr/bin/verilator',
      '/usr/local/bin/verilator',
      'verilator',
    ].filter((c): c is string => typeof c === 'string' && c.length > 0);

    let verilatorBin = overrides.verilatorBin ?? '';
    let verilatorVersion = '';
    const tried: string[] = [];
    for (const c of verilatorBin ? [verilatorBin] : candidates) {
      tried.push(c);
      const v = await probeVerilator(c);
      if (v) {
        verilatorBin = c;
        verilatorVersion = v;
        break;
      }
    }
    if (!verilatorVersion) {
      throw new Error(
        `No working Verilator >= 5.0 found (tried: ${tried.join(', ')}). Install with: sudo apt install verilator`,
      );
    }

    const makeBin = overrides.makeBin ?? 'make';
    if (!(await probeTool(makeBin, ['--version']))) {
      throw new Error('GNU make not found (sudo apt install build-essential)');
    }

    const useCcache = process.env['DE10_NO_CCACHE'] !== '1' && (await probeTool('ccache', ['--version']));
    const cpu = Math.max(1, os.availableParallelism());

    return {
      verilatorBin,
      verilatorVersion,
      makeBin,
      objCache: overrides.objCache ?? (useCcache ? 'ccache' : ''),
      compileTimeoutMs: overrides.compileTimeoutMs ?? envInt('DE10_COMPILE_TIMEOUT_MS', 15_000, 1000),
      // Default 2 parallel jobs keeps laptops cool (runtime .o cache means only a few TUs per compile).
      makeJobs: overrides.makeJobs ?? Math.min(envInt('DE10_MAKE_JOBS', 2, 1), cpu),
      tmpRoot: overrides.tmpRoot ?? process.env['DE10_TMP_ROOT'] ?? os.tmpdir(),
      cacheDir:
        overrides.cacheDir ?? process.env['DE10_CACHE_DIR'] ?? path.join(os.homedir(), '.cache', 'de10-sim'),
      maxConcurrentCompiles: overrides.maxConcurrentCompiles ?? envInt('MAX_CONCURRENT_COMPILES', 2, 1),
      maxCompileQueue: overrides.maxCompileQueue ?? envInt('MAX_COMPILE_QUEUE', 6, 0),
      maxActiveSessions: overrides.maxActiveSessions ?? envInt('MAX_ACTIVE_SESSIONS', 20, 1),
      maxSessionsPerIp: overrides.maxSessionsPerIp ?? envInt('MAX_SESSIONS_PER_IP', 2, 1),
      sessionIdleTimeoutMs: overrides.sessionIdleTimeoutMs ?? envInt('SESSION_IDLE_TIMEOUT_MS', 600_000, 100),
      compileRateLimitPerMin: overrides.compileRateLimitPerMin ?? envInt('COMPILE_RATE_LIMIT_PER_MIN', 10, 1),
      discoverRateLimitPerMin: overrides.discoverRateLimitPerMin ?? envInt('DISCOVER_RATE_LIMIT_PER_MIN', 30, 1),
    };
  })();

  if (Object.keys(overrides).length === 0) {
    cached = p;
    p.catch(() => {
      cached = null;
    });
  }
  return p;
}
