/**
 * Terasic DE10-Standard physical polarity & bit-order helpers.
 *
 * Physical specification (DE10-Standard User Manual, Sections 3.6.1 & 3.6.2):
 *   - SW[9:0]   : Active-High (`1` = slide UP, `0` = slide DOWN)
 *   - KEY[3:0]  : Active-Low  (`0` = button PRESSED, `1` = button RELEASED; idle = 0x0F)
 *   - LEDR[9:0] : Active-High (`1` = red LED ON, `0` = OFF)
 *   - HEX5..0   : Active-Low  (`0` = segment ON, `1` = segment OFF; idle = 0x7F)
 *                 Bit [0] = segment a (top)
 *                 Bit [1] = segment b (top-right)
 *                 Bit [2] = segment c (bottom-right)
 *                 Bit [3] = segment d (bottom)
 *                 Bit [4] = segment e (bottom-left)
 *                 Bit [5] = segment f (top-left)
 *                 Bit [6] = segment g (center)
 */

export const SEGMENT_NAMES = ['a', 'b', 'c', 'd', 'e', 'f', 'g'] as const;
export type SegmentName = (typeof SEGMENT_NAMES)[number];

/** Physical left-to-right order of the 6 7-segment displays on DE10-Standard. */
export const HEX_INDICES_LTR = [5, 4, 3, 2, 1, 0] as const;

/** Physical left-to-right order of LEDR9..LEDR0 and SW9..SW0 on DE10-Standard. */
export const TEN_INDICES_LTR = [9, 8, 7, 6, 5, 4, 3, 2, 1, 0] as const;

/** Physical left-to-right order of KEY3..KEY0 on DE10-Standard. */
export const KEY_INDICES_LTR = [3, 2, 1, 0] as const;

/** Clock speed presets exposed in the toolbar (`0` = unthrottled Max Speed). */
export const CLOCK_PRESETS: ReadonlyArray<{ readonly label: string; readonly hz: number }> = [
  { label: '1 Hz', hz: 1 },
  { label: '10 Hz', hz: 10 },
  { label: '1 kHz', hz: 1_000 },
  { label: '1 MHz', hz: 1_000_000 },
  { label: 'Max Speed', hz: 0 },
];

/** Active-Low check: returns `true` when segment `segIndex` (0=a .. 6=g) is illuminated. */
export function isHexSegmentOn(hexByte: number, segIndex: number): boolean {
  return (((hexByte & 0x7f) >>> segIndex) & 1) === 0;
}

/** Decodes an Active-Low 7-bit HEX byte into `[a, b, c, d, e, f, g]` boolean states (`true` = ON). */
export function decodeHexSegments(
  hexByte: number,
): readonly [boolean, boolean, boolean, boolean, boolean, boolean, boolean] {
  const v = hexByte & 0x7f;
  return [
    (v & 0x01) === 0, // a
    (v & 0x02) === 0, // b
    (v & 0x04) === 0, // c
    (v & 0x08) === 0, // d
    (v & 0x10) === 0, // e
    (v & 0x20) === 0, // f
    (v & 0x40) === 0, // g
  ];
}

const GLYPH_MAP: Readonly<Record<number, string>> = {
  0x40: '0',
  0x79: '1',
  0x24: '2',
  0x30: '3',
  0x19: '4',
  0x12: '5',
  0x02: '6',
  0x78: '7',
  0x00: '8',
  0x10: '9',
  0x18: '9', // 9 without bottom segment
  0x08: 'A',
  0x03: 'b',
  0x46: 'C',
  0x21: 'd',
  0x06: 'E',
  0x0e: 'F',
  0x3f: '-',
  0x77: '_',
  0x7f: ' ',
};

/** Best-effort human-readable character decoded from an Active-Low 7-seg value (for Pin State Monitor). */
export function hexByteToGlyph(hexByte: number): string {
  return GLYPH_MAP[hexByte & 0x7f] ?? '·';
}

/** Active-High check for `LEDR[index]` (`1` = ON). */
export function isLedOn(ledrMask: number, index: number): boolean {
  return ((ledrMask >>> index) & 1) === 1;
}

/** Active-High check for `SW[index]` (`1` = UP). */
export function isSwitchUp(swMask: number, index: number): boolean {
  return ((swMask >>> index) & 1) === 1;
}

/** Toggles bit `index` of `SW[9:0]`. */
export function toggleSwitchBit(swMask: number, index: number): number {
  return (swMask ^ (1 << index)) & 0x3ff;
}

/** Active-Low check for `KEY[index]` (`0` = pressed, `1` = released). */
export function isKeyPressed(keyMask: number, index: number): boolean {
  return ((keyMask >>> index) & 1) === 0;
}

export function formatBinary(value: number, width: number): string {
  return (value >>> 0).toString(2).padStart(width, '0').slice(-width);
}

export function formatHex(value: number, digits: number): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(digits, '0')}`;
}

export function formatFrequency(hz: number): string {
  if (hz <= 0) return '0 Hz';
  if (hz >= 1_000_000) return `${(hz / 1_000_000).toFixed(2)} MHz`;
  if (hz >= 1_000) return `${(hz / 1_000).toFixed(2)} kHz`;
  return `${hz} Hz`;
}

export function formatCycles(cycles: bigint): string {
  return cycles.toLocaleString('en-US');
}
