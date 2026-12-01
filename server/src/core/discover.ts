/**
 * Module discovery using Verilator's own front-end (`--json-only`).
 *
 * We never parse HDL in JavaScript: Verilator elaborates the design and
 * emits its AST as JSON. From that we extract, per module:
 *   - original name, location, parameters (with defaults), ports (with widths)
 *   - which modules are instantiated (CELL.modp), giving the top candidates.
 */
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';

import type { AstPort, ModuleInfo, ModuleParam, PortDirection } from './types.js';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObj = { [k: string]: Json };

function isObj(v: Json | undefined): v is JsonObj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function str(o: JsonObj, k: string): string | null {
  const v = o[k];
  return typeof v === 'string' ? v : null;
}
function bool(o: JsonObj, k: string): boolean {
  return o[k] === true;
}

/** Depth-first visit of every AST node (objects with a "type" field). */
function visit(node: Json | undefined, fn: (n: JsonObj) => boolean | void): void {
  if (Array.isArray(node)) {
    for (const c of node) visit(c, fn);
    return;
  }
  if (!isObj(node)) return;
  if (typeof node['type'] === 'string') {
    if (fn(node) === false) return; // false => do not descend
  }
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (Array.isArray(v)) visit(v, fn);
  }
}

/** Converts a Verilator constant text ("32'sh17d7840", "4'b1010", "5") to a decimal string. */
export function verilogConstToDecimal(text: string): string | null {
  const t = text.replace(/_/g, '').trim();
  if (/^-?\d+$/.test(t)) return BigInt(t).toString();
  const m = /^(\d+)?'([sS])?([bBoOdDhH])([0-9a-fA-F]+)$/.exec(t);
  if (!m || m[3] === undefined || m[4] === undefined) return null;
  const base = { b: 2, o: 8, d: 10, h: 16 }[m[3].toLowerCase() as 'b' | 'o' | 'd' | 'h'];
  let v = 0n;
  for (const ch of m[4].toLowerCase()) {
    const d = parseInt(ch, 16);
    if (Number.isNaN(d) || d >= base) return null;
    v = v * BigInt(base) + BigInt(d);
  }
  const width = m[1] !== undefined ? Number(m[1]) : 32;
  if (m[2] !== undefined && width > 0 && width <= 1024 && (v >> BigInt(width - 1)) & 1n) {
    v -= 1n << BigInt(width);
  }
  return v.toString();
}

interface LocInfo {
  file: string | null;
  line: number | null;
}

function parseLoc(loc: string | null, files: ReadonlyMap<string, string>): LocInfo {
  if (!loc) return { file: null, line: null };
  const m = /^([a-z]+),(\d+):/.exec(loc);
  if (!m || m[1] === undefined) return { file: null, line: null };
  return { file: files.get(m[1]) ?? null, line: Number(m[2]) };
}

function parseRangeWidth(range: string): number | null {
  const m = /^(-?\d+):(-?\d+)$/.exec(range);
  if (!m) return null;
  return Math.abs(Number(m[1]) - Number(m[2])) + 1;
}

const DIR_MAP: Readonly<Record<string, PortDirection>> = { INPUT: 'input', OUTPUT: 'output', INOUT: 'inout' };

export interface DiscoveryResult {
  readonly modules: readonly ModuleInfo[];
}

/**
 * Parses Verilator's .tree.json + .tree.meta.json.
 * @param userFiles  file names that belong to the user (others are built-ins).
 */
