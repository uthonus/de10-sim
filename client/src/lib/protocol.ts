/**
 * Browser-native Binary Protocol (`ArrayBuffer` + `DataView`, Little-Endian).
 * Byte-for-byte identical to `server/src/sim/protocol.ts`.
 *
 * Downstream Command (Client -> Server, 8 bytes):
 *   [0] u8  op
 *   [1] u8  reserved (0)
 *   [2] u16 a        (e.g. SW[9:0])
 *   [4] u32 b        (e.g. KEY[3:0], freqHz, or step count)
 *
 * Upstream State Frame (Server -> Client, 32 bytes):
 *   [0]  u32 magic   0x30314544 ('DE10' LE)
 *   [4]  u8  version 1
 *   [5]  u8  flags   FrameFlag bitmask
 *   [6]  u16 seq     command sequence counter
 *   [8]  u64 cycles  total completed CLOCK_50 cycles
 *   [16] u32 simHz   measured C++ simulation speed (cycles/sec)
 *   [20] u16 ledr    LEDR[9:0] (Active-High: 1=ON, 0=OFF)
 *   [22] u8  hex0..5 HEX0..HEX5 (Active-Low: 0=seg ON, 1=seg OFF; bit[0]=a..bit[6]=g)
 *   [28] u16 sw      SW[9:0] echo (Active-High)
 *   [30] u8  key     KEY[3:0] echo (Active-Low: 0=pressed, 1=released)
 *   [31] u8  clk     CLOCK_50 level
 */

export const PROTOCOL_VERSION = 1;
export const FRAME_MAGIC = 0x30314544;
export const FRAME_SIZE = 32;
export const COMMAND_SIZE = 8;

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

/** Mutable state target for zero-allocation hot-path decoding. */
export interface MutableHardwareBuffer {
  version: number;
  flags: number;
  seq: number;
  cycles: bigint;
  simHz: number;
  ledr: number;
  readonly hex: Uint8Array; // length 6
  sw: number;
  key: number;
  clk: number;
}

export function encodeCommand(op: OpCode, a = 0, b = 0): ArrayBuffer {
  const buf = new ArrayBuffer(COMMAND_SIZE);
  const view = new DataView(buf);
  view.setUint8(0, op);
  view.setUint8(1, 0);
  view.setUint16(2, a & 0xffff, true);
  view.setUint32(4, b >>> 0, true);
  return buf;
}

export function decodeFrameInto(
  buf: ArrayBufferLike,
  byteOffset: number,
  out: MutableHardwareBuffer,
): boolean {
  if (buf.byteLength - byteOffset < FRAME_SIZE) return false;
  const view = new DataView(buf, byteOffset, FRAME_SIZE);
  const magic = view.getUint32(0, true);
  if (magic !== FRAME_MAGIC) return false;

  out.version = view.getUint8(4);
  out.flags = view.getUint8(5);
  out.seq = view.getUint16(6, true);
  out.cycles = view.getBigUint64(8, true);
  out.simHz = view.getUint32(16, true);
  out.ledr = view.getUint16(20, true) & 0x3ff;
  out.hex[0] = view.getUint8(22) & 0x7f;
  out.hex[1] = view.getUint8(23) & 0x7f;
  out.hex[2] = view.getUint8(24) & 0x7f;
  out.hex[3] = view.getUint8(25) & 0x7f;
  out.hex[4] = view.getUint8(26) & 0x7f;
  out.hex[5] = view.getUint8(27) & 0x7f;
  out.sw = view.getUint16(28, true) & 0x3ff;
  out.key = view.getUint8(30) & 0x0f;
  out.clk = view.getUint8(31) & 1;
  return true;
}

export function decodeFrame(buf: ArrayBufferLike, byteOffset = 0): SimFrame {
  if (buf.byteLength - byteOffset < FRAME_SIZE) {
    throw new Error(`Frame buffer too short (${buf.byteLength - byteOffset} < ${FRAME_SIZE})`);
  }
  const view = new DataView(buf, byteOffset, FRAME_SIZE);
  const magic = view.getUint32(0, true);
  if (magic !== FRAME_MAGIC) {
    throw new Error(`Invalid frame magic 0x${magic.toString(16)}`);
  }
  return {
    version: view.getUint8(4),
    flags: view.getUint8(5),
    seq: view.getUint16(6, true),
    cycles: view.getBigUint64(8, true),
    simHz: view.getUint32(16, true),
    ledr: view.getUint16(20, true),
    hex: [
      view.getUint8(22),
      view.getUint8(23),
      view.getUint8(24),
      view.getUint8(25),
      view.getUint8(26),
      view.getUint8(27),
    ],
    sw: view.getUint16(28, true),
    key: view.getUint8(30),
    clk: view.getUint8(31),
  };
}
