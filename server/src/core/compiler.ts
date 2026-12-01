/**
 * End-to-end compilation pipeline:
 *   1. Validate files, top module name, parameter overrides (security + limits)
 *   2. Write user files into an isolated local temp directory (`/tmp/de10-build-...`)
 *   3. Run `verilator --json-only` to discover modules, parameters, and ports
 *      (and select top module automatically if omitted)
 *   4. Run `verilator --cc` with `--prefix Vsim` and `-G<NAME>=<VAL>` overrides
 *   5. Parse real ports from `Vsim.h`, resolve/auto-bind DE10-Standard PinMap,
 *      and generate `sim_main.cpp`
 *   6. Compile C++ with `make -f Vsim.mk` (`-O2` fast path + runtime `.o` cache)
 *   7. Return `CompileSuccess` with `dispose()` or clean up immediately on failure
 */
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { loadEngineConfig, type EngineConfig } from './config.js';
import { makeFileMapper, parseCxxOutput, parseVerilatorOutput } from './diagnostics.js';
import { readJsonAst } from './discover.js';
import { generateHarness, MODEL_PREFIX } from './harness.js';
import { parseModelHeader } from './header.js';
import { autoBind, boardAffinity, resolvePinMap } from './pinmap.js';
import { runProcess } from './proc.js';
import { ensureRuntimeCache, seedObjDirFromCache } from './runtime-cache.js';
import { fileExt, isHdlFile, validateParams, validateSources, validateTopName } from './sources.js';
import type {
  CompileFailure,
  CompileRequest,
  CompileResult,
  CompileStage,
  Diagnostic,
  ModuleInfo,
} from './types.js';

/** Bounded FIFO semaphore: rejects immediately when queue exceeds `maxQueue` (HTTP 503 protection). */
class BoundedSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueue: number,
  ) {}

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  async tryAcquire(): Promise<(() => void) | null> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return this.release;
    }
    if (this.queue.length >= this.maxQueue) {
      return null;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    return this.release;
  }

  private readonly release = (): void => {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  };
}

const semaphores = new Map<string, BoundedSemaphore>();
function getSemaphore(cfg: EngineConfig): BoundedSemaphore {
  const key = `${cfg.maxConcurrentCompiles}:${cfg.maxCompileQueue}:${cfg.tmpRoot}`;
  let s = semaphores.get(key);
  if (!s) {
    s = new BoundedSemaphore(cfg.maxConcurrentCompiles, cfg.maxCompileQueue);
    semaphores.set(key, s);
  }
  return s;
}

/** Picks the best top-level module when the user did not specify one. */
export function selectTopModule(modules: readonly ModuleInfo[], explicitTop?: string): { top: string | null; error: string | null } {
  if (modules.length === 0) {
    return { top: null, error: 'No modules found in the provided HDL sources.' };
  }
  if (explicitTop !== undefined) {
    const exact = modules.find((m) => m.name === explicitTop);
    if (!exact) {
      const available = modules.map((m) => m.name).join(', ');
      return { top: null, error: `Top module "${explicitTop}" not found (available: ${available}).` };
    }
    return { top: exact.name, error: null };
  }

  const candidates = modules.filter((m) => m.isTopCandidate);
  const pool = candidates.length > 0 ? candidates : modules;
  if (pool.length === 1 && pool[0]) return { top: pool[0].name, error: null };

  const CONVENTIONAL = new Set(['top', 'de10_standard', 'de10_standard_top', 'de10_top', 'main']);
  const scored = pool.map((m, idx) => {
    const portNames = m.ports.map((p) => p.name);
    const affinity = boardAffinity(portNames);
    const convBonus = CONVENTIONAL.has(m.name.toLowerCase()) ? 100 : 0;
    return { mod: m, score: affinity * 10 + convBonus + m.ports.length * 0.01 - idx * 0.001 };
  });
  scored.sort((a, b) => b.score - a.score);
  return { top: scored[0]?.mod.name ?? null, error: null };
}

