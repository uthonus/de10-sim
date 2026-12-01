import React, { useEffect, useRef } from 'react';

import {
  formatBinary,
  formatCycles,
  formatFrequency,
  formatHex,
  HEX_INDICES_LTR,
  hexByteToGlyph,
} from '../lib/de10-hw.js';
import type { HardwareStore } from '../lib/hw-store.js';

export interface PinStateMonitorProps {
  readonly hwStore: HardwareStore;
}

/**
 * Real-time Binary & Hexadecimal Pin State Monitor.
 * Updates text nodes directly via `ref`s inside `hwStore`'s 60 FPS `requestAnimationFrame`
 * callback — never triggers React `useState` re-renders!
 */
export const PinStateMonitor: React.FC<PinStateMonitorProps> = ({ hwStore }) => {
  const cyclesRef = useRef<HTMLSpanElement | null>(null);
  const hzRef = useRef<HTMLSpanElement | null>(null);
  const swBinRef = useRef<HTMLSpanElement | null>(null);
  const swHexRef = useRef<HTMLSpanElement | null>(null);
  const keyBinRef = useRef<HTMLSpanElement | null>(null);
  const keyHexRef = useRef<HTMLSpanElement | null>(null);
  const ledrBinRef = useRef<HTMLSpanElement | null>(null);
  const ledrHexRef = useRef<HTMLSpanElement | null>(null);
  const hexReadoutRef = useRef<HTMLSpanElement | null>(null);
  const hexBinRefs = useRef<Array<HTMLSpanElement | null>>(new Array<HTMLSpanElement | null>(6).fill(null));
  const hexValRefs = useRef<Array<HTMLSpanElement | null>>(new Array<HTMLSpanElement | null>(6).fill(null));
  const hexGlyphRefs = useRef<Array<HTMLSpanElement | null>>(new Array<HTMLSpanElement | null>(6).fill(null));

  useEffect(() => {
    let prevCycles = -1n;
    let prevHz = -1;
    let prevSw = -1;
    let prevKey = -1;
    let prevLedr = -1;
    const prevHex = new Int16Array(6).fill(-1);

    return hwStore.subscribe((s) => {
      if (s.cycles !== prevCycles) {
        if (cyclesRef.current) cyclesRef.current.textContent = formatCycles(s.cycles);
        prevCycles = s.cycles;
      }
      if (s.simHz !== prevHz) {
        if (hzRef.current) hzRef.current.textContent = formatFrequency(s.simHz);
        prevHz = s.simHz;
      }
      if (s.sw !== prevSw) {
        if (swBinRef.current) swBinRef.current.textContent = `10'b${formatBinary(s.sw, 10)}`;
        if (swHexRef.current) swHexRef.current.textContent = formatHex(s.sw, 3);
        prevSw = s.sw;
      }
      if (s.key !== prevKey) {
        if (keyBinRef.current) keyBinRef.current.textContent = `4'b${formatBinary(s.key, 4)}`;
        if (keyHexRef.current) keyHexRef.current.textContent = formatHex(s.key, 1);
        prevKey = s.key;
      }
      if (s.ledr !== prevLedr) {
        if (ledrBinRef.current) ledrBinRef.current.textContent = `10'b${formatBinary(s.ledr, 10)}`;
        if (ledrHexRef.current) ledrHexRef.current.textContent = formatHex(s.ledr, 3);
        prevLedr = s.ledr;
      }

      let anyHexChanged = false;
      for (let i = 0; i < 6; i++) {
        const v = s.hex[i] ?? 0x7f;
        if (v === prevHex[i]) continue;
        anyHexChanged = true;
        prevHex[i] = v;
        const binEl = hexBinRefs.current[i];
        const hexEl = hexValRefs.current[i];
        const glyphEl = hexGlyphRefs.current[i];
        if (binEl) binEl.textContent = `7'b${formatBinary(v, 7)}`;
        if (hexEl) hexEl.textContent = formatHex(v, 2);
        if (glyphEl) glyphEl.textContent = hexByteToGlyph(v);
      }

      if (anyHexChanged && hexReadoutRef.current) {
        const chars = HEX_INDICES_LTR.map((idx) => hexByteToGlyph(s.hex[idx] ?? 0x7f)).join('');
        hexReadoutRef.current.textContent = chars.trim().length > 0 ? chars : '------';
      }
    });
  }, [hwStore]);

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/75 p-3.5 text-xs font-mono">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 mb-2.5 border-b border-slate-800">
        <span className="text-[11px] font-sans font-semibold uppercase tracking-wider text-slate-400">
          Pin State Monitor (Real-Time 60 FPS)
        </span>
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-1.5">
            <span className="text-slate-500">Cycles:</span>
            <span ref={cyclesRef} className="text-sky-400 font-semibold">
              0
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-slate-500">Actual Speed:</span>
            <span ref={hzRef} className="text-emerald-400 font-semibold">
              0 Hz
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-slate-500">7-Seg:</span>
            <span
              ref={hexReadoutRef}
              className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-rose-400 font-bold tracking-widest"
            >
              ------
            </span>
          </div>
        </div>
      </div>

      {/* Primary Buses: SW, KEY, LEDR */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-2.5">
        <div className="rounded-lg bg-slate-950/90 border border-slate-800/80 px-2.5 py-2">
          <div className="flex items-center justify-between text-[11px] mb-1">
            <span className="text-slate-300 font-semibold">SW[9:0]</span>
            <span className="text-[10px] text-emerald-400/90">Active-High</span>
          </div>
          <div className="flex items-center justify-between text-slate-200">
            <span ref={swBinRef} className="text-sky-300">
              10&apos;b0000000000
            </span>
            <span ref={swHexRef} className="text-slate-400">
              0x000
            </span>
          </div>
        </div>

        <div className="rounded-lg bg-slate-950/90 border border-slate-800/80 px-2.5 py-2">
          <div className="flex items-center justify-between text-[11px] mb-1">
            <span className="text-slate-300 font-semibold">KEY[3:0]</span>
            <span className="text-[10px] text-amber-400/90">Active-Low</span>
          </div>
          <div className="flex items-center justify-between text-slate-200">
            <span ref={keyBinRef} className="text-amber-300">
              4&apos;b1111
            </span>
            <span ref={keyHexRef} className="text-slate-400">
              0xF
            </span>
          </div>
        </div>

        <div className="rounded-lg bg-slate-950/90 border border-slate-800/80 px-2.5 py-2">
          <div className="flex items-center justify-between text-[11px] mb-1">
            <span className="text-slate-300 font-semibold">LEDR[9:0]</span>
            <span className="text-[10px] text-rose-400/90">Active-High</span>
          </div>
          <div className="flex items-center justify-between text-slate-200">
            <span ref={ledrBinRef} className="text-rose-300">
              10&apos;b0000000000
            </span>
            <span ref={ledrHexRef} className="text-slate-400">
              0x000
            </span>
          </div>
        </div>
      </div>

      {/* Six 7-Segment Buses: HEX5 .. HEX0 (Active-Low, bit[6:0] = g..a) */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-1.5">
        {HEX_INDICES_LTR.map((idx) => (
          <div
            key={idx}
            className="rounded-lg bg-slate-950/90 border border-slate-800/80 px-2 py-1.5 flex flex-col gap-0.5"
          >
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-slate-300">HEX{idx}</span>
              <span
                ref={(el) => {
                  hexGlyphRefs.current[idx] = el;
                }}
                className="text-xs font-bold text-rose-400"
              >
                &nbsp;
              </span>
            </div>
            <span
              ref={(el) => {
                hexBinRefs.current[idx] = el;
              }}
              className="text-[10px] text-slate-400"
            >
              7&apos;b1111111
            </span>
            <span
              ref={(el) => {
                hexValRefs.current[idx] = el;
              }}
              className="text-[10px] text-slate-500"
            >
              0x7F
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};
