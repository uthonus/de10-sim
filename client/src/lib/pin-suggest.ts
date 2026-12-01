/**
 * Client-side Pin Auto-Suggestion & Active-Tab Top-Module Resolver.
 * Mirrors `server/src/core/pinmap.ts` so the Pin Planner UI can display
 * exact Auto-Map bindings and polarity badges for any selected Top Module.
 */
import type {
  AstPort,
  BoardInput,
  BoardOutput,
  InputBinding,
  ModuleInfo,
  OutputBinding,
  PinMap,
} from './types.js';

export const BOARD_INPUT_META: ReadonlyArray<{
  readonly signal: BoardInput;
  readonly width: number;
  readonly polarity: 'Clock' | 'Active-High' | 'Active-Low';
  readonly label: string;
}> = [
  { signal: 'CLOCK_50', width: 1, polarity: 'Clock', label: 'CLOCK_50 (50MHz / Sim Clock)' },
  { signal: 'SW', width: 10, polarity: 'Active-High', label: 'SW[9:0] (Công tắc gạt - Active-High)' },
  { signal: 'KEY', width: 4, polarity: 'Active-Low', label: 'KEY[3:0] (Nút nhấn - Active-Low: 0=Nhấn)' },
];

export const BOARD_OUTPUT_META: ReadonlyArray<{
  readonly signal: BoardOutput;
  readonly width: number;
  readonly polarity: 'Active-High' | 'Active-Low';
  readonly label: string;
}> = [
  { signal: 'LEDR', width: 10, polarity: 'Active-High', label: 'LEDR[9:0] (10 LED đơn - Active-High)' },
  { signal: 'HEX0', width: 7, polarity: 'Active-Low', label: 'HEX0[6:0] (LED 7 đoạn 0 - Active-Low)' },
  { signal: 'HEX1', width: 7, polarity: 'Active-Low', label: 'HEX1[6:0] (LED 7 đoạn 1 - Active-Low)' },
  { signal: 'HEX2', width: 7, polarity: 'Active-Low', label: 'HEX2[6:0] (LED 7 đoạn 2 - Active-Low)' },
  { signal: 'HEX3', width: 7, polarity: 'Active-Low', label: 'HEX3[6:0] (LED 7 đoạn 3 - Active-Low)' },
  { signal: 'HEX4', width: 7, polarity: 'Active-Low', label: 'HEX4[6:0] (LED 7 đoạn 4 - Active-Low)' },
  { signal: 'HEX5', width: 7, polarity: 'Active-Low', label: 'HEX5[6:0] (LED 7 đoạn 5 - Active-Low)' },
];

const INPUT_ALIASES: Readonly<Record<string, { signal: BoardInput; lsb: number; maxW?: number }>> = {
  clock_50: { signal: 'CLOCK_50', lsb: 0 },
  clk: { signal: 'CLOCK_50', lsb: 0, maxW: 1 },
  clock: { signal: 'CLOCK_50', lsb: 0, maxW: 1 },
  clk50: { signal: 'CLOCK_50', lsb: 0, maxW: 1 },
  clk_50: { signal: 'CLOCK_50', lsb: 0, maxW: 1 },
  sys_clk: { signal: 'CLOCK_50', lsb: 0, maxW: 1 },
  sw: { signal: 'SW', lsb: 0 },
  switch: { signal: 'SW', lsb: 0 },
  switches: { signal: 'SW', lsb: 0 },
  key: { signal: 'KEY', lsb: 0 },
  keys: { signal: 'KEY', lsb: 0 },
  btn: { signal: 'KEY', lsb: 0 },
  button: { signal: 'KEY', lsb: 0 },
  rst_n: { signal: 'KEY', lsb: 0, maxW: 1 },
  reset_n: { signal: 'KEY', lsb: 0, maxW: 1 },
  resetn: { signal: 'KEY', lsb: 0, maxW: 1 },
  rstn: { signal: 'KEY', lsb: 0, maxW: 1 },
};

const OUTPUT_ALIASES: Readonly<Record<string, BoardOutput>> = {
  ledr: 'LEDR',
  led: 'LEDR',
  leds: 'LEDR',
  hex0: 'HEX0',
  seg0: 'HEX0',
  hex_0: 'HEX0',
  hex1: 'HEX1',
  seg1: 'HEX1',
  hex_1: 'HEX1',
  hex2: 'HEX2',
  seg2: 'HEX2',
  hex_2: 'HEX2',
  hex3: 'HEX3',
  seg3: 'HEX3',
  hex_3: 'HEX3',
  hex4: 'HEX4',
  seg4: 'HEX4',
  hex_4: 'HEX4',
  hex5: 'HEX5',
  seg5: 'HEX5',
  hex_5: 'HEX5',
};

function stripPortAffix(name: string): string {
  return name.toLowerCase().replace(/^(i|o|in|out)_/, '').replace(/_(i|o|in|out)$/, '');
}

/** Computes the default Auto-Map `PinMap` for a given `ModuleInfo`'s AST ports. */
export function computeAutoPinMap(ports: readonly AstPort[]): PinMap {
  const inputs: InputBinding[] = [];
  const outputs: OutputBinding[] = [];
  const usedTargets = new Set<BoardOutput>();

  for (const p of ports) {
    const w = p.width ?? 1;
    if (w > 64) continue;
    const lower = p.name.toLowerCase();
    const stripped = stripPortAffix(lower);

    if (p.direction === 'input') {
      const m = INPUT_ALIASES[lower] ?? INPUT_ALIASES[stripped];
      if (m && (m.maxW === undefined || w <= m.maxW)) {
        inputs.push({ port: p.name, source: m.signal, lsb: m.lsb });
      }
    } else if (p.direction === 'output') {
      const t = OUTPUT_ALIASES[lower] ?? OUTPUT_ALIASES[stripped];
      if (t && !usedTargets.has(t)) {
        usedTargets.add(t);
        outputs.push({ port: p.name, target: t, lsb: 0 });
      }
    }
  }
  return { inputs, outputs, constants: [] };
}

/**
 * Resolves the effective Top Module:
 *   1. If the user explicitly locked a `manualTopModule` that exists in `modules`, return it.
 *   2. Otherwise prioritize top-candidate modules inside `activeFile` (ideal when opening
 *      multiple independent lab files like `lab4tn2.sv` and `lab4tn5.sv` simultaneously).
 *   3. Otherwise pick any module in `activeFile`, or fall back to the first top candidate.
 */
export function resolveSmartTopModule(
  modules: readonly ModuleInfo[],
  activeFile: string,
  manualTopModule: string | null,
): string | null {
  if (modules.length === 0) return manualTopModule;

  if (manualTopModule && modules.some((m) => m.name === manualTopModule)) {
    return manualTopModule;
  }

  const inActiveTop = modules.filter((m) => m.file === activeFile && m.isTopCandidate);
  if (inActiveTop.length > 0 && inActiveTop[0]) return inActiveTop[0].name;

  const inActiveAny = modules.filter((m) => m.file === activeFile);
  if (inActiveAny.length > 0 && inActiveAny[0]) return inActiveAny[0].name;

  const globalTop = modules.find((m) => m.isTopCandidate);
  return globalTop?.name ?? modules[0]?.name ?? null;
}
