/**
 * Pin planner: binds model ports to DE10-Standard board signals.
 *
 * Auto-binding recognises the canonical DE10 names (CLOCK_50, SW, KEY, LEDR,
 * HEX0..HEX5) and common aliases (clk, sw, key, led, hex0, rst_n ...), case
 * insensitive, ignoring i_/o_ prefixes and _i/_o/_in/_out suffixes.
 * Ports with no board counterpart are simply left unbound: unbound inputs
 * are tied to 0, unbound outputs are ignored.
 */
import {
  BOARD_INPUTS,
  BOARD_OUTPUTS,
  BOARD_WIDTH,
  type BoardInput,
  type BoardOutput,
  type ConstantBinding,
  type Diagnostic,
  type InputBinding,
  type ModelPort,
  type OutputBinding,
  type PinMap,
} from './types.js';

/** Widest port the harness can bind (wide >64-bit ports are left unbound). */
export const MAX_BIND_WIDTH = 64;

interface Alias {
  readonly signal: BoardInput | BoardOutput;
  /** For single-bit aliases such as rst_n -> KEY[0]. */
  readonly lsb: number;
  /** Lower is better; canonical names win over aliases. */
  readonly priority: number;
  readonly maxWidth?: number;
}

const ALIASES: ReadonlyMap<string, Alias> = (() => {
  const m = new Map<string, Alias>();
  const add = (names: readonly string[], a: Alias): void => {
    for (const n of names) m.set(n, a);
  };
  add(['clock_50'], { signal: 'CLOCK_50', lsb: 0, priority: 0 });
  add(['clk', 'clock', 'clk50', 'clk_50', 'clock50', 'sys_clk', 'sysclk', 'clk50m', 'clk_50m'], { signal: 'CLOCK_50', lsb: 0, priority: 1, maxWidth: 1 });
  add(['sw'], { signal: 'SW', lsb: 0, priority: 0 });
  add(['switch', 'switches', 'sws'], { signal: 'SW', lsb: 0, priority: 1 });
  add(['key'], { signal: 'KEY', lsb: 0, priority: 0 });
  add(['keys', 'btn', 'btns', 'button', 'buttons', 'pb', 'pbs'], { signal: 'KEY', lsb: 0, priority: 1 });
  // Active-low resets map naturally onto KEY[0] (pressed = 0 = reset asserted).
  add(['rst_n', 'reset_n', 'resetn', 'rstn', 'n_rst', 'nrst', 'n_reset', 'areset_n', 'arst_n', 'aresetn'], {
    signal: 'KEY',
    lsb: 0,
    priority: 2,
    maxWidth: 1,
  });
  add(['ledr'], { signal: 'LEDR', lsb: 0, priority: 0 });
  add(['led', 'leds', 'led_r', 'red_leds'], { signal: 'LEDR', lsb: 0, priority: 1 });
  for (let i = 0; i < 6; i++) {
    add([`hex${i}`], { signal: `HEX${i}` as BoardOutput, lsb: 0, priority: 0 });
    add([`hex_${i}`, `seg${i}`, `seg_${i}`, `hex${i}_n`, `hex${i}_d`], { signal: `HEX${i}` as BoardOutput, lsb: 0, priority: 1 });
  }
  return m;
})();

function normalise(name: string): string[] {
  const lower = name.toLowerCase();
  const out = new Set<string>([lower]);
  const stripped = lower.replace(/^(i|o|in|out)_/, '').replace(/_(i|o|in|out)$/, '');
  out.add(stripped);
  return [...out];
}

export function isBoardInput(s: string): s is BoardInput {
  return (BOARD_INPUTS as readonly string[]).includes(s);
}
export function isBoardOutput(s: string): s is BoardOutput {
  return (BOARD_OUTPUTS as readonly string[]).includes(s);
}

/** Looks up which board signal (if any) a port name suggests. */
export function suggestSignal(portName: string): Alias | null {
  for (const n of normalise(portName)) {
    const a = ALIASES.get(n);
    if (a) return a;
  }
  return null;
}

function bindable(p: ModelPort): boolean {
  return p.storage !== 'W' && p.width <= MAX_BIND_WIDTH;
}

export function autoBind(ports: readonly ModelPort[]): PinMap {
  const inputs: InputBinding[] = [];
  const outputs: OutputBinding[] = [];
  const constants: ConstantBinding[] = [];
  const bestOut = new Map<BoardOutput, { port: ModelPort; priority: number }>();
  const boundInputs = new Set<string>();

  for (const p of ports) {
    if (!bindable(p)) continue;
    const a = suggestSignal(p.name);
    if (!a) continue;
    if (a.maxWidth !== undefined && p.width > a.maxWidth) continue;
    if (p.direction === 'input' && isBoardInput(a.signal)) {
      inputs.push({ port: p.name, source: a.signal, lsb: a.lsb });
      boundInputs.add(p.name);
    } else if (p.direction === 'output' && isBoardOutput(a.signal)) {
      const prev = bestOut.get(a.signal);
      if (!prev || a.priority < prev.priority) bestOut.set(a.signal, { port: p, priority: a.priority });
    }
  }
  for (const [target, { port }] of bestOut) outputs.push({ port: port.name, target, lsb: 0 });
  outputs.sort((x, y) => BOARD_OUTPUTS.indexOf(x.target) - BOARD_OUTPUTS.indexOf(y.target));

  for (const p of ports) {
    if (p.direction === 'input' && !boundInputs.has(p.name) && bindable(p)) constants.push({ port: p.name, value: 0 });
  }
  return { inputs, outputs, constants };
}

