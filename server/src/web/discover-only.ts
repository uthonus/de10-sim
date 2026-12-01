/**
 * Fast AST-only discovery service for `POST /api/discover`.
 * Runs `verilator --json-only` inside a temporary directory (always removed),
 * returning modules, ports, parameters, diagnostics, and auto-bound DE10 pins.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { buildCommonVerilatorFlags, buildHdlArgs, selectTopModule } from '../core/compiler.js';
import { loadEngineConfig, type EngineConfig } from '../core/config.js';
import { makeFileMapper, parseVerilatorOutput } from '../core/diagnostics.js';
import { readJsonAst } from '../core/discover.js';
import { autoBind, MAX_BIND_WIDTH } from '../core/pinmap.js';
import { runProcess } from '../core/proc.js';
import { isHdlFile, validateSources, validateTopName } from '../core/sources.js';
import type { AstPort, Diagnostic, ModelPort, ModuleInfo, PinMap, SourceFile } from '../core/types.js';

export interface DiscoverRequest {
  readonly files: readonly SourceFile[];
  readonly topModule?: string;
  readonly vAsSystemVerilog?: boolean;
}

export interface DiscoverResponse {
  readonly ok: boolean;
  readonly topModule: string | null;
  readonly modules: readonly ModuleInfo[];
  readonly suggestedPinMap: PinMap | null;
  readonly diagnostics: readonly Diagnostic[];
}

function astPortToModelPort(p: AstPort): ModelPort {
  const w = p.width !== null && p.width > 0 ? p.width : 1;
  const storage: ModelPort['storage'] =
    w <= 8 ? 'C' : w <= 16 ? 'S' : w <= 32 ? 'I' : w <= MAX_BIND_WIDTH ? 'Q' : 'W';
  return {
    name: p.name,
    direction: p.direction,
    width: w,
    msb: w - 1,
    lsb: 0,
    storage,
  };
}

export async function discoverProject(req: DiscoverRequest, configOverride?: Partial<EngineConfig>): Promise<DiscoverResponse> {
  const valErrors = [...validateSources(req.files), ...validateTopName(req.topModule)];
  if (valErrors.length > 0) {
    return { ok: false, topModule: null, modules: [], suggestedPinMap: null, diagnostics: valErrors };
  }

  const cfg = await loadEngineConfig(configOverride);
  let workDir = '';
  try {
    await mkdir(cfg.tmpRoot, { recursive: true });
    workDir = await mkdtemp(path.join(cfg.tmpRoot, 'de10-disc-'));
    const srcDir = path.join(workDir, 'src');
    await mkdir(srcDir, { recursive: true });

    const userNames: string[] = [];
    const hdlFiles: string[] = [];
    for (const f of req.files) {
      await writeFile(path.join(srcDir, f.name), f.content, 'utf8');
      userNames.push(f.name);
      if (isHdlFile(f.name)) hdlFiles.push(f.name);
    }

    const mapFile = makeFileMapper(srcDir, userNames);
    const treeJson = path.join(workDir, 'design.tree.json');
    const metaJson = path.join(workDir, 'design.tree.meta.json');
    const args = [
      '--json-only',
      '--json-only-output',
      treeJson,
      '--json-only-meta-output',
      metaJson,
      '-Wno-MULTITOP',
      ...buildCommonVerilatorFlags(srcDir, false),
      ...(req.topModule ? ['--top-module', req.topModule] : []),
      ...buildHdlArgs(hdlFiles, req.vAsSystemVerilog === true),
    ];

    const res = await runProcess(cfg.verilatorBin, args, { cwd: srcDir, timeoutMs: cfg.compileTimeoutMs });
    const log = `${res.stdout}\n${res.stderr}`.trim();
    const diags = parseVerilatorOutput(log, mapFile);
    if (res.timedOut || res.spawnError || res.code !== 0) {
      return {
        ok: false,
        topModule: null,
        modules: [],
        suggestedPinMap: null,
        diagnostics:
          diags.length > 0
            ? diags
            : [
                {
                  severity: 'error',
                  code: res.timedOut ? 'TIMEOUT' : 'DISCOVER',
                  file: null,
                  line: null,
                  column: null,
                  endColumn: null,
                  message: res.timedOut ? 'Discovery timed out.' : (res.spawnError ?? 'AST discovery failed.'),
                  detail: log.slice(0, 1000),
                },
              ],
      };
    }

    const ast = await readJsonAst(treeJson, metaJson, new Set(userNames));
    const picked = selectTopModule(ast.modules, req.topModule);
    if (!picked.top) {
      return {
        ok: false,
        topModule: null,
        modules: ast.modules,
        suggestedPinMap: null,
        diagnostics: [
          ...diags,
          {
            severity: 'error',
            code: 'TOPMODULE',
            file: null,
            line: null,
            column: null,
            endColumn: null,
            message: picked.error ?? 'No top module found.',
            detail: '',
          },
        ],
      };
    }

    const topMod = ast.modules.find((m) => m.name === picked.top);
    const suggestedPinMap = topMod ? autoBind(topMod.ports.map(astPortToModelPort)) : null;

    return {
      ok: true,
      topModule: picked.top,
      modules: ast.modules,
      suggestedPinMap,
      diagnostics: diags,
    };
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
