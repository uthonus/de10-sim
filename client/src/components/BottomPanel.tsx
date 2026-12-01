import { Activity, AlertCircle, AlertTriangle, CheckCircle2, Info, Terminal, Trash2 } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';

import type { HardwareStore } from '../lib/hw-store.js';
import type { ConsoleEntry, Diagnostic } from '../lib/types.js';
import { WaveformPanel } from './WaveformPanel.js';

export interface BottomPanelProps {
  readonly hwStore: HardwareStore;
  readonly topModuleName: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly consoleEntries: readonly ConsoleEntry[];
  readonly compileSummary: string | null;
  readonly onClickDiagnostic: (diag: Diagnostic) => void;
  readonly onClearConsole: () => void;
}

export const BottomPanel: React.FC<BottomPanelProps> = ({
  hwStore,
  topModuleName,
  diagnostics,
  consoleEntries,
  compileSummary,
  onClickDiagnostic,
  onClearConsole,
}) => {
  const [activeTab, setActiveTab] = useState<'diagnostics' | 'console' | 'waveform'>('diagnostics');
  const consoleEndRef = useRef<HTMLDivElement | null>(null);

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warnCount = diagnostics.filter((d) => d.severity === 'warning').length;

  useEffect(() => {
    if (errorCount > 0) setActiveTab('diagnostics');
  }, [errorCount]);

  useEffect(() => {
    if (activeTab === 'console') {
      consoleEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [consoleEntries, activeTab]);

  return (
    <div className="flex flex-col h-56 shrink-0 border-t border-slate-800 bg-slate-950">
      {/* Header Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 bg-slate-900/90 border-b border-slate-800 text-xs">
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('diagnostics')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition-colors ${
              activeTab === 'diagnostics'
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
            }`}
          >
            <span>Diagnostics</span>
            {errorCount > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-rose-500/20 text-rose-400 text-[11px] font-mono">
                {errorCount} lỗi
              </span>
            )}
            {warnCount > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-amber-500/20 text-amber-300 text-[11px] font-mono">
                {warnCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('console')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition-colors ${
              activeTab === 'console'
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
            }`}
          >
            <Terminal className="w-3.5 h-3.5 text-sky-400" />
            <span>Console</span>
            {consoleEntries.length > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-sky-500/20 text-sky-300 text-[11px] font-mono">
                {consoleEntries.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('waveform')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition-colors ${
              activeTab === 'waveform'
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
            }`}
          >
            <Activity className="w-3.5 h-3.5 text-emerald-400" />
            <span>Waveform</span>
          </button>
        </div>

        <div className="flex items-center gap-2 min-w-0">
          {compileSummary && (
            <span
              title={compileSummary}
              className="text-[11px] text-slate-300 font-mono bg-slate-950/80 border border-slate-800 px-2 py-0.5 rounded max-w-full overflow-x-auto whitespace-nowrap"
            >
              {compileSummary}
            </span>
          )}
          {activeTab === 'console' && consoleEntries.length > 0 && (
            <button
              type="button"
              onClick={onClearConsole}
              className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-slate-400 hover:text-rose-300 hover:bg-slate-800 shrink-0"
            >
              <Trash2 className="w-3 h-3" />
              <span>Xóa</span>
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      {activeTab === 'waveform' ? (
        <WaveformPanel hwStore={hwStore} topModuleName={topModuleName} />
      ) : (
        <div className="flex-1 overflow-y-auto p-2 font-mono text-xs">
          {activeTab === 'diagnostics' ? (
            diagnostics.length === 0 ? (
              <div className="h-full flex items-center justify-center gap-2 text-slate-500">
                <CheckCircle2 className="w-4 h-4 text-emerald-500/80" />
                <span>Không có lỗi hoặc cảnh báo từ Verilator.</span>
              </div>
            ) : (
              <ul className="space-y-1">
                {diagnostics.map((d, idx) => {
                  const isErr = d.severity === 'error';
                  const isWarn = d.severity === 'warning';
                  const locLabel = d.file
                    ? `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ''}` : ''}`
                    : 'global';
                  return (
                    <li key={idx}>
                      <button
                        type="button"
                        onClick={() => onClickDiagnostic(d)}
                        className="w-full text-left px-2.5 py-1.5 rounded-md hover:bg-slate-900 border border-transparent hover:border-slate-800 transition-colors flex items-start gap-2"
                      >
                        {isErr ? (
                          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                        ) : isWarn ? (
                          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                        ) : (
                          <Info className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`font-semibold ${
                                isErr ? 'text-rose-300' : isWarn ? 'text-amber-300' : 'text-sky-300'
                              }`}
                            >
                              {locLabel}
                            </span>
                            {d.code && (
                              <span className="px-1.5 py-0.2 rounded bg-slate-800 text-[10px] text-slate-300">
                                {d.code}
                              </span>
                            )}
                            <span className="text-slate-200 break-words">{d.message}</span>
                          </div>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )
          ) : consoleEntries.length === 0 ? (
            <div className="h-full flex items-center justify-center text-slate-500">
              Chưa có dữ liệu xuất từ $display / $write.
            </div>
          ) : (
            <div className="space-y-0.5">
              {consoleEntries.map((entry) => (
                <div key={entry.id} className="flex items-baseline gap-2 px-2 py-0.5 hover:bg-slate-900/60 rounded">
                  <span className="text-[10px] text-slate-500 shrink-0">
                    {new Date(entry.timestamp).toLocaleTimeString('vi-VN', { hour12: false })}
                  </span>
                  <span className="text-emerald-300 whitespace-pre-wrap break-all">{entry.line}</span>
                </div>
              ))}
              <div ref={consoleEndRef} />
            </div>
          )}
        </div>
      )}
    </div>
  );
};
