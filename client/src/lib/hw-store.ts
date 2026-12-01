/**
 * High-performance, zero-React-re-render Hardware State Store
 * with Pre-Allocated TypedArray Waveform Ring Buffer & IEEE 1364 VCD Exporter.
 *
 * Incoming 32-byte WebSocket binary frames mutate `buffer` in place (`decodeFrameInto`)
 * and schedule a single `requestAnimationFrame` pass. Subscribers update SVG/DOM/Canvas
 * directly via `ref`s — `useState` is NEVER called per clock/frame!
 */
import { formatBinary } from './de10-hw.js';
import { decodeFrameInto, FrameFlag, type MutableHardwareBuffer } from './protocol.js';

export type HardwareSubscriber = (state: Readonly<MutableHardwareBuffer>) => void;

export const WAVE_CAPACITY = 240;

export interface WaveformSnapshotView {
  readonly count: number;
  /** Reads chronological sample `i` (`0 <= i < count`, oldest to newest) into `out`. */
  readSample(i: number, out: WaveSample): void;
}

export interface WaveSample {
  cycles: bigint;
  clk: number;
  sw: number;
  key: number;
  ledr: number;
  hex0: number;
  hex1: number;
  hex2: number;
  hex3: number;
  hex4: number;
  hex5: number;
}

export class HardwareStore {
  readonly buffer: MutableHardwareBuffer = {
    version: 1,
    flags: 0,
    seq: 0,
    cycles: 0n,
    simHz: 0,
    ledr: 0x000,
    hex: new Uint8Array([0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f]),
    sw: 0x000,
    key: 0x0f, // Active-Low: all 4 buttons released (1)
    clk: 0,
  };

  /** Authoritative local input state driven by user switches & pushbuttons. */
  private localSw = 0x000;
  private pointerDownMask = 0;
  private keyDownMask = 0;

  /** Pre-allocated ring buffer for 60 FPS Canvas 2D Mini Waveform (zero runtime GC). */
  private waveEnabled = false;
  private waveFrozen = false;
  private waveHead = 0; // next write slot
  private waveCount = 0;
  private waveSynthTick = 0;
  private readonly waveCycles = new BigUint64Array(WAVE_CAPACITY);
  private readonly waveClk = new Uint8Array(WAVE_CAPACITY);
  private readonly waveSw = new Uint16Array(WAVE_CAPACITY);
  private readonly waveKey = new Uint8Array(WAVE_CAPACITY);
  private readonly waveLedr = new Uint16Array(WAVE_CAPACITY);
  private readonly waveHex = new Uint8Array(WAVE_CAPACITY * 6);

  private readonly subscribers = new Set<HardwareSubscriber>();
  private rafId: number | null = null;
  private dirty = false;

  readonly waveformView: WaveformSnapshotView = {
    get count() {
      return 0;
    },
    readSample: () => undefined,
  };

  constructor() {
    this.waveformView = {
      count: 0,
      readSample: (i: number, out: WaveSample): void => {
        if (i < 0 || i >= this.waveCount) return;
        const start =
          this.waveCount < WAVE_CAPACITY ? 0 : this.waveHead;
        const slot = (start + i) % WAVE_CAPACITY;
        out.cycles = this.waveCycles[slot] ?? 0n;
        out.clk = this.waveClk[slot] ?? 0;
        out.sw = this.waveSw[slot] ?? 0;
        out.key = this.waveKey[slot] ?? 0x0f;
        out.ledr = this.waveLedr[slot] ?? 0;
        const hBase = slot * 6;
        out.hex0 = this.waveHex[hBase] ?? 0x7f;
        out.hex1 = this.waveHex[hBase + 1] ?? 0x7f;
        out.hex2 = this.waveHex[hBase + 2] ?? 0x7f;
        out.hex3 = this.waveHex[hBase + 3] ?? 0x7f;
        out.hex4 = this.waveHex[hBase + 4] ?? 0x7f;
        out.hex5 = this.waveHex[hBase + 5] ?? 0x7f;
      },
    };
  }

  get sw(): number {
    return this.localSw;
  }

  /** Current Active-Low `KEY[3:0]` value (`0` = pressed, `1` = released). */
  get key(): number {
    const pressed = (this.pointerDownMask | this.keyDownMask) & 0x0f;
    return (~pressed) & 0x0f;
  }

  get sampleCount(): number {
    return this.waveCount;
  }

  get isWaveformFrozen(): boolean {
    return this.waveFrozen;
  }

  setWaveformEnabled(enabled: boolean): void {
    const was = this.waveEnabled;
    this.waveEnabled = enabled;
    if (enabled && !was && this.waveCount === 0) {
      this.recordSample(true);
      this.schedulePaint();
    }
  }

  setWaveformFrozen(frozen: boolean): void {
    this.waveFrozen = frozen;
    this.schedulePaint();
  }

  clearWaveform(): void {
    this.waveHead = 0;
    this.waveCount = 0;
    this.waveSynthTick = 0;
    if (this.waveEnabled && !this.waveFrozen) {
      this.recordSample(true);
    }
    this.schedulePaint();
  }

