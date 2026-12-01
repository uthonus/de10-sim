import React, { useEffect, useRef } from 'react';

import {
  HEX_INDICES_LTR,
  isHexSegmentOn,
  isKeyPressed,
  isLedOn,
  isSwitchUp,
  KEY_INDICES_LTR,
  TEN_INDICES_LTR,
  toggleSwitchBit,
} from '../lib/de10-hw.js';
import type { HardwareStore } from '../lib/hw-store.js';

export interface De10BoardProps {
  readonly hwStore: HardwareStore;
  readonly onInputChange: (sw: number, keyActiveLow: number) => void;
}

/**
 * 7-segment polygon coordinates inside a local 44x68 digit cell.
 * Strict DE10-Standard bit order:
 *   index 0 = a (top)
 *   index 1 = b (top-right)
 *   index 2 = c (bottom-right)
 *   index 3 = d (bottom)
 *   index 4 = e (bottom-left)
 *   index 5 = f (top-left)
 *   index 6 = g (middle)
 */
const SEGMENT_POLYGONS: readonly string[] = [
  '11,7 35,7 31,12 14,12',     // [0] a - top
  '36,8 39,11 36,31 33,33 31,30 33,13', // [1] b - top-right
  '33,35 36,37 33,57 30,60 28,56 30,38', // [2] c - bottom-right
  '9,56 27,56 30,61 6,61',     // [3] d - bottom
  '8,35 11,38 9,55 5,60 4,57 6,37',      // [4] e - bottom-left
  '11,8 14,13 12,30 9,33 7,31 9,11',     // [5] f - top-left
  '11,32 31,32 33,34 30,36 10,36 8,34',  // [6] g - middle
];

function isEditableElementFocused(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    return true;
  }
  if (el instanceof HTMLElement) {
    if (el.isContentEditable) return true;
    if (el.closest('.monaco-editor')) return true;
  }
  return false;
}

const SHORTCUT_TO_KEY_INDEX: Readonly<Record<string, number>> = {
  '1': 0, // KEY0
  '2': 1, // KEY1
  '3': 2, // KEY2
  '4': 3, // KEY3
};