function err(message: string): Diagnostic {
  return { severity: 'error', code: 'PINMAP', file: null, line: null, column: null, endColumn: null, message, detail: '' };
}
function warn(message: string): Diagnostic {
  return { severity: 'warning', code: 'PINMAP', file: null, line: null, column: null, endColumn: null, message, detail: '' };
}

/**
 * Validates a (possibly user-edited) pin map against the real model ports.
 * Returns a cleaned pin map (unbound inputs tied to 0) plus diagnostics.
 */
export function resolvePinMap(ports: readonly ModelPort[], requested: PinMap): { pinMap: PinMap; diagnostics: Diagnostic[] } {
  const diags: Diagnostic[] = [];
  const byName = new Map(ports.map((p) => [p.name, p]));
  const inputs: InputBinding[] = [];
  const outputs: OutputBinding[] = [];
  const constants: ConstantBinding[] = [];
  const usedInputs = new Set<string>();
  const usedOutputs = new Set<string>();
  const targetBits = new Map<BoardOutput, number>();

  for (const b of requested.inputs) {
    const p = byName.get(b.port);
    if (!p) {
      diags.push(warn(`Pin map: input port "${b.port}" does not exist in the top module; binding ignored.`));
      continue;
    }
    if (p.direction !== 'input') {
      diags.push(err(`Pin map: "${b.port}" is an ${p.direction}, cannot be driven by ${b.source}.`));
      continue;
    }
    if (!isBoardInput(b.source)) {
      diags.push(err(`Pin map: unknown board input "${String(b.source)}".`));
      continue;
    }
    if (!bindable(p)) {
      diags.push(err(`Pin map: port "${p.name}" is ${p.width} bits wide; only ports up to ${MAX_BIND_WIDTH} bits can be bound.`));
      continue;
    }
    if (usedInputs.has(p.name)) {
      diags.push(err(`Pin map: input port "${p.name}" bound twice.`));
      continue;
    }
    const w = BOARD_WIDTH[b.source];
    if (!Number.isInteger(b.lsb) || b.lsb < 0 || b.lsb >= w) {
      diags.push(err(`Pin map: ${b.source} lsb ${String(b.lsb)} out of range 0..${w - 1}.`));
      continue;
    }
    usedInputs.add(p.name);
    inputs.push({ port: p.name, source: b.source, lsb: b.lsb });
  }

  for (const b of requested.outputs) {
    const p = byName.get(b.port);
    if (!p) {
      diags.push(warn(`Pin map: output port "${b.port}" does not exist in the top module; binding ignored.`));
      continue;
    }
    if (p.direction !== 'output') {
      diags.push(err(`Pin map: "${b.port}" is an ${p.direction}, cannot drive ${b.target}.`));
      continue;
    }
    if (!isBoardOutput(b.target)) {
      diags.push(err(`Pin map: unknown board output "${String(b.target)}".`));
      continue;
    }
    if (!bindable(p)) {
      diags.push(err(`Pin map: port "${p.name}" is ${p.width} bits wide; only ports up to ${MAX_BIND_WIDTH} bits can be bound.`));
      continue;
    }
    const w = BOARD_WIDTH[b.target];
    if (!Number.isInteger(b.lsb) || b.lsb < 0 || b.lsb >= w) {
      diags.push(err(`Pin map: ${b.target} lsb ${String(b.lsb)} out of range 0..${w - 1}.`));
      continue;
    }
    const span = Math.min(p.width, w - b.lsb);
    const mask = ((1 << span) - 1) << b.lsb;
    const prevBits = targetBits.get(b.target) ?? 0;
    if (prevBits & mask) {
      diags.push(err(`Pin map: ${b.target} bits driven by more than one port (conflict at "${p.name}").`));
      continue;
    }
    targetBits.set(b.target, prevBits | mask);
    if (p.width > w - b.lsb) diags.push(warn(`Pin map: "${p.name}" is ${p.width} bits; only ${span} bit(s) fit on ${b.target}.`));
    usedOutputs.add(p.name);
    outputs.push({ port: p.name, target: b.target, lsb: b.lsb });
  }

  const userConst = new Map(requested.constants.map((c) => [c.port, c.value]));
  for (const p of ports) {
    if (p.direction !== 'input' || usedInputs.has(p.name) || !bindable(p)) continue;
    const v = userConst.get(p.name) ?? 0;
    constants.push({ port: p.name, value: Number.isInteger(v) && v >= 0 ? v : 0 });
  }
  return { pinMap: { inputs, outputs, constants }, diagnostics: diags };
}

/** Number of board-like port names in a port list (used to rank top candidates). */
export function boardAffinity(portNames: readonly string[]): number {
  let score = 0;
  for (const n of portNames) if (suggestSignal(n)) score++;
  return score;
}