  readWaveSample(index: number, out: WaveSample): boolean {
    if (index < 0 || index >= this.waveCount) return false;
    this.waveformView.readSample(index, out);
    return true;
  }

  private recordSample(force: boolean): void {
    if (!this.waveEnabled || this.waveFrozen) return;

    const b = this.buffer;
    if (!force && this.waveCount > 0) {
      const lastSlot = (this.waveHead + WAVE_CAPACITY - 1) % WAVE_CAPACITY;
      const hBase = lastSlot * 6;
      const sameSignals =
        this.waveCycles[lastSlot] === b.cycles &&
        this.waveSw[lastSlot] === b.sw &&
        this.waveKey[lastSlot] === b.key &&
        this.waveLedr[lastSlot] === b.ledr &&
        this.waveHex[hBase] === b.hex[0] &&
        this.waveHex[hBase + 1] === b.hex[1] &&
        this.waveHex[hBase + 2] === b.hex[2] &&
        this.waveHex[hBase + 3] === b.hex[3] &&
        this.waveHex[hBase + 4] === b.hex[4] &&
        this.waveHex[hBase + 5] === b.hex[5];

      const isRunning = (b.flags & FrameFlag.RUNNING) !== 0;
      if (sameSignals && !isRunning) {
        return;
      }
    }

    const slot = this.waveHead;
    this.waveCycles[slot] = b.cycles;
    // Synthesize visual clock toggle when clock cycles advance between 60 FPS snapshots
    if ((b.flags & FrameFlag.HAS_CLOCK) !== 0 && ((b.flags & FrameFlag.RUNNING) !== 0 || b.cycles > 0n)) {
      this.waveSynthTick ^= 1;
      this.waveClk[slot] = this.waveSynthTick;
    } else {
      this.waveClk[slot] = b.clk & 1;
    }
    this.waveSw[slot] = b.sw;
    this.waveKey[slot] = b.key;
    this.waveLedr[slot] = b.ledr;
    const hBase = slot * 6;
    this.waveHex[hBase] = b.hex[0] ?? 0x7f;
    this.waveHex[hBase + 1] = b.hex[1] ?? 0x7f;
    this.waveHex[hBase + 2] = b.hex[2] ?? 0x7f;
    this.waveHex[hBase + 3] = b.hex[3] ?? 0x7f;
    this.waveHex[hBase + 4] = b.hex[4] ?? 0x7f;
    this.waveHex[hBase + 5] = b.hex[5] ?? 0x7f;

    this.waveHead = (slot + 1) % WAVE_CAPACITY;
    if (this.waveCount < WAVE_CAPACITY) {
      this.waveCount++;
    }
  }

  /** Exports recorded waveform samples as a standard IEEE 1364 `.vcd` file for GTKWave. */
  exportVcd(moduleName = 'de10_standard'): string {
    const safeMod = moduleName.replace(/[^A-Za-z0-9_]/g, '_') || 'de10_standard';
    const lines: string[] = [
      `$date ${new Date().toISOString()} $end`,
      '$version Terasic DE10-Standard Web Simulator $end',
      '$timescale 20 ns $end',
      `$scope module ${safeMod} $end`,
      '$var wire 1 ! CLOCK_50 $end',
      '$var wire 10 " SW [9:0] $end',
      '$var wire 4 # KEY [3:0] $end',
      '$var wire 10 $ LEDR [9:0] $end',
      '$var wire 7 % HEX0 [6:0] $end',
      '$var wire 7 & HEX1 [6:0] $end',
      "$var wire 7 ' HEX2 [6:0] $end",
      '$var wire 7 ( HEX3 [6:0] $end',
      '$var wire 7 ) HEX4 [6:0] $end',
      '$var wire 7 * HEX5 [6:0] $end',
      '$upscope $end',
      '$enddefinitions $end',
    ];

    const tmp: WaveSample = {
      cycles: 0n,
      clk: 0,
      sw: 0,
      key: 0x0f,
      ledr: 0,
      hex0: 0x7f,
      hex1: 0x7f,
      hex2: 0x7f,
      hex3: 0x7f,
      hex4: 0x7f,
      hex5: 0x7f,
    };

    const total = this.waveCount;
    if (total === 0) {
      // Emit current instantaneous state at #0
      const b = this.buffer;
      lines.push(
        '#0',
        `${b.clk & 1}!`,
        `b${formatBinary(b.sw, 10)} "`,
        `b${formatBinary(b.key, 4)} #`,
        `b${formatBinary(b.ledr, 10)} $`,
        `b${formatBinary(b.hex[0] ?? 0x7f, 7)} %`,
        `b${formatBinary(b.hex[1] ?? 0x7f, 7)} &`,
        `b${formatBinary(b.hex[2] ?? 0x7f, 7)} '`,
        `b${formatBinary(b.hex[3] ?? 0x7f, 7)} (`,
        `b${formatBinary(b.hex[4] ?? 0x7f, 7)} )`,
        `b${formatBinary(b.hex[5] ?? 0x7f, 7)} *`,
      );
      return lines.join('\n') + '\n';
    }

    let vcdTime = 0n;
    let prevCycles: bigint | null = null;
    for (let i = 0; i < total; i++) {
      this.readWaveSample(i, tmp);
      if (i === 0) {
        vcdTime = 0n;
      } else if (prevCycles !== null && tmp.cycles > prevCycles) {
        const delta = tmp.cycles - prevCycles;
        // Clamp huge max-speed jumps in VCD viewer so transitions remain easy to inspect
        vcdTime += delta > 1000n ? 1000n : delta;
      } else {
        vcdTime += 1n;
      }
      prevCycles = tmp.cycles;

      lines.push(
        `#${vcdTime.toString()}`,
        `${tmp.clk & 1}!`,
        `b${formatBinary(tmp.sw, 10)} "`,
        `b${formatBinary(tmp.key, 4)} #`,
        `b${formatBinary(tmp.ledr, 10)} $`,
        `b${formatBinary(tmp.hex0, 7)} %`,
        `b${formatBinary(tmp.hex1, 7)} &`,
        `b${formatBinary(tmp.hex2, 7)} '`,
        `b${formatBinary(tmp.hex3, 7)} (`,
        `b${formatBinary(tmp.hex4, 7)} )`,
        `b${formatBinary(tmp.hex5, 7)} *`,
      );
    }

    return lines.join('\n') + '\n';
  }

