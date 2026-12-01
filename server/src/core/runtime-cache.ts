/**
 * Prebuilds and caches Verilator's static global runtime objects
 * (`verilated.o`, `verilated_threads.o`, etc.) so user builds do not spend
 * ~3-4 seconds recompiling them on every invocation.
 */
import crypto from 'node:crypto';
import { copyFile, mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { EngineConfig } from './config.js';
import { runProcess } from './proc.js';

const CACHE_OBJECTS = ['verilated.o', 'verilated_threads.o'] as const;

let inflight: Promise<string | null> | null = null;

function cacheKey(cfg: EngineConfig): string {
  return crypto
    .createHash('sha256')
    .update(`${cfg.verilatorBin}|${cfg.verilatorVersion}|O2|v1`)
    .digest('hex')
    .slice(0, 16);
}

async function allExist(dir: string): Promise<boolean> {
  for (const name of CACHE_OBJECTS) {
    try {
      const st = await stat(path.join(dir, name));
      if (!st.isFile() || st.size === 0) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Ensures the runtime object cache is populated and returns its directory,
 * or `null` if caching fails (in which case normal make compilation still works).
 */
export function ensureRuntimeCache(cfg: EngineConfig): Promise<string | null> {
  if (inflight) return inflight;
  inflight = buildCacheIfNeeded(cfg).finally(() => {
    inflight = null;
  });
  return inflight;
}

async function buildCacheIfNeeded(cfg: EngineConfig): Promise<string | null> {
  const targetDir = path.join(cfg.cacheDir, `rt-${cacheKey(cfg)}`);
  if (await allExist(targetDir)) return targetDir;

  const stagingDir = `${targetDir}.tmp-${process.pid}-${Date.now()}`;
  const workDir = path.join(cfg.tmpRoot, `de10-rtbuild-${process.pid}-${Date.now()}`);
  try {
    await mkdir(workDir, { recursive: true });
    await writeFile(path.join(workDir, 'dummy.sv'), 'module dummy(input logic a, output logic b); assign b = a; endmodule\n', 'utf8');
    await writeFile(
      path.join(workDir, 'main.cpp'),
      '#include "Vdummy.h"\n#include "verilated.h"\nint main() { VerilatedContext c; Vdummy m{&c}; m.eval(); return 0; }\n',
      'utf8',
    );

    const objDir = path.join(workDir, 'obj');
    const vr = await runProcess(
      cfg.verilatorBin,
      ['--cc', '--exe', path.join(workDir, 'main.cpp'), '--top-module', 'dummy', '--prefix', 'Vdummy', '--Mdir', objDir, path.join(workDir, 'dummy.sv')],
      { cwd: workDir, timeoutMs: 15_000 },
    );
    if (vr.code !== 0) return null;

    const mr = await runProcess(
      cfg.makeBin,
      ['-s', '-C', objDir, '-f', 'Vdummy.mk', `-j${cfg.makeJobs}`, ...CACHE_OBJECTS, 'OPT_FAST=-O2', 'OPT_SLOW=-O1', 'OPT_GLOBAL=-O2'],
      { cwd: objDir, timeoutMs: 30_000 },
    );
    if (mr.code !== 0) return null;

    await mkdir(stagingDir, { recursive: true });
    for (const name of CACHE_OBJECTS) {
      await copyFile(path.join(objDir, name), path.join(stagingDir, name));
    }
    await mkdir(cfg.cacheDir, { recursive: true });
    try {
      await rename(stagingDir, targetDir);
    } catch {
      // Another worker won the race; clean staging and verify targetDir.
      await rm(stagingDir, { recursive: true, force: true });
    }
    return (await allExist(targetDir)) ? targetDir : null;
  } catch {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Copies cached runtime `.o` files into `objDir` and stamps `Vsim.mk` 2s in the past
 * and `.o` files 0.5s in the past so GNU make sees `.o > Vsim.mk` with ZERO future clock skew!
 */
export async function seedObjDirFromCache(cacheDir: string | null, objDir: string, mkFileName = 'Vsim.mk'): Promise<boolean> {
  if (!cacheDir) return false;
  try {
    const now = Date.now();
    const mkPast = new Date(now - 2000);
    const objRecent = new Date(now - 500);
    await utimes(path.join(objDir, mkFileName), mkPast, mkPast).catch(() => undefined);

    const entries = await readdir(cacheDir);
    let copied = 0;
    for (const name of entries) {
      if (!name.endsWith('.o')) continue;
      const dst = path.join(objDir, name);
      await copyFile(path.join(cacheDir, name), dst);
      await utimes(dst, objRecent, objRecent);
      copied++;
    }
    return copied > 0;
  } catch {
    return false;
  }
}