export const De10Board: React.FC<De10BoardProps> = ({ hwStore, onInputChange }) => {
  // 42 SVG <polygon> refs for HEX0..HEX5 (indexed by hexIdx * 7 + segIdx)
  const hexSegRefs = useRef<Array<SVGPolygonElement | null>>(new Array<SVGPolygonElement | null>(42).fill(null));
  // 10 LEDR core + 10 LEDR halo refs (indexed by LED index 0..9)
  const ledCoreRefs = useRef<Array<SVGRectElement | null>>(new Array<SVGRectElement | null>(10).fill(null));
  const ledHaloRefs = useRef<Array<SVGCircleElement | null>>(new Array<SVGCircleElement | null>(10).fill(null));
  // 10 SW knob <g> + 10 bit text refs (indexed by SW index 0..9)
  const swKnobRefs = useRef<Array<SVGGElement | null>>(new Array<SVGGElement | null>(10).fill(null));
  const swBitRefs = useRef<Array<SVGTextElement | null>>(new Array<SVGTextElement | null>(10).fill(null));
  // 4 KEY cap <circle> + 4 ring refs (indexed by KEY index 0..3)
  const keyCapRefs = useRef<Array<SVGCircleElement | null>>(new Array<SVGCircleElement | null>(4).fill(null));
  const keyRingRefs = useRef<Array<SVGCircleElement | null>>(new Array<SVGCircleElement | null>(4).fill(null));

  const onInputRef = useRef(onInputChange);
  onInputRef.current = onInputChange;

  // Subscribe to HardwareStore (60 FPS rAF loop, zero React re-renders)
  useEffect(() => {
    let prevLedr = -1;
    const prevHex = new Int16Array(6).fill(-1);
    let prevSw = -1;
    let prevKey = -1;

    return hwStore.subscribe((state) => {
      // 1. Update LEDR9..0 (Active-High)
      if (state.ledr !== prevLedr) {
        const diff = prevLedr < 0 ? 0x3ff : state.ledr ^ prevLedr;
        for (let i = 0; i < 10; i++) {
          if (((diff >>> i) & 1) === 0) continue;
          const on = isLedOn(state.ledr, i);
          const core = ledCoreRefs.current[i];
          const halo = ledHaloRefs.current[i];
          if (core) {
            core.setAttribute('fill', on ? '#ff3333' : '#2c1518');
            core.setAttribute('stroke', on ? '#ff9494' : '#472529');
          }
          if (halo) {
            halo.setAttribute('opacity', on ? '0.75' : '0');
          }
        }
        prevLedr = state.ledr;
      }

      // 2. Update HEX5..0 (Active-Low: bit 0 = segment ON)
      for (let h = 0; h < 6; h++) {
        const byteVal = state.hex[h] ?? 0x7f;
        if (byteVal === prevHex[h]) continue;
        const diff = prevHex[h] !== undefined && prevHex[h]! >= 0 ? byteVal ^ prevHex[h]! : 0x7f;
        for (let s = 0; s < 7; s++) {
          if (((diff >>> s) & 1) === 0) continue;
          const poly = hexSegRefs.current[h * 7 + s];
          if (!poly) continue;
          const lit = isHexSegmentOn(byteVal, s);
          poly.setAttribute('fill', lit ? '#ff2a2a' : '#22171b');
          poly.setAttribute('filter', lit ? 'url(#de10-seg-glow)' : 'none');
        }
        prevHex[h] = byteVal;
      }

      // 3. Update SW9..0 (Active-High: 1 = UP, 0 = DOWN)
      if (state.sw !== prevSw) {
        const diff = prevSw < 0 ? 0x3ff : state.sw ^ prevSw;
        for (let i = 0; i < 10; i++) {
          if (((diff >>> i) & 1) === 0) continue;
          const up = isSwitchUp(state.sw, i);
          const knob = swKnobRefs.current[i];
          const label = swBitRefs.current[i];
          if (knob) {
            knob.setAttribute('transform', up ? 'translate(0, 0)' : 'translate(0, 22)');
          }
          if (label) {
            label.textContent = up ? '1' : '0';
            label.setAttribute('fill', up ? '#38bdf8' : '#64748b');
          }
        }
        prevSw = state.sw;
      }

      // 4. Update KEY3..0 (Active-Low: 0 = PRESSED, 1 = RELEASED)
      if (state.key !== prevKey) {
        const diff = prevKey < 0 ? 0x0f : state.key ^ prevKey;
        for (let i = 0; i < 4; i++) {
          if (((diff >>> i) & 1) === 0) continue;
          const pressed = isKeyPressed(state.key, i);
          const cap = keyCapRefs.current[i];
          const ring = keyRingRefs.current[i];
          if (cap) {
            cap.setAttribute('r', pressed ? '13.5' : '15');
            cap.setAttribute('fill', pressed ? '#0ea5e9' : '#1e293b');
          }
          if (ring) {
            ring.setAttribute('stroke', pressed ? '#38bdf8' : '#475569');
            ring.setAttribute('stroke-width', pressed ? '2.5' : '1.5');
          }
        }
        prevKey = state.key;
      }
    });
  }, [hwStore]);

  // Global keyboard shortcuts (1..4 -> KEY0..KEY3) & anti-stuck blur/visibility safety net
  useEffect(() => {
    const releaseEverything = (): void => {
      const res = hwStore.releaseAllKeys();
      if (res.changed) {
        onInputRef.current(hwStore.sw, res.keyActiveLow);
      }
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
      const idx = SHORTCUT_TO_KEY_INDEX[e.key];
      if (idx === undefined) return;
      if (isEditableElementFocused()) return;
      e.preventDefault();
      const res = hwStore.setKeyboardKey(idx, true);
      if (res.changed) {
        onInputRef.current(hwStore.sw, res.keyActiveLow);
      }
    };

    const onKeyUp = (e: KeyboardEvent): void => {
      const idx = SHORTCUT_TO_KEY_INDEX[e.key];
      if (idx === undefined) return;
      const res = hwStore.setKeyboardKey(idx, false);
      if (res.changed) {
        onInputRef.current(hwStore.sw, res.keyActiveLow);
      }
    };

    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') releaseEverything();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releaseEverything);
    window.addEventListener('pointerup', () => {
      // Safety net in case pointerup occurred outside window
      const res = hwStore.setPointerKey(0, false);
      const r1 = hwStore.setPointerKey(1, false);
      const r2 = hwStore.setPointerKey(2, false);
      const r3 = hwStore.setPointerKey(3, false);
      if (res.changed || r1.changed || r2.changed || r3.changed) {
        onInputRef.current(hwStore.sw, hwStore.key);
      }
    });
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', releaseEverything);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hwStore]);

  const handleToggleSwitch = (index: number): void => {
    const nextSw = hwStore.setSwitchMask(toggleSwitchBit(hwStore.sw, index));
    onInputRef.current(nextSw, hwStore.key);
  };

  const handleKeyPointerDown = (index: number, e: React.PointerEvent<SVGGElement>): void => {
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore synthetic events without capture */
    }
    const res = hwStore.setPointerKey(index, true);
    if (res.changed) {
      onInputRef.current(hwStore.sw, res.keyActiveLow);
    }
  };

  const handleKeyPointerRelease = (index: number, e: React.PointerEvent<SVGGElement>): void => {
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* ignore */
    }
    const res = hwStore.setPointerKey(index, false);
    if (res.changed) {
      onInputRef.current(hwStore.sw, res.keyActiveLow);
    }
  };

  // X positions for paired 7-seg displays: HEX5 HEX4 | HEX3 HEX2 | HEX1 HEX0
  const hexXPositions: readonly number[] = [218, 268, 330, 380, 442, 492];

  return (
    <div className="w-full select-none">
      <svg
        viewBox="0 0 760 470"
        className="w-full h-auto drop-shadow-2xl rounded-xl border border-slate-800/80 bg-slate-950"
        role="img"
        aria-label="Terasic DE10-Standard Development Board"
      >
        <defs>
          <linearGradient id="de10-pcb" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#0b3a63" />
            <stop offset="55%" stopColor="#082d4f" />
            <stop offset="100%" stopColor="#06213b" />
          </linearGradient>
          <radialGradient id="de10-led-halo" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ff3b3b" stopOpacity="0.95" />
            <stop offset="55%" stopColor="#ff1f1f" stopOpacity="0.35" />
            <stop offset="100%" stopColor="#ff0000" stopOpacity="0" />
          </radialGradient>
          <filter id="de10-seg-glow" x="-25%" y="-25%" width="150%" height="150%">
            <feGaussianBlur stdDeviation="1.6" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* PCB Substrate */}
        <rect x="14" y="18" width="732" height="438" rx="14" fill="url(#de10-pcb)" stroke="#1d5b8c" strokeWidth="2" />
        {/* Subtle PCB trace grid lines */}
        <path
          d="M 40 130 H 710 M 40 245 H 640 M 210 55 V 240 M 560 55 V 320"
          stroke="#114875"
          strokeWidth="1"
          strokeDasharray="4 6"
          opacity="0.55"
        />

        {/* 4 Corner Brass Stand-off Mounting Holes */}
        {(
          [
            [36, 40],
            [724, 40],
            [36, 434],
            [724, 434],
          ] as const
        ).map(([cx, cy], idx) => (
          <g key={idx}>
            <circle cx={cx} cy={cy} r="10" fill="#d4a24c" opacity="0.85" />
            <circle cx={cx} cy={cy} r="5.5" fill="#090d16" />
          </g>
        ))}

        {/* Top Edge Connectors (Audio, Video, VGA, RJ45 Ethernet, Dual USB, MicroSD) */}
        <g transform="translate(88, 8)">
          {/* Audio Jacks: Mic (Pink), Line-In (Blue), Line-Out (Green) */}
          <rect x="0" y="2" width="24" height="24" rx="3" fill="#ec4899" stroke="#831843" strokeWidth="1.2" />
          <rect x="30" y="2" width="24" height="24" rx="3" fill="#38bdf8" stroke="#0c4a6e" strokeWidth="1.2" />
          <rect x="60" y="2" width="24" height="24" rx="3" fill="#4ade80" stroke="#14532d" strokeWidth="1.2" />
          {/* Composite Video-In */}
          <rect x="98" y="4" width="22" height="22" rx="3" fill="#eab308" stroke="#713f12" strokeWidth="1.2" />
          {/* VGA D-SUB */}
          <rect x="136" y="0" width="72" height="28" rx="4" fill="#334155" stroke="#94a3b8" strokeWidth="1.4" />
          <rect x="150" y="6" width="44" height="15" rx="3" fill="#1d4ed8" />
          {/* RJ45 Gigabit Ethernet */}
          <rect x="226" y="0" width="52" height="34" rx="3" fill="#94a3b8" stroke="#475569" strokeWidth="1.4" />
          {/* Dual USB 2.0 Host */}
          <rect x="292" y="2" width="42" height="28" rx="2" fill="#cbd5e1" stroke="#475569" strokeWidth="1.2" />
          <rect x="342" y="2" width="42" height="28" rx="2" fill="#cbd5e1" stroke="#475569" strokeWidth="1.2" />
          {/* UART Mini-USB + MicroSD */}
          <rect x="400" y="6" width="26" height="20" rx="2" fill="#94a3b8" stroke="#475569" strokeWidth="1.2" />
          <rect x="442" y="6" width="44" height="24" rx="2" fill="#cbd5e1" stroke="#475569" strokeWidth="1.2" />
        </g>

        {/* Left Edge Connectors: USB-Blaster II, DC 12V, Red Power ON/OFF, 2x5 ADC Header */}
        <rect x="8" y="88" width="28" height="36" rx="3" fill="#cbd5e1" stroke="#475569" strokeWidth="1.2" />
        <text x="42" y="110" fill="#bae6fd" fontSize="8" fontFamily="monospace">
          USB-BLASTER II
        </text>
        <rect x="8" y="140" width="26" height="28" rx="3" fill="#1e293b" stroke="#475569" strokeWidth="1.2" />
        <circle cx="24" cy="190" r="10" fill="#ef4444" stroke="#7f1d1d" strokeWidth="2" />
        <text x="40" y="193" fill="#fecaca" fontSize="8" fontFamily="monospace" fontWeight="bold">
          PWR
        </text>
        <rect x="18" y="214" width="22" height="52" rx="2" fill="#0f172a" stroke="#475569" strokeWidth="1.2" />
        <text x="45" y="243" fill="#93c5fd" fontSize="8" fontFamily="monospace">
          ADC
        </text>

        {/* 128x64 Dots LCD Module (HPS Peripheral Visual Landmark) */}
        <g transform="translate(62, 168)">
          <rect x="0" y="0" width="132" height="86" rx="5" fill="#1e293b" stroke="#64748b" strokeWidth="1.5" />
          <rect x="9" y="9" width="114" height="64" rx="3" fill="#0c4a6e" stroke="#0284c7" strokeWidth="1" />
          <text x="66" y="36" textAnchor="middle" fill="#7dd3fc" fontSize="10" fontFamily="monospace" fontWeight="bold">
            DE10-Standard
          </text>
          <text x="66" y="51" textAnchor="middle" fill="#38bdf8" fontSize="8.5" fontFamily="monospace">
            Cyclone V SoC
          </text>
          <text x="66" y="82" textAnchor="middle" fill="#94a3b8" fontSize="7.5" fontFamily="monospace">
            128x64 LCD
          </text>
        </g>

        {/* Central Cyclone V SoC FPGA BGA Package */}
        <g transform="translate(352, 82)">
          <rect x="0" y="0" width="128" height="128" rx="6" fill="#18181b" stroke="#52525b" strokeWidth="2" />
          <rect x="10" y="10" width="108" height="108" rx="3" fill="#27272a" stroke="#3f3f46" strokeWidth="1" />
          <text x="64" y="42" textAnchor="middle" fill="#e4e4e7" fontSize="13" fontFamily="sans-serif" fontWeight="bold">
            ALTERA
          </text>
          <text x="64" y="62" textAnchor="middle" fill="#38bdf8" fontSize="11.5" fontFamily="sans-serif" fontWeight="bold">
            Cyclone V
          </text>
          <text x="64" y="76" textAnchor="middle" fill="#f97316" fontSize="9.5" fontFamily="monospace" fontWeight="bold">
            SoC FPGA
          </text>
          <text x="64" y="96" textAnchor="middle" fill="#a1a1aa" fontSize="7.5" fontFamily="monospace">
            5CSXFC6D6F31C6N
          </text>
        </g>

        {/* ISSI SDRAM Chip + Terasic Silkscreen */}
        <rect x="242" y="112" width="66" height="40" rx="3" fill="#18181b" stroke="#52525b" strokeWidth="1.3" />
        <text x="275" y="135" textAnchor="middle" fill="#d4d4d8" fontSize="10" fontFamily="monospace" fontWeight="bold">
          ISSI
        </text>
        <rect x="242" y="68" width="76" height="24" rx="3" fill="#0f172a" stroke="#38bdf8" strokeWidth="1" />
        <text x="280" y="84" textAnchor="middle" fill="#f8fafc" fontSize="11" fontFamily="sans-serif" fontWeight="bold">
          terasIC
        </text>

        {/* Right Side 40-pin GPIO & HSMC Expansion Headers */}
        <g transform="translate(640, 74)">
          <rect x="0" y="0" width="26" height="176" rx="2" fill="#0f172a" stroke="#475569" strokeWidth="1.4" />
          {Array.from({ length: 20 }, (_, r) => (
            <g key={r}>
              <circle cx="8.5" cy={9 + r * 8.4} r="2" fill="#facc15" />
              <circle cx="17.5" cy={9 + r * 8.4} r="2" fill="#facc15" />
            </g>
          ))}
          <text x="13" y="-6" textAnchor="middle" fill="#bae6fd" fontSize="8" fontFamily="monospace">
            GPIO 2x20
          </text>

          {/* HSMC High-Speed Mezzanine Connector */}
          <rect x="40" y="10" width="28" height="166" rx="3" fill="#1e293b" stroke="#64748b" strokeWidth="1.4" />
          <line x1="54" y1="18" x2="54" y2="168" stroke="#cbd5e1" strokeWidth="3" strokeDasharray="38 8" />
          <text x="54" y="-6" textAnchor="middle" fill="#bae6fd" fontSize="8" fontFamily="monospace">
            HSMC
          </text>
        </g>

        {/* Board Title Silkscreen (centered cleanly below Cyclone V chip, clear of GPIO/HSMC) */}
        <text x="416" y="223" textAnchor="middle" fill="#e0f2fe" fontSize="11.5" fontFamily="sans-serif" fontWeight="bold">
          DE10-Standard
        </text>

        {/* =================================================================== */}
        {/* SIX 7-SEGMENT DISPLAYS: HEX5 .. HEX0 (Left to Right, Active-Low)   */}
        {/* =================================================================== */}
        <g transform="translate(0, 232)">
          {HEX_INDICES_LTR.map((hexIdx, posIdx) => {
            const x = hexXPositions[posIdx] ?? 218;
            return (
              <g key={hexIdx} transform={`translate(${x}, 0)`}>
                {/* 7-Seg Module Housing */}
                <rect
                  x="0"
                  y="0"
                  width="46"
                  height="68"
                  rx="4"
                  fill="#120d10"
                  stroke="#475569"
                  strokeWidth="1.3"
                />
                {/* Segments a (bit 0) through g (bit 6) */}
                {SEGMENT_POLYGONS.map((pts, segIdx) => (
                  <polygon
                    key={segIdx}
                    ref={(el) => {
                      hexSegRefs.current[hexIdx * 7 + segIdx] = el;
                    }}
                    points={pts}
                    fill="#22171b"
                  />
                ))}
                {/* Decimal point (unconnected on DE10-Standard) */}
                <circle cx="39" cy="60" r="2.3" fill="#22171b" />
                {/* Silkscreen Label */}
                <text
                  x="23"
                  y="81"
                  textAnchor="middle"
                  fill="#e2e8f0"
                  fontSize="9.5"
                  fontFamily="monospace"
                  fontWeight="bold"
                >
                  HEX{hexIdx}
                </text>
              </g>
            );
          })}
        </g>

        {/* =================================================================== */}
        {/* 10 RED USER LEDs: LEDR9 .. LEDR0 (Left to Right, Active-High)      */}
        {/* =================================================================== */}
        <g transform="translate(52, 326)">
          {TEN_INDICES_LTR.map((ledIdx, posIdx) => {
            const x = posIdx * 46;
            return (
              <g key={ledIdx} transform={`translate(${x}, 0)`}>
                <circle
                  ref={(el) => {
                    ledHaloRefs.current[ledIdx] = el;
                  }}
                  cx="16"
                  cy="11"
                  r="17"
                  fill="url(#de10-led-halo)"
                  opacity="0"
                />
                <rect
                  ref={(el) => {
                    ledCoreRefs.current[ledIdx] = el;
                  }}
                  x="7"
                  y="4"
                  width="18"
                  height="14"
                  rx="3"
                  fill="#2c1518"
                  stroke="#472529"
                  strokeWidth="1.3"
                />
                <text
                  x="16"
                  y="-3"
                  textAnchor="middle"
                  fill="#cbd5e1"
                  fontSize="8.5"
                  fontFamily="monospace"
                  fontWeight="bold"
                >
                  LEDR{ledIdx}
                </text>
              </g>
            );
          })}
        </g>

        {/* =================================================================== */}
        {/* 10 SLIDE SWITCHES: SW9 .. SW0 (Left to Right, Active-High)         */}
        {/* =================================================================== */}
        <g transform="translate(52, 358)">
          {TEN_INDICES_LTR.map((swIdx, posIdx) => {
            const x = posIdx * 46;
            return (
              <g
                key={swIdx}
                transform={`translate(${x}, 0)`}
                onClick={() => handleToggleSwitch(swIdx)}
                className="cursor-pointer group"
                role="switch"
                aria-label={`SW${swIdx}`}
              >
                {/* Outer Metal Housing */}
                <rect
                  x="2"
                  y="0"
                  width="28"
                  height="56"
                  rx="4"
                  fill="#1e293b"
                  stroke="#64748b"
                  strokeWidth="1.5"
                />
                {/* Inner Slot */}
                <rect x="8" y="6" width="16" height="44" rx="2" fill="#090d16" />
                {/* Sliding Actuator Knob (default DOWN = translate(0,22); UP = translate(0,0)) */}
                <g
                  ref={(el) => {
                    swKnobRefs.current[swIdx] = el;
                  }}
                  transform="translate(0, 22)"
                >
                  <rect
                    x="9"
                    y="7"
                    width="14"
                    height="21"
                    rx="2"
                    fill="#e2e8f0"
                    stroke="#94a3b8"
                    strokeWidth="1"
                  />
                  <line x1="11" y1="14" x2="21" y2="14" stroke="#475569" strokeWidth="1.2" />
                  <line x1="11" y1="18" x2="21" y2="18" stroke="#475569" strokeWidth="1.2" />
                  <line x1="11" y1="22" x2="21" y2="22" stroke="#475569" strokeWidth="1.2" />
                </g>
                {/* Live Bit Readout */}
                <text
                  ref={(el) => {
                    swBitRefs.current[swIdx] = el;
                  }}
                  x="16"
                  y="69"
                  textAnchor="middle"
                  fill="#64748b"
                  fontSize="9"
                  fontFamily="monospace"
                  fontWeight="bold"
                >
                  0
                </text>
                {/* Silkscreen Name */}
                <text
                  x="16"
                  y="81"
                  textAnchor="middle"
                  fill="#f1f5f9"
                  fontSize="9.5"
                  fontFamily="monospace"
                  fontWeight="bold"
                >
                  SW{swIdx}
                </text>
              </g>
            );
          })}
        </g>

        {/* =================================================================== */}
        {/* 4 PUSH-BUTTONS: KEY3 .. KEY0 (Left to Right, Active-Low: 0=Pressed) */}
        {/* =================================================================== */}
        <g transform="translate(524, 356)">
          {KEY_INDICES_LTR.map((keyIdx, posIdx) => {
            const x = posIdx * 50;
            const shortcutKey = String(keyIdx + 1);
            return (
              <g
                key={keyIdx}
                transform={`translate(${x}, 0)`}
                onPointerDown={(e) => handleKeyPointerDown(keyIdx, e)}
                onPointerUp={(e) => handleKeyPointerRelease(keyIdx, e)}
                onPointerCancel={(e) => handleKeyPointerRelease(keyIdx, e)}
                onPointerLeave={(e) => handleKeyPointerRelease(keyIdx, e)}
                onLostPointerCapture={(e) => handleKeyPointerRelease(keyIdx, e)}
                className="cursor-pointer"
                role="button"
                aria-label={`KEY${keyIdx} (Shortcut ${shortcutKey})`}
              >
                {/* Tactile Switch Base */}
                <rect
                  x="2"
                  y="4"
                  width="40"
                  height="40"
                  rx="6"
                  fill="#cbd5e1"
                  stroke="#64748b"
                  strokeWidth="1.5"
                />
                <circle cx="9" cy="11" r="2" fill="#475569" />
                <circle cx="35" cy="11" r="2" fill="#475569" />
                <circle cx="9" cy="37" r="2" fill="#475569" />
                <circle cx="35" cy="37" r="2" fill="#475569" />
                {/* Ring + Plunger Cap */}
                <circle
                  ref={(el) => {
                    keyRingRefs.current[keyIdx] = el;
                  }}
                  cx="22"
                  cy="24"
                  r="17"
                  fill="#0f172a"
                  stroke="#475569"
                  strokeWidth="1.5"
                />
                <circle
                  ref={(el) => {
                    keyCapRefs.current[keyIdx] = el;
                  }}
                  cx="22"
                  cy="24"
                  r="15"
                  fill="#1e293b"
                />
                {/* Keyboard Shortcut Hint */}
                <text
                  x="22"
                  y="27.5"
                  textAnchor="middle"
                  fill="#cbd5e1"
                  fontSize="9.5"
                  fontFamily="monospace"
                  fontWeight="bold"
                  pointerEvents="none"
                >
                  [{shortcutKey}]
                </text>
                {/* Silkscreen Label */}
                <text
                  x="22"
                  y="59"
                  textAnchor="middle"
                  fill="#bae6fd"
                  fontSize="8.5"
                  fontFamily="monospace"
                >
                  Active-L
                </text>
                <text
                  x="22"
                  y="72"
                  textAnchor="middle"
                  fill="#f8fafc"
                  fontSize="9.5"
                  fontFamily="monospace"
                  fontWeight="bold"
                >
                  KEY{keyIdx}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
};