export function parseJsonAst(tree: Json, meta: Json, userFiles: ReadonlySet<string>): DiscoveryResult {
  // file-id -> user file name
  const files = new Map<string, string>();
  if (isObj(meta) && isObj(meta['files'])) {
    const fm = meta['files'];
    for (const id of Object.keys(fm)) {
      const entry = fm[id];
      if (!isObj(entry)) continue;
      const fname = str(entry, 'filename');
      if (!fname || fname.startsWith('<')) continue;
      const base = path.basename(fname);
      if (userFiles.has(base)) files.set(id, base);
    }
  }

  // dtype addr -> width
  const widths = new Map<string, number>();
  visit(tree, (n) => {
    const type = str(n, 'type') ?? '';
    const addr = str(n, 'addr');
    if (!addr || !type.endsWith('DTYPE')) return;
    const range = str(n, 'range');
    if (range) {
      const w = parseRangeWidth(range);
      if (w !== null) widths.set(addr, w);
    } else if (type === 'BASICDTYPE') {
      const kw = str(n, 'keyword') ?? str(n, 'name') ?? '';
      if (['logic', 'bit', 'reg', 'wire'].includes(kw)) widths.set(addr, 1);
      else if (kw === 'int' || kw === 'integer') widths.set(addr, 32);
      else if (kw === 'byte') widths.set(addr, 8);
      else if (kw === 'shortint') widths.set(addr, 16);
      else if (kw === 'longint') widths.set(addr, 64);
    }
  });

  interface RawModule {
    addr: string;
    name: string;
    loc: LocInfo;
    params: ModuleParam[];
    ports: AstPort[];
    instantiates: Set<string>;
  }
  const raw: RawModule[] = [];
  const modulesp = isObj(tree) ? tree['modulesp'] : undefined;
  if (Array.isArray(modulesp)) {
    for (const m of modulesp) {
      if (!isObj(m) || str(m, 'type') !== 'MODULE') continue;
      const name = str(m, 'origName') ?? str(m, 'name') ?? '';
      if (!name || name.startsWith('@') || name.startsWith('$')) continue;
      const loc = parseLoc(str(m, 'loc'), files);
      if (loc.file === null) continue; // built-in (std package etc.)
      const mod: RawModule = { addr: str(m, 'addr') ?? '', name, loc, params: [], ports: [], instantiates: new Set() };
      visit(m['stmtsp'], (n) => {
        const t = str(n, 'type');
        if (t === 'CELL') {
          const modp = str(n, 'modp');
          if (modp) mod.instantiates.add(modp);
          return false;
        }
        if (t === 'VAR') {
          const vname = str(n, 'origName') ?? str(n, 'name') ?? '';
          if (bool(n, 'isGParam') || str(n, 'varType') === 'GPARAM') {
            let constText: string | null = null;
            visit(n['valuep'], (c) => {
              if (constText === null && str(c, 'type') === 'CONST') constText = str(c, 'name');
            });
            const dv: string | null = constText;
            mod.params.push({ name: vname, defaultValue: dv, defaultDecimal: dv ? verilogConstToDecimal(dv) : null });
          } else {
            const dir = DIR_MAP[str(n, 'direction') ?? ''];
            if (dir) {
              const dt = str(n, 'dtypep');
              mod.ports.push({ name: vname, direction: dir, width: dt ? (widths.get(dt) ?? null) : null });
            }
          }
          return false;
        }
        return true;
      });
      raw.push(mod);
    }
  }

  const instantiated = new Set<string>();
  for (const m of raw) for (const a of m.instantiates) instantiated.add(a);

  // Parameterised modules are cloned per parameter set (e.g. "divider__D17d7840")
  // but keep their origName; merge clones and keep the first occurrence.
  const byName = new Map<string, ModuleInfo>();
  const instantiatedNames = new Set(raw.filter((m) => instantiated.has(m.addr)).map((m) => m.name));
  for (const m of raw) {
    if (byName.has(m.name)) continue;
    byName.set(m.name, {
      name: m.name,
      file: m.loc.file,
      line: m.loc.line,
      params: m.params,
      ports: m.ports,
      isTopCandidate: !instantiatedNames.has(m.name),
    });
  }
  return { modules: [...byName.values()] };
}

export async function readJsonAst(treePath: string, metaPath: string, userFiles: ReadonlySet<string>): Promise<DiscoveryResult> {
  const MAX = 64 * 1024 * 1024;
  const st = await stat(treePath);
  if (st.size > MAX) throw new Error(`Design AST too large (${st.size} bytes)`);
  const [treeText, metaText] = await Promise.all([readFile(treePath, 'utf8'), readFile(metaPath, 'utf8')]);
  return parseJsonAst(JSON.parse(treeText) as Json, JSON.parse(metaText) as Json, userFiles);
}
