/**
 * Extracts the top-level ports from the Verilated model header (V<prefix>.h).
 *
 * This is the ground truth for the C++ harness: whatever Verilator actually
 * generated (after parameter overrides) is what we bind to, so the wrapper can
 * never reference a port that does not exist.
 *
 * Verilator 5 declares ports as:
 *   VL_IN8(&CLOCK_50,0,0);   VL_IN16(&SW,9,0);   VL_IN(&x,31,0);
 *   VL_IN64(&q,63,0);        VL_INW(&wide,99,0,4);
 *   VL_OUT8(&HEX0,6,0);      VL_INOUT8(&io,0,0);
 */
import type { ModelPort, PortDirection } from './types.js';

const PORT_RE = /^\s*VL_(INOUT|IN|OUT)(8|16|64|W)?\(\s*&([A-Za-z_][A-Za-z0-9_]*)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*(\d+)\s*)?\);/;

const STORAGE: Readonly<Record<string, ModelPort['storage']>> = { '8': 'C', '16': 'S', '': 'I', '64': 'Q', W: 'W' };
const DIR: Readonly<Record<string, PortDirection>> = { IN: 'input', OUT: 'output', INOUT: 'inout' };

export function parseModelHeader(text: string): ModelPort[] {
  const ports: ModelPort[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = PORT_RE.exec(line);
    if (!m || m[1] === undefined || m[3] === undefined) continue;
    const name = m[3];
    if (seen.has(name)) continue;
    seen.add(name);
    const msb = Number(m[4]);
    const lsb = Number(m[5]);
    const storage = STORAGE[m[2] ?? ''];
    const direction = DIR[m[1]];
    if (storage === undefined || direction === undefined) continue;
    ports.push({ name, direction, msb, lsb, width: Math.abs(msb - lsb) + 1, storage });
  }
  return ports;
}