export function buildHdlArgs(hdlFiles: readonly string[], vAsSv: boolean): string[] {
  const args: string[] = [];
  for (const name of hdlFiles) {
    const ext = fileExt(name);
    if (ext === '.v' && !vAsSv) {
      args.push('+1364-2001ext+v', name);
    } else {
      args.push('+1800-2012ext+sv', ...(ext === '.v' ? ['+1800-2012ext+v'] : []), name);
    }
  }
  return args;
}

/**
 * Quartus-friendly Verilator flags:
 * - Enables full lint diagnostics (`-Wall`: WIDTHEXPAND, WIDTHTRUNC, UNUSEDSIGNAL,
 *   UNUSEDPARAM, BLKSEQ, LATCH, DECLFILENAME, etc.)
 * - Keeps all lint warnings non-fatal (`-Wno-fatal`) so lab circuits still compile & run
 *   while surfacing every warning in `diagnostics`
 * - Supports `randomizeInit` (`--x-initial unique --x-assign unique`) to catch missing resets
 */
export function buildCommonVerilatorFlags(srcDir: string, randomizeInit: boolean): string[] {
  const xMode = randomizeInit ? 'unique' : '0';
  return [
    '--no-timing',
    '--x-assign',
    xMode,
    '--x-initial',
    xMode,
    '-Wall',
    '-Wno-EOFNEWLINE',
    '-Wno-fatal',
    `-I${srcDir}`,
  ];
}

