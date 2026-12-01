import { Download, Pause, Play, Trash2 } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';

import { formatHex, hexByteToGlyph } from '../lib/de10-hw.js';
import type { HardwareStore, WaveSample } from '../lib/hw-store.js';

export interface WaveformPanelProps {
  readonly hwStore: HardwareStore;
  readonly topModuleName: string;
}

const ROW_LABELS: ReadonlyArray<{ readonly name: string; readonly color: string }> = [
  { name: 'CLOCK_50', color: '#34d399' },
  { name: 'KEY[3:0]', color: '#fbbf24' },
  { name: 'SW[9:0]', color: '#38bdf8' },
  { name: 'LEDR[9:0]', color: '#fb7185' },
  { name: 'HEX5..0', color: '#c084fc' },
];

function formatHexBusLabel(s: WaveSample): string {
  const digits = [s.hex5, s.hex4, s.hex3, s.hex2, s.hex1, s.hex0].map((b) => hexByteToGlyph(b)).join('');
  if (digits.trim().length > 0 && !digits.includes('·')) {
    return digits.replace(/ /g, '_');
  }
  return formatHex(s.hex0, 2);
}

/**
 * 60 FPS HTML5 Canvas 2D Real-Time Waveform Viewer.
 * Only enables ring-buffer recording in `hwStore` while this component is mounted!
 * Never calls React `useState` per clock/frame.
 */
