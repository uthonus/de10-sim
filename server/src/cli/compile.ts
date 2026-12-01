#!/usr/bin/env node
/**
 * CLI smoke/compile utility for Phase 1:
 *   npm run compile -- <file1.sv> [file2.sv ...] [--top <mod>] [-G<NAME>=<VAL>] [--step <N>] [--sw <hex/dec>] [--key <hex/dec>]
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { compileDesign } from '../core/compiler.js';
import type { ParamOverride, SourceFile } from '../core/types.js';
import { SimRunner } from '../sim/runner.js';

function parseNum(raw: string): number {
  const s = raw.trim().toLowerCase();
  return s.startsWith('0x') ? Number.parseInt(s.slice(2), 16) : Number.parseInt(s, 10);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(
      'Usage: npm run compile -- <file.sv> [more.sv ...] [--top <name>] [-G<PARAM>=<VAL>] [--sw <val>] [--key <val>] [--step <cycles>]',
    );
    process.exit(0);
  }

  const filePaths: string[] = [];
  const params: ParamOverride[] = [];
  let top: string | undefined;
  let stepCycles = 0;
  let sw = 0;
  let key = 0x0f;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '--top') {
      const next = argv[++i];
      if (!next) throw new Error('--top requires a module name');
      top = next;
    } else if (arg.startsWith('-G')) {
      const eq = arg.indexOf('=');
      if (eq < 3) throw new Error(`Invalid parameter override "${arg}" (expected -GNAME=VALUE)`);
      params.push({ name: arg.slice(2, eq), value: arg.slice(eq + 1) });
    } else if (arg === '--step') {
      const next = argv[++i];
      if (!next) throw new Error('--step requires a cycle count');
      stepCycles = parseNum(next);
    } else if (arg === '--sw') {
      const next = argv[++i];
      if (!next) throw new Error('--sw requires a value');
      sw = parseNum(next);
    } else if (arg === '--key') {
      const next = argv[++i];
      if (!next) throw new Error('--key requires a value');
      key = parseNum(next);
    } else {
      filePaths.push(arg);
    }
  }

  const files: SourceFile[] = await Promise.all(
    filePaths.map(async (fp) => ({
      name: path.basename(fp),
      content: await readFile(fp, 'utf8'),
    })),
  );

  const res = await compileDesign({
    files,
    ...(top !== undefined ? { top } : {}),
    ...(params.length > 0 ? { params } : {}),
  });

  if (!res.ok) {
    console.error(`Compile FAILED at stage "${res.stage}" (timedOut=${res.timedOut}):`);
    for (const d of res.diagnostics) {
      const loc = d.file ? `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ''}` : ''}` : '<global>';
      console.error(`  [${d.severity.toUpperCase()}${d.code ? ` ${d.code}` : ''}] ${loc}: ${d.message}`);
    }
    process.exit(1);
  }

  try {
    console.log(`Compiled top="${res.top}" in ${res.timings.totalMs} ms (cacheHit=${res.timings.runtimeCacheHit})`);
    console.log('Ports:', res.ports.map((p) => `${p.direction} [${p.msb}:${p.lsb}] ${p.name}`).join(', '));
    console.log('PinMap:', JSON.stringify(res.pinMap));

    const sim = await SimRunner.start({ binaryPath: res.binaryPath });
    try {
      let frame = await sim.setInputs(sw, key);
      if (stepCycles > 0) {
        frame = await sim.step(stepCycles);
      }
      console.log(
        `State @ cycle=${frame.cycles.toString()}: LEDR=0x${frame.ledr.toString(16).padStart(3, '0')} ` +
          `HEX=[${frame.hex.map((h) => `0x${h.toString(16).padStart(2, '0')}`).join(', ')}]`,
      );
    } finally {
      await sim.stop();
    }
  } finally {
    await res.dispose();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