function dedupDiagnostics(list: readonly Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  const out: Diagnostic[] = [];
  for (const d of list) {
    const key = `${d.severity}|${d.code ?? ''}|${d.file ?? ''}|${d.line ?? ''}|${d.column ?? ''}|${d.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

function fail(
  stage: CompileStage,
  diagnostics: readonly Diagnostic[],
  log: string,
  modules: readonly ModuleInfo[] = [],
  timedOut = false,
): CompileFailure {
  const diags: readonly Diagnostic[] =
    diagnostics.length > 0
      ? dedupDiagnostics(diagnostics)
      : [
          {
            severity: 'error',
            code: timedOut ? 'TIMEOUT' : stage.toUpperCase(),
            file: null,
            line: null,
            column: null,
            endColumn: null,
            message: timedOut ? 'Compilation timed out (exceeded 15s limit).' : `Compilation failed during ${stage}.`,
            detail: log.slice(0, 2000),
          },
        ];
  return { ok: false, stage, timedOut, diagnostics: diags, modules, log };
}

export async function compileDesign(req: CompileRequest, configOverride?: Partial<EngineConfig>): Promise<CompileResult> {
  const t0 = performance.now();

  // ---- Stage 1: Validate inputs before touching tools or disk ---------------
  const valErrors = [
    ...validateSources(req.files),
    ...validateTopName(req.top),
    ...validateParams(req.params),
  ];
  const tValidate = performance.now();
  if (valErrors.length > 0) {
    return fail('validate', valErrors, valErrors.map((e) => e.message).join('\n'));
  }

  const cfg = await loadEngineConfig(configOverride);
  // Warm runtime cache outside the user's 15s compile budget on cold start.
  const runtimeCacheDir = await ensureRuntimeCache(cfg);
  const release = await getSemaphore(cfg).tryAcquire();
  if (!release) {
    return fail(
      'overload',
      [
        {
          severity: 'error',
          code: 'SERVER_BUSY',
          file: null,
          line: null,
          column: null,
          endColumn: null,
          message: 'Máy chủ đang bận biên dịch nhiều yêu cầu cùng lúc, vui lòng thử lại sau vài giây.',
          detail: '',
        },
      ],
      'Compile queue full',
    );
  }

  const deadline = performance.now() + cfg.compileTimeoutMs;
  const remainingMs = (): number => Math.max(0, Math.floor(deadline - performance.now()));

  let buildDir = '';
  let keepBuildDir = false;

  try {
    await mkdir(cfg.tmpRoot, { recursive: true });
    buildDir = await mkdtemp(path.join(cfg.tmpRoot, 'de10-build-'));
    const srcDir = path.join(buildDir, 'src');
    const objDir = path.join(buildDir, 'obj');
    await mkdir(srcDir, { recursive: true });
    await mkdir(objDir, { recursive: true });

    const userFileNames: string[] = [];
    const hdlFiles: string[] = [];
    for (const f of req.files) {
      await writeFile(path.join(srcDir, f.name), f.content, 'utf8');
      userFileNames.push(f.name);
      if (isHdlFile(f.name)) hdlFiles.push(f.name);
    }

    const mapFile = makeFileMapper(srcDir, userFileNames);
    const hdlArgs = buildHdlArgs(hdlFiles, req.vAsSystemVerilog === true);
    const randomizeInit = req.randomizeInit === true;
    const commonFlags = buildCommonVerilatorFlags(srcDir, randomizeInit);

    // ---- Stage 2: AST Discovery (`verilator --json-only`) -------------------
    const tDisc0 = performance.now();
    const budget1 = remainingMs();
    if (budget1 <= 0) return fail('discover', [], 'Timed out before discovery', [], true);

    const treeJson = path.join(buildDir, 'design.tree.json');
    const metaJson = path.join(buildDir, 'design.tree.meta.json');
    const discArgs = [
      '--json-only',
      '--json-only-output',
      treeJson,
      '--json-only-meta-output',
      metaJson,
      '-Wno-MULTITOP',
      ...commonFlags,
      ...(req.top ? ['--top-module', req.top] : []),
      ...hdlArgs,
    ];
    const discRes = await runProcess(cfg.verilatorBin, discArgs, { cwd: srcDir, timeoutMs: budget1 });
    const discLog = `${discRes.stdout}\n${discRes.stderr}`.trim();
    const discDiags = parseVerilatorOutput(discLog, mapFile);
    if (discRes.timedOut) return fail('discover', discDiags, discLog, [], true);
    if (discRes.spawnError || discRes.code !== 0) {
      return fail('discover', discDiags, discRes.spawnError ?? discLog);
    }

    const ast = await readJsonAst(treeJson, metaJson, new Set(userFileNames));
    const modules = ast.modules;
    const picked = selectTopModule(modules, req.top);
    if (!picked.top) {
      return fail(
        'discover',
        [
          ...discDiags,
          {
            severity: 'error',
            code: 'TOPMODULE',
            file: null,
            line: null,
            column: null,
            endColumn: null,
            message: picked.error ?? 'Unable to select top module.',
            detail: '',
          },
        ],
        discLog,
        modules,
      );
    }
    const top = picked.top;
    const topInfo = modules.find((m) => m.name === top);

    // Check parameter overrides against known parameters of `top`
    const paramDiags: Diagnostic[] = [];
    if (req.params && req.params.length > 0 && topInfo) {
      const known = new Set(topInfo.params.map((p) => p.name));
      for (const ov of req.params) {
        if (!known.has(ov.name)) {
          const list = topInfo.params.length > 0 ? topInfo.params.map((p) => p.name).join(', ') : 'none';
          paramDiags.push({
            severity: 'error',
            code: 'PARAM',
            file: topInfo.file,
            line: topInfo.line,
            column: null,
            endColumn: null,
            message: `Parameter "${ov.name}" does not exist on top module "${top}" (declared parameters: ${list}).`,
            detail: '',
          });
        }
      }
      if (paramDiags.length > 0) return fail('discover', [...discDiags, ...paramDiags], discLog, modules);
    }
    const tDisc1 = performance.now();

    // ---- Stage 3: Verilate to C++ (`verilator --cc`) ------------------------
    const tVer0 = performance.now();
    const budget2 = remainingMs();
    if (budget2 <= 0) return fail('verilate', discDiags, discLog, modules, true);

    const simMainPath = path.join(buildDir, 'sim_main.cpp');
    // Write a minimal placeholder first so `--exe sim_main.cpp` registers the rule in Vsim.mk
    await writeFile(simMainPath, '// placeholder\n', 'utf8');

    const paramArgs = (req.params ?? []).map((p) => `-G${p.name}=${p.value.trim()}`);
    const verArgs = [
      '--cc',
      '--exe',
      simMainPath,
      '-O2',
      '--top-module',
      top,
      '--prefix',
      MODEL_PREFIX,
      '--Mdir',
      objDir,
      '-o',
      MODEL_PREFIX,
      ...commonFlags,
      ...paramArgs,
      ...hdlArgs,
    ];
    const verRes = await runProcess(cfg.verilatorBin, verArgs, { cwd: srcDir, timeoutMs: budget2 });
    const verLog = `${verRes.stdout}\n${verRes.stderr}`.trim();
    const verDiags = parseVerilatorOutput(verLog, mapFile);
    if (verRes.timedOut) return fail('verilate', verDiags, verLog, modules, true);
    if (verRes.spawnError || verRes.code !== 0) {
      return fail('verilate', verDiags, verRes.spawnError ?? verLog, modules);
    }
    const tVer1 = performance.now();

    // ---- Stage 4: Parse Vsim.h + Resolve PinMap + Generate sim_main.cpp -----
    const headerText = await readFile(path.join(objDir, `${MODEL_PREFIX}.h`), 'utf8');
    const ports = parseModelHeader(headerText);
    let pinMap = autoBind(ports);
    let pinDiags: Diagnostic[] = [];
    if (req.pinMap) {
      const resolved = resolvePinMap(ports, req.pinMap);
      pinMap = resolved.pinMap;
      pinDiags = resolved.diagnostics;
      if (pinDiags.some((d) => d.severity === 'error')) {
        return fail('harness', [...verDiags, ...pinDiags], verLog, modules);
      }
    }
    const cppSource = generateHarness({ ports, pinMap, randomizeInit });
    await writeFile(simMainPath, cppSource, 'utf8');

    // ---- Stage 5: C++ Build (`make -f Vsim.mk`) -----------------------------
    const tCxx0 = performance.now();
    const budget3 = remainingMs();
    if (budget3 <= 0) return fail('cxx', verDiags, verLog, modules, true);

    const cacheHit = await seedObjDirFromCache(runtimeCacheDir, objDir);
    const makeArgs = [
      '-s',
      '-C',
      objDir,
      '-f',
      `${MODEL_PREFIX}.mk`,
      `-j${cfg.makeJobs}`,
      MODEL_PREFIX,
      'OPT_FAST=-O2',
      'OPT_SLOW=-O1',
      'OPT_GLOBAL=-O2',
      `OBJCACHE=${cfg.objCache}`,
    ];
    const makeRes = await runProcess(cfg.makeBin, makeArgs, {
      cwd: objDir,
      timeoutMs: budget3,
      env: { ...process.env, CCACHE_SLOPPINESS: 'pch_defines,time_macros' },
    });
    const makeLog = `${makeRes.stdout}\n${makeRes.stderr}`.trim();
    if (makeRes.timedOut) return fail('cxx', verDiags, makeLog, modules, true);
    if (makeRes.spawnError || makeRes.code !== 0) {
      const cxxDiags = parseCxxOutput(makeLog, mapFile);
      return fail('cxx', [...verDiags, ...cxxDiags], makeRes.spawnError ?? makeLog, modules);
    }

    const binaryPath = path.join(objDir, MODEL_PREFIX);
    const binStat = await stat(binaryPath);
    if (!binStat.isFile()) {
      return fail('cxx', verDiags, 'Expected simulator binary was not produced.', modules);
    }
    const tCxx1 = performance.now();

    keepBuildDir = true;
    let disposed = false;
    const ownedDir = buildDir;

    return {
      ok: true,
      top,
      modules,
      ports,
      pinMap,
      diagnostics: dedupDiagnostics([...verDiags, ...pinDiags]),
      binaryPath,
      buildDir: ownedDir,
      timings: {
        validateMs: Math.round(tValidate - t0),
        discoverMs: Math.round(tDisc1 - tDisc0),
        verilateMs: Math.round(tVer1 - tVer0),
        cxxMs: Math.round(tCxx1 - tCxx0),
        totalMs: Math.round(tCxx1 - t0),
        runtimeCacheHit: cacheHit,
      },
      async dispose(): Promise<void> {
        if (disposed) return;
        disposed = true;
        await rm(ownedDir, { recursive: true, force: true });
      },
    };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail('internal', [], msg);
  } finally {
    release();
    if (!keepBuildDir && buildDir) {
      await rm(buildDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