  subscribe(fn: HardwareSubscriber): () => void {
    this.subscribers.add(fn);
    fn(this.buffer);
    return () => {
      this.subscribers.delete(fn);
      if (this.subscribers.size === 0 && this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    };
  }

  /** Ingests a 32-byte binary frame from WebSocket without triggering any React state update. */
  ingestBinaryFrame(data: ArrayBufferLike): boolean {
    const ok = decodeFrameInto(data, 0, this.buffer);
    if (!ok) return false;
    this.buffer.sw = this.localSw;
    this.buffer.key = this.key;
    this.recordSample(false);
    this.schedulePaint();
    return true;
  }

  /** Optimistically sets `SW[9:0]` (Active-High) and schedules a paint on the next rAF. */
  setSwitchMask(nextSw: number): number {
    const clamped = nextSw & 0x3ff;
    this.localSw = clamped;
    this.buffer.sw = clamped;
    this.recordSample(false);
    this.schedulePaint();
    return clamped;
  }

  /** Updates pointer hold state for `KEY[index]` (0..3) and returns the new Active-Low `KEY[3:0]`. */
  setPointerKey(index: number, isDown: boolean): { changed: boolean; keyActiveLow: number } {
    const prevKey = this.key;
    if (isDown) this.pointerDownMask |= 1 << index;
    else this.pointerDownMask &= ~(1 << index);
    const nextKey = this.key;
    if (nextKey !== prevKey) {
      this.buffer.key = nextKey;
      this.recordSample(false);
      this.schedulePaint();
      return { changed: true, keyActiveLow: nextKey };
    }
    return { changed: false, keyActiveLow: nextKey };
  }

  /** Updates keyboard shortcut hold state for `KEY[index]` (0..3) and returns Active-Low `KEY[3:0]`. */
  setKeyboardKey(index: number, isDown: boolean): { changed: boolean; keyActiveLow: number } {
    const prevKey = this.key;
    if (isDown) this.keyDownMask |= 1 << index;
    else this.keyDownMask &= ~(1 << index);
    const nextKey = this.key;
    if (nextKey !== prevKey) {
      this.buffer.key = nextKey;
      this.recordSample(false);
      this.schedulePaint();
      return { changed: true, keyActiveLow: nextKey };
    }
    return { changed: false, keyActiveLow: nextKey };
  }

  /** Releases all held buttons immediately (called on window blur / tab switch to prevent stuck keys). */
  releaseAllKeys(): { changed: boolean; keyActiveLow: number } {
    const prevKey = this.key;
    this.pointerDownMask = 0;
    this.keyDownMask = 0;
    const nextKey = this.key;
    if (nextKey !== prevKey) {
      this.buffer.key = nextKey;
      this.recordSample(false);
      this.schedulePaint();
      return { changed: true, keyActiveLow: nextKey };
    }
    return { changed: false, keyActiveLow: nextKey };
  }

  /** Clears board outputs (e.g. when stopping or before loading a new design), preserving `SW` positions. */
  resetOutputs(): void {
    this.buffer.flags = this.buffer.flags & FrameFlag.HAS_CLOCK;
    this.buffer.cycles = 0n;
    this.buffer.simHz = 0;
    this.buffer.ledr = 0x000;
    this.buffer.hex.fill(0x7f);
    this.buffer.sw = this.localSw;
    this.buffer.key = this.key;
    this.clearWaveform();
    this.schedulePaint();
  }

  private schedulePaint(): void {
    this.dirty = true;
    if (this.rafId !== null) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.flush();
      return;
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.flush();
    });
  }

  private flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    for (const sub of this.subscribers) {
      sub(this.buffer);
    }
  }
}
