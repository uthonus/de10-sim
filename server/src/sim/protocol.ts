/**
 * Binary protocol between the Node server and the generated C++ harness.
 * All integers are little-endian. The constants here are also emitted into
 * the generated sim_main.cpp, so both sides always agree.
 *
 * Command  (Node -> harness, stdin, 8 bytes):
 *   [0] u8  op
 *   [1] u8  reserved (0)
 *   [2] u16 a
 *   [4] u32 b
 *
 * Frame    (harness -> Node, protocol fd, 32 bytes):
 *   [0]  u32 magic  'DE10' (0x30314544)
 *   [4]  u8  version
 *   [5]  u8  flags   (FrameFlag)
 *   [6]  u16 seq     commands processed (mod 2^16)
 *   [8]  u64 cycles  completed CLOCK_50 cycles since last reset
 *   [16] u32 simHz   measured simulation speed (cycles/s)
 *   [20] u16 LEDR    (bits 9..0, active-high)
 *   [22] u8  HEX0..HEX5 (bits 6..0, active-low, bit0 = segment a)
 *   [28] u16 SW echo
 *   [30] u8  KEY echo (active-low)
 *   [31] u8  CLOCK_50 level
 */

export const PROTOCOL_VERSION = 1;
export const FRAME_MAGIC = 0x30314544; // "DE10" little-endian
export const FRAME_SIZE = 32;
export const COMMAND_SIZE = 8;
/** Output frame rate while running. */
export const FRAME_RATE_HZ = 60;

export const Op = {
  SET_INPUTS: 1,
  SET_FREQ: 2,
  RUN: 3,
  PAUSE: 4,
  STEP: 5,
  RESET: 6,
  QUIT: 7,
  PING: 8,
} as const;
export type OpCode = (typeof Op)[keyof typeof Op];

export const FrameFlag = {
  RUNNING: 1,
  FINISHED: 2,
  HELLO: 4,
  ACK: 8,
  HAS_CLOCK: 16,
} as const;

/** Maximum cycles accepted by one STEP command. */
export const MAX_STEP_CYCLES = 0xffffffff;

export interface SimFrame {
  readonly version: number;
  readonly flags: number;
  readonly seq: number;
  readonly cycles: bigint;
  readonly simHz: number;
  readonly ledr: number;
  readonly hex: readonly [number, number, number, number, number, number];
  readonly sw: number;
  readonly key: number;
  readonly clk: number;
}

export function encodeCommand(op: OpCode, a = 0, b = 0): Buffer {
  const buf = Buffer.alloc(COMMAND_SIZE);
  buf.writeUInt8(op, 0);
  buf.writeUInt8(0, 1);
  buf.writeUInt16LE(a & 0xffff, 2);
  buf.writeUInt32LE(b >>> 0, 4);
  return buf;
}

export function decodeFrame(buf: Buffer, offset = 0): SimFrame {
  const magic = buf.readUInt32LE(offset);
  if (magic !== FRAME_MAGIC) throw new Error(`Bad frame magic 0x${magic.toString(16)}`);
  return {
    version: buf.readUInt8(offset + 4),
    flags: buf.readUInt8(offset + 5),
    seq: buf.readUInt16LE(offset + 6),
    cycles: buf.readBigUInt64LE(offset + 8),
    simHz: buf.readUInt32LE(offset + 16),
    ledr: buf.readUInt16LE(offset + 20),
    hex: [
      buf.readUInt8(offset + 22),
      buf.readUInt8(offset + 23),
      buf.readUInt8(offset + 24),
      buf.readUInt8(offset + 25),
      buf.readUInt8(offset + 26),
      buf.readUInt8(offset + 27),
    ],
    sw: buf.readUInt16LE(offset + 28),
    key: buf.readUInt8(offset + 30),
    clk: buf.readUInt8(offset + 31),
  };
}