export const WaveformPanel: React.FC<WaveformPanelProps> = ({ hwStore, topModuleName }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sampleCountSpanRef = useRef<HTMLSpanElement | null>(null);
  const [frozen, setFrozen] = useState<boolean>(() => hwStore.isWaveformFrozen);

  useEffect(() => {
    hwStore.setWaveformEnabled(true);

    const sampleA: WaveSample = {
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

    const draw = (): void => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(240, Math.floor(rect.width));
      const h = Math.max(120, Math.floor(rect.height));
      if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Background
      ctx.fillStyle = '#060a12';
      ctx.fillRect(0, 0, w, h);

      const labelColW = 78;
      const plotW = Math.max(40, w - labelColW - 8);
      const rowH = h / ROW_LABELS.length;
      const count = hwStore.sampleCount;

      if (sampleCountSpanRef.current) {
        sampleCountSpanRef.current.textContent = `${count} mẫu`;
      }

      // Draw row dividers + left labels
      ctx.font = '600 10.5px "JetBrains Mono", Consolas, monospace';
      ctx.textBaseline = 'middle';
      for (let r = 0; r < ROW_LABELS.length; r++) {
        const meta = ROW_LABELS[r]!;
        const yTop = r * rowH;
        ctx.strokeStyle = '#131d2e';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, yTop + rowH);
        ctx.lineTo(w, yTop + rowH);
        ctx.stroke();

        ctx.fillStyle = meta.color;
        ctx.fillText(meta.name, 8, yTop + rowH * 0.5);
      }

      // Separator after label column
      ctx.strokeStyle = '#1e293b';
      ctx.beginPath();
      ctx.moveTo(labelColW, 0);
      ctx.lineTo(labelColW, h);
      ctx.stroke();

      if (count === 0) {
        ctx.fillStyle = '#64748b';
        ctx.fillText('Đang chờ tín hiệu mô phỏng...', labelColW + 16, h / 2);
        return;
      }

      const stepX = Math.max(3, plotW / Math.max(32, count));

      // 1. Draw CLOCK_50 digital trace (row 0)
      {
        const yHigh = rowH * 0.24;
        const yLow = rowH * 0.76;
        ctx.strokeStyle = '#34d399';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        let prevY: number | null = null;
        for (let i = 0; i < count; i++) {
          hwStore.readWaveSample(i, sampleA);
          const x0 = labelColW + i * stepX;
          const x1 = Math.min(labelColW + plotW, x0 + stepX);
          const y = sampleA.clk ? yHigh : yLow;
          if (prevY === null) {
            ctx.moveTo(x0, y);
          } else {
            if (prevY !== y) ctx.lineTo(x0, y);
          }
          ctx.lineTo(x1, y);
          prevY = y;
        }
        ctx.stroke();
      }

      // Helper to render multi-bit bus transitions with value labels
      const drawBusRow = (
        rowIndex: number,
        color: string,
        extractKey: (s: WaveSample) => string,
      ): void => {
        const yTop = rowIndex * rowH + rowH * 0.2;
        const yBot = rowIndex * rowH + rowH * 0.8;
        const yMid = rowIndex * rowH + rowH * 0.5;

        ctx.strokeStyle = color;
        ctx.lineWidth = 1.3;
        ctx.font = '10px "JetBrains Mono", Consolas, monospace';

        let segStart = 0;
        hwStore.readWaveSample(0, sampleA);
        let segVal = extractKey(sampleA);

        const flushSegment = (endIdx: number, valText: string): void => {
          const xStart = labelColW + segStart * stepX;
          const xEnd = Math.min(labelColW + plotW, labelColW + endIdx * stepX);
          const width = xEnd - xStart;
          if (width <= 0.5) return;

          const bevel = Math.min(3, width * 0.25);
          ctx.fillStyle = `${color}16`;
          ctx.beginPath();
          ctx.moveTo(xStart, yMid);
          ctx.lineTo(xStart + bevel, yTop);
          ctx.lineTo(xEnd - bevel, yTop);
          ctx.lineTo(xEnd, yMid);
          ctx.lineTo(xEnd - bevel, yBot);
          ctx.lineTo(xStart + bevel, yBot);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();

          if (width >= 34) {
            ctx.fillStyle = '#e2e8f0';
            ctx.fillText(valText, xStart + 5, yMid, width - 8);
          }
        };

        for (let i = 1; i < count; i++) {
          hwStore.readWaveSample(i, sampleA);
          const curVal = extractKey(sampleA);
          if (curVal !== segVal) {
            flushSegment(i, segVal);
            segStart = i;
            segVal = curVal;
          }
        }
        flushSegment(count, segVal);
      };

      drawBusRow(1, '#fbbf24', (s) => formatHex(s.key, 1));
      drawBusRow(2, '#38bdf8', (s) => formatHex(s.sw, 3));
      drawBusRow(3, '#fb7185', (s) => formatHex(s.ledr, 3));
      drawBusRow(4, '#c084fc', formatHexBusLabel);
    };

    const unsub = hwStore.subscribe(() => {
      draw();
    });

    const onResize = (): void => draw();
    window.addEventListener('resize', onResize);

    return () => {
      window.removeEventListener('resize', onResize);
      unsub();
      hwStore.setWaveformEnabled(false);
    };
  }, [hwStore]);

  const handleToggleFreeze = (): void => {
    const next = !frozen;
    setFrozen(next);
    hwStore.setWaveformFrozen(next);
  };

  const handleDownloadVcd = (): void => {
    const vcdContent = hwStore.exportVcd(topModuleName || 'de10_standard');
    const blob = new Blob([vcdContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${topModuleName || 'de10_wave'}.vcd`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center justify-between px-2.5 py-1 bg-slate-950 border-b border-slate-800/80 text-[11px]">
        <div className="flex items-center gap-2 text-slate-400">
          <span ref={sampleCountSpanRef} className="font-mono text-sky-300">
            0 mẫu
          </span>
          <span>•</span>
          <span>Chỉ ghi mẫu khi mở tab này (0% CPU khi đóng)</span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleToggleFreeze}
            className={`flex items-center gap-1 px-2 py-0.5 rounded font-medium transition-colors ${
              frozen
                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
            }`}
          >
            {frozen ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
            <span>{frozen ? 'Tiếp tục thu' : 'Freeze'}</span>
          </button>

          <button
            type="button"
            onClick={() => hwStore.clearWaveform()}
            className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300"
          >
            <Trash2 className="w-3 h-3" />
            <span>Xóa sóng</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadVcd}
            title="Tải file .vcd chuẩn IEEE 1364 để mở trên GTKWave / Surfer"
            className="flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-600/25 hover:bg-emerald-600/40 border border-emerald-500/40 text-emerald-300 font-medium"
          >
            <Download className="w-3 h-3" />
            <span>Xuất .vcd</span>
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 relative">
        <canvas ref={canvasRef} className="w-full h-full block" />
      </div>
    </div>
  );
};
