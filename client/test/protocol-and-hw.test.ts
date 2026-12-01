/**
 * Client-side unit tests verifying:
 *   1. Byte-for-byte parity between Client `ArrayBuffer`/`DataView` protocol (`client/src/lib/protocol.ts`)
 *      and Backend Node `Buffer` protocol (`server/src/sim/protocol.ts`) for 8-byte Commands & 32-byte Frames.
 *   2. Terasic DE10-Standard Active-Low 7-segment mapping (`0x40` = '0', `0x79` = '1', `0x7F` = all OFF)
 *      and Active-Low KEY / Active-High SW & LEDR logic.
 *   3. Zero-allocation `HardwareStore` state ingestion & anti-stuck key release.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  decodeFrame as serverDecodeFrame,
  encodeCommand as serverEncodeCommand,
} from '../../server/src/sim/protocol.js';
import {
  decodeHexSegments,
  HEX_INDICES_LTR,
  hexByteToGlyph,
  isHexSegmentOn,
  isKeyPressed,
  isLedOn,
  isSwitchUp,
  KEY_INDICES_LTR,
  TEN_INDICES_LTR,
  toggleSwitchBit,
} from '../src/lib/de10-hw.js';
import { HardwareStore } from '../src/lib/hw-store.js';
import { computeAutoPinMap, resolveSmartTopModule } from '../src/lib/pin-suggest.js';
import type { ModuleInfo } from '../src/lib/types.js';
import {
  COMMAND_SIZE,
  decodeFrame as clientDecodeFrame,
  decodeFrameInto,
  encodeCommand as clientEncodeCommand,
  FRAME_MAGIC,
  FRAME_SIZE,
  FrameFlag,
  Op,
  PROTOCOL_VERSION,
} from '../src/lib/protocol.js';

describe('Client <-> Backend Binary Protocol Byte-for-Byte Parity', () => {
  it('encodes 8-byte commands identically to server/src/sim/protocol.ts across all opcodes', () => {
    const cases = [
      { op: Op.SET_INPUTS, a: 0x2a5, b: 0x0d },
      { op: Op.SET_FREQ, a: 0, b: 1_000_000 },
      { op: Op.SET_FREQ, a: 0, b: 0 }, // Max Speed
      { op: Op.RUN, a: 0, b: 0 },
      { op: Op.PAUSE, a: 0, b: 0 },
      { op: Op.STEP, a: 0, b: 25 },
      { op: Op.RESET, a: 0, b: 0 },
      { op: Op.QUIT, a: 0, b: 0 },
      { op: Op.PING, a: 0xffff, b: 0xffffffff },
    ] as const;

    for (const c of cases) {
      const clientAb = clientEncodeCommand(c.op, c.a, c.b);
      assert.equal(clientAb.byteLength, COMMAND_SIZE);
      const clientBytes = Buffer.from(clientAb);
      const serverBytes = serverEncodeCommand(c.op, c.a, c.b);
      assert.deepEqual(clientBytes, serverBytes, `Mismatch on op=${c.op}`);
    }
  });

  it('decodes 32-byte simulation frames identically to backend (including 64-bit cycle counts)', () => {
    // Construct a canonical 32-byte binary frame exactly as C++ `emit()` writes it
    const raw = Buffer.alloc(FRAME_SIZE);
    raw.writeUInt32LE(FRAME_MAGIC, 0);
    raw.writeUInt8(PROTOCOL_VERSION, 4);
    raw.writeUInt8(FrameFlag.RUNNING | FrameFlag.ACK | FrameFlag.HAS_CLOCK, 5);
    raw.writeUInt16LE(0x9abc, 6);
    raw.writeBigUInt64LE(0x0000_0005_1234_5678n, 8); // > 32-bit cycle count!
    raw.writeUInt32LE(14_500_000, 16); // 14.5 MHz
    raw.writeUInt16LE(0b10_0101_1010, 20); // LEDR = 0x25A
    const hexBytes = [0x40, 0x79, 0x24, 0x30, 0x19, 0x7f] as const;
    for (let i = 0; i < 6; i++) {
      raw.writeUInt8(hexBytes[i]!, 22 + i);
    }
    raw.writeUInt16LE(0b01_1111_0001, 28); // SW = 0x1F1
    raw.writeUInt8(0b1101, 30); // KEY = 0x0D (KEY[1] pressed)
    raw.writeUInt8(1, 31); // CLOCK_50 = 1

    const arrayBuf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const fromClient = clientDecodeFrame(arrayBuf);
    const fromServer = serverDecodeFrame(raw);

    assert.deepEqual(fromClient, fromServer);
    assert.equal(fromClient.cycles, 0x0000_0005_1234_5678n);
    assert.equal(fromClient.simHz, 14_500_000);
    assert.equal(fromClient.ledr, 0x25a);
    assert.deepEqual(fromClient.hex, [0x40, 0x79, 0x24, 0x30, 0x19, 0x7f]);
    assert.equal(fromClient.sw, 0x1f1);
    assert.equal(fromClient.key, 0x0d);
    assert.equal(fromClient.clk, 1);

    // Also verify zero-allocation `decodeFrameInto` via `HardwareStore`
    const store = new HardwareStore();
    store.setSwitchMask(0x1f1);
    store.setPointerKey(1, true); // KEY[1] pressed -> 0x0D
    assert.equal(store.ingestBinaryFrame(arrayBuf), true);
    assert.equal(store.buffer.ledr, 0x25a);
    assert.deepEqual([...store.buffer.hex], [0x40, 0x79, 0x24, 0x30, 0x19, 0x7f]);
    assert.equal(store.buffer.cycles, 0x0000_0005_1234_5678n);

    // Rejects corrupted magic without mutating buffer
    const bad = new ArrayBuffer(32);
    assert.equal(decodeFrameInto(bad, 0, store.buffer), false);
  });
});

describe('DE10-Standard Physical Polarity & 7-Segment Active-Low Mapping', () => {
  it('maps 0x40 -> digit 0, 0x79 -> digit 1, and 0x7F -> all segments OFF (bit[0]=a .. bit[6]=g)', () => {
    // 0x40 = 7'b100_0000: a..f = 0 (ON), g = 1 (OFF) -> Digit '0'
    assert.deepEqual(decodeHexSegments(0x40), [true, true, true, true, true, true, false]);
    assert.equal(hexByteToGlyph(0x40), '0');
    assert.equal(isHexSegmentOn(0x40, 0), true);  // seg a ON
    assert.equal(isHexSegmentOn(0x40, 6), false); // seg g OFF

    // 0x79 = 7'b111_1001: b,c = 0 (ON), a,d,e,f,g = 1 (OFF) -> Digit '1'
    assert.deepEqual(decodeHexSegments(0x79), [false, true, true, false, false, false, false]);
    assert.equal(hexByteToGlyph(0x79), '1');

    // 0x7F = 7'b111_1111: all 7 segments = 1 (OFF) -> Blank
    assert.deepEqual(decodeHexSegments(0x7f), [false, false, false, false, false, false, false]);
    assert.equal(hexByteToGlyph(0x7f), ' ');

    // 0x00 = 7'b000_0000: all 7 segments = 0 (ON) -> Digit '8'
    assert.deepEqual(decodeHexSegments(0x00), [true, true, true, true, true, true, true]);
    assert.equal(hexByteToGlyph(0x00), '8');
  });

  it('enforces exact DE10 left-to-right physical order and anti-stuck Active-Low KEY behavior', () => {
    assert.deepEqual(HEX_INDICES_LTR, [5, 4, 3, 2, 1, 0]);
    assert.deepEqual(TEN_INDICES_LTR, [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    assert.deepEqual(KEY_INDICES_LTR, [3, 2, 1, 0]);

    // Active-High SW & LEDR
    const sw = toggleSwitchBit(0, 9);
    assert.equal(sw, 0x200);
    assert.equal(isSwitchUp(sw, 9), true);
    assert.equal(isSwitchUp(sw, 0), false);
    assert.equal(isLedOn(0x001, 0), true);
    assert.equal(isLedOn(0x001, 1), false);

    // Active-Low KEY + pointer/keyboard hold & blur release
    const store = new HardwareStore();
    assert.equal(store.key, 0x0f);
    assert.equal(isKeyPressed(store.key, 0), false);

    store.setPointerKey(0, true); // Hold KEY0 with mouse
    store.setKeyboardKey(3, true); // Hold KEY3 with shortcut '4'
    assert.equal(store.key, 0b0110); // KEY3=0, KEY2=1, KEY1=1, KEY0=0
    assert.equal(isKeyPressed(store.key, 0), true);
    assert.equal(isKeyPressed(store.key, 3), true);

    // Window blur safety net releases all held buttons back to 0x0F
    const released = store.releaseAllKeys();
    assert.equal(released.changed, true);
    assert.equal(released.keyActiveLow, 0x0f);
  });

  it('records waveform samples only when enabled and exports valid IEEE 1364 VCD', () => {
    const store = new HardwareStore();
    // Disabled by default -> 0 samples recorded on switch flip
    store.setSwitchMask(0x005);
    assert.equal(store.sampleCount, 0);

    // Enable waveform tab -> captures initial snapshot + subsequent transitions
    store.setWaveformEnabled(true);
    assert.equal(store.sampleCount, 1);
    store.setSwitchMask(0x00a);
    store.setPointerKey(0, true);
    assert.equal(store.sampleCount, 3);

    // Freeze stops recording while hardware keeps changing
    store.setWaveformFrozen(true);
    store.setSwitchMask(0x3ff);
    assert.equal(store.sampleCount, 3);

    const vcd = store.exportVcd('lab4_top');
    assert.match(vcd, /\$scope module lab4_top \$end/);
    assert.match(vcd, /\$var wire 10 " SW \[9:0\] \$end/);
    assert.match(vcd, /\$var wire 4 # KEY \[3:0\] \$end/);
    assert.match(vcd, /#0\n/);
    assert.match(vcd, /b0000001010 "/); // SW = 0x00A
    assert.match(vcd, /b1110 #/);       // KEY0 pressed (Active-Low)
  });

  it('prioritizes active tab module in Smart Top-Module selection and computes Auto-Map', () => {
    const modules: readonly ModuleInfo[] = [
      {
        name: 'lab4tn2',
        file: 'lab4tn2.sv',
        line: 1,
        params: [],
        ports: [
          { name: 'SW', direction: 'input', width: 4 },
          { name: 'HEX0', direction: 'output', width: 7 },
        ],
        isTopCandidate: true,
      },
      {
        name: 'lab4tn5',
        file: 'lab4tn5.sv',
        line: 1,
        params: [{ name: 'DIVIDER', defaultValue: '50000000', defaultDecimal: '50000000' }],
        ports: [
          { name: 'clk', direction: 'input', width: 1 },
          { name: 'rst_n', direction: 'input', width: 1 },
          { name: 'led', direction: 'output', width: 10 },
        ],
        isTopCandidate: true,
      },
    ];

    // Switching active tab automatically switches the smart Top Module
    assert.equal(resolveSmartTopModule(modules, 'lab4tn2.sv', null), 'lab4tn2');
    assert.equal(resolveSmartTopModule(modules, 'lab4tn5.sv', null), 'lab4tn5');
    // Manual lock overrides active tab
    assert.equal(resolveSmartTopModule(modules, 'lab4tn2.sv', 'lab4tn5'), 'lab4tn5');

    const autoPins = computeAutoPinMap(modules[1]!.ports);
    assert.deepEqual(autoPins.inputs, [
      { port: 'clk', source: 'CLOCK_50', lsb: 0 },
      { port: 'rst_n', source: 'KEY', lsb: 0 },
    ]);
    assert.deepEqual(autoPins.outputs, [{ port: 'led', target: 'LEDR', lsb: 0 }]);
  });
});
