import { RotateCcw, Sliders, Cpu, X, Plus } from 'lucide-react';
import React, { useState } from 'react';

import {
  BOARD_INPUT_META,
  BOARD_OUTPUT_META,
  computeAutoPinMap,
} from '../lib/pin-suggest.js';
import type {
  BoardInput,
  BoardOutput,
  InputBinding,
  ModuleInfo,
  OutputBinding,
  ParamOverride,
  PinMap,
} from '../lib/types.js';

export interface ConfigModalProps {
  readonly open: boolean;
  readonly topModuleInfo: ModuleInfo | null;
  readonly paramOverrides: readonly ParamOverride[];
  readonly customPinMap: PinMap | null;
  readonly onChangeParams: (next: readonly ParamOverride[]) => void;
  readonly onChangePinMap: (next: PinMap | null) => void;
  readonly onClose: () => void;
}

export const ConfigModal: React.FC<ConfigModalProps> = ({
  open,
  topModuleInfo,
  paramOverrides,
  customPinMap,
  onChangeParams,
  onChangePinMap,
  onClose,
}) => {
  const [tab, setTab] = useState<'params' | 'pins'>('params');
  const [extraParamName, setExtraParamName] = useState('');
  const [extraParamVal, setExtraParamVal] = useState('');

  if (!open) return null;

  const autoPinMap: PinMap = topModuleInfo
    ? computeAutoPinMap(topModuleInfo.ports)
    : { inputs: [], outputs: [], constants: [] };
  const effectivePinMap = customPinMap ?? autoPinMap;

  const getOverrideValue = (name: string): string => {
    return paramOverrides.find((p) => p.name === name)?.value ?? '';
  };

  const setParamValue = (name: string, rawVal: string): void => {
    const trimmed = rawVal.trim();
    const rest = paramOverrides.filter((p) => p.name !== name);
    if (trimmed.length === 0) {
      onChangeParams(rest);
    } else {
      onChangeParams([...rest, { name, value: trimmed }]);
    }
  };

  const handleAddCustomParam = (): void => {
    const n = extraParamName.trim();
    const v = extraParamVal.trim();
    if (!n || !v) return;
    setParamValue(n, v);
    setExtraParamName('');
    setExtraParamVal('');
  };

  const handleUpdateInputPin = (portName: string, nextSource: string, nextLsb = 0): void => {
    const baseInputs = effectivePinMap.inputs.filter((b) => b.port !== portName);
    const nextInputs: InputBinding[] =
      nextSource === ''
        ? baseInputs
        : [...baseInputs, { port: portName, source: nextSource as BoardInput, lsb: nextLsb }];
    onChangePinMap({
      inputs: nextInputs,
      outputs: [...effectivePinMap.outputs],
      constants: [...effectivePinMap.constants],
    });
  };

  const handleUpdateOutputPin = (portName: string, nextTarget: string, nextLsb = 0): void => {
    // Prevent duplicate full-bus collisions by removing any conflicting binding on the same HEXn
    const baseOutputs = effectivePinMap.outputs.filter(
      (b) => b.port !== portName && !(nextTarget.startsWith('HEX') && b.target === nextTarget),
    );
    const nextOutputs: OutputBinding[] =
      nextTarget === ''
        ? baseOutputs
        : [...baseOutputs, { port: portName, target: nextTarget as BoardOutput, lsb: nextLsb }];
    onChangePinMap({
      inputs: [...effectivePinMap.inputs],
      outputs: nextOutputs,
      constants: [...effectivePinMap.constants],
    });
  };

  // Extra manual parameters not already listed in AST
  const astParamNames = new Set((topModuleInfo?.params ?? []).map((p) => p.name));
  const extraOverrides = paramOverrides.filter((p) => !astParamNames.has(p.name));

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[85vh] rounded-xl border border-slate-700 bg-slate-900 shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800 bg-slate-950/70">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-bold text-white">
              Cấu hình Top Module:{' '}
              <span className="font-mono text-sky-400">{topModuleInfo?.name ?? '(Chưa phân tích)'}</span>
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md text-slate-400 hover:text-white hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Sub-Tabs */}
        <div className="flex items-center justify-between px-4 py-2 bg-slate-900 border-b border-slate-800 text-xs">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setTab('params')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-semibold transition-colors ${
                tab === 'params'
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
              }`}
            >
              <Sliders className="w-3.5 h-3.5" />
              <span>Override Parameter ({paramOverrides.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('pins')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-semibold transition-colors ${
                tab === 'pins'
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
              }`}
            >
              <Cpu className="w-3.5 h-3.5" />
              <span>Pin Planner {customPinMap ? '(Custom)' : '(Auto-Map)'}</span>
            </button>
          </div>

          {tab === 'params' ? (
            <button
              type="button"
              disabled={paramOverrides.length === 0}
              onClick={() => onChangeParams([])}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset mặc định</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={customPinMap === null}
              onClick={() => onChangePinMap(null)}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Khôi phục Auto-Map</span>
            </button>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 text-xs">
          {tab === 'params' ? (
            <div className="space-y-4">
              <p className="text-slate-400 leading-relaxed">
                Ghi đè trực tiếp giá trị <code className="text-sky-300">parameter</code> khi biên dịch mô phỏng (ví dụ hạ{' '}
                <code className="text-amber-300">DIVIDER = 25_000_000</code> xuống <code className="text-emerald-300">5</code> hoặc{' '}
                <code className="text-emerald-300">10</code> để quan sát ngay trên LED mà không cần sửa code bài nộp).
              </p>

              {topModuleInfo && topModuleInfo.params.length > 0 ? (
                <div className="rounded-lg border border-slate-800 overflow-hidden">
                  <table className="w-full text-left font-mono">
                    <thead className="bg-slate-950 text-slate-400 text-[11px]">
                      <tr>
                        <th className="px-3 py-2">Tên Parameter</th>
                        <th className="px-3 py-2">Giá trị gốc trong code</th>
                        <th className="px-3 py-2">Giá trị ghi đè khi mô phỏng</th>
                        <th className="px-3 py-2">Gợi ý nhanh</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 bg-slate-900/50">
                      {topModuleInfo.params.map((param) => {
                        const curVal = getOverrideValue(param.name);
                        const defaultNum = Number(param.defaultDecimal ?? '0');
                        const isLargeDivider = defaultNum >= 1000;
                        return (
                          <tr key={param.name}>
                            <td className="px-3 py-2 font-semibold text-sky-300">{param.name}</td>
                            <td className="px-3 py-2 text-slate-400">
                              {param.defaultDecimal ?? param.defaultValue ?? '—'}
                            </td>
                            <td className="px-3 py-2">
                              <input
                                type="text"
                                placeholder="Giữ mặc định"
                                value={curVal}
                                onChange={(e) => setParamValue(param.name, e.target.value)}
                                className="w-36 px-2.5 py-1 rounded bg-slate-950 border border-slate-700 focus:border-sky-500 text-emerald-300 outline-none"
                              />
                            </td>
                            <td className="px-3 py-2">
                              {isLargeDivider && (
                                <div className="flex items-center gap-1">
                                  {['4', '10', '100'].map((preset) => (
                                    <button
                                      key={preset}
                                      type="button"
                                      onClick={() => setParamValue(param.name, preset)}
                                      className="px-2 py-0.5 rounded bg-slate-800 hover:bg-sky-600/40 text-slate-300 hover:text-white text-[11px]"
                                    >
                                      ={preset}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-4 text-slate-400 text-center">
                  Top module hiện tại không khai báo <code>parameter</code> nào (hoặc đang chờ phân tích AST).
                </div>
              )}

              {extraOverrides.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-400">Tham số tùy chỉnh thêm:</div>
                  {extraOverrides.map((ov) => (
                    <div key={ov.name} className="flex items-center gap-2 font-mono">
                      <span className="text-sky-300">{ov.name}</span>
                      <span>=</span>
                      <input
                        type="text"
                        value={ov.value}
                        onChange={(e) => setParamValue(ov.name, e.target.value)}
                        className="w-32 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-emerald-300"
                      />
                      <button
                        type="button"
                        onClick={() => setParamValue(ov.name, '')}
                        className="text-rose-400 hover:text-rose-300 px-1"
                      >
                        Xóa
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Manual Parameter Entry */}
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800">
                <input
                  type="text"
                  placeholder="Tên parameter (VD: N)"
                  value={extraParamName}
                  onChange={(e) => setExtraParamName(e.target.value)}
                  className="px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-200 font-mono outline-none focus:border-sky-500"
                />
                <input
                  type="text"
                  placeholder="Giá trị (VD: 8)"
                  value={extraParamVal}
                  onChange={(e) => setExtraParamVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAddCustomParam();
                  }}
                  className="w-32 px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-slate-200 font-mono outline-none focus:border-sky-500"
                />
                <button
                  type="button"
                  onClick={handleAddCustomParam}
                  className="flex items-center gap-1 px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Thêm Override</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-slate-400 leading-relaxed">
                Ánh xạ các cổng của Top Module vào chân vật lý của kit <strong>DE10-Standard</strong>. Bạn có thể đặt tên cổng tùy ý (VD: <code>a</code>, <code>x_in</code>, <code>seg_out</code>) rồi chọn chân bo mạch tương ứng bên dưới:
              </p>

              {topModuleInfo && topModuleInfo.ports.length > 0 ? (
                <div className="rounded-lg border border-slate-800 overflow-hidden">
                  <table className="w-full text-left font-mono">
                    <thead className="bg-slate-950 text-slate-400 text-[11px]">
                      <tr>
                        <th className="px-3 py-2">Cổng Module</th>
                        <th className="px-3 py-2">Chiều / Độ rộng</th>
                        <th className="px-3 py-2">Chân DE10-Standard</th>
                        <th className="px-3 py-2">Bit bắt đầu (LSB)</th>
                        <th className="px-3 py-2">Cực tính</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 bg-slate-900/50">
                      {topModuleInfo.ports.map((port) => {
                        const width = port.width ?? 1;
                        if (port.direction === 'input') {
                          const bound = effectivePinMap.inputs.find((b) => b.port === port.name);
                          const meta = BOARD_INPUT_META.find((m) => m.signal === bound?.source);
                          const maxLsb = meta ? Math.max(0, meta.width - 1) : 0;
                          return (
                            <tr key={port.name}>
                              <td className="px-3 py-2 font-semibold text-sky-300">{port.name}</td>
                              <td className="px-3 py-2 text-slate-400">
                                input {width > 1 ? `[${width - 1}:0]` : '(1-bit)'}
                              </td>
                              <td className="px-3 py-2">
                                <select
                                  value={bound?.source ?? ''}
                                  onChange={(e) => handleUpdateInputPin(port.name, e.target.value, 0)}
                                  className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200 outline-none focus:border-sky-500"
                                >
                                  <option value="">-- Không nối (Gán 0) --</option>
                                  {BOARD_INPUT_META.map((m) => (
                                    <option key={m.signal} value={m.signal}>
                                      {m.label}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="px-3 py-2">
                                {bound && maxLsb > 0 ? (
                                  <input
                                    type="number"
                                    min={0}
                                    max={maxLsb}
                                    value={bound.lsb}
                                    onChange={(e) =>
                                      handleUpdateInputPin(
                                        port.name,
                                        bound.source,
                                        Math.max(0, Math.min(maxLsb, Number(e.target.value) || 0)),
                                      )
                                    }
                                    className="w-16 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-200"
                                  />
                                ) : (
                                  <span className="text-slate-600">0</span>
                                )}
                              </td>
                              <td className="px-3 py-2">
                                {meta ? (
                                  <span
                                    className={`px-2 py-0.5 rounded text-[10px] font-sans font-semibold ${
                                      meta.polarity === 'Active-Low'
                                        ? 'bg-amber-500/15 text-amber-300'
                                        : meta.polarity === 'Clock'
                                          ? 'bg-sky-500/15 text-sky-300'
                                          : 'bg-emerald-500/15 text-emerald-300'
                                    }`}
                                  >
                                    {meta.polarity}
                                  </span>
                                ) : (
                                  <span className="text-slate-600">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        }

                        const boundOut = effectivePinMap.outputs.find((b) => b.port === port.name);
                        const metaOut = BOARD_OUTPUT_META.find((m) => m.signal === boundOut?.target);
                        const maxOutLsb = metaOut ? Math.max(0, metaOut.width - 1) : 0;
                        return (
                          <tr key={port.name}>
                            <td className="px-3 py-2 font-semibold text-rose-300">{port.name}</td>
                            <td className="px-3 py-2 text-slate-400">
                              {port.direction} {width > 1 ? `[${width - 1}:0]` : '(1-bit)'}
                            </td>
                            <td className="px-3 py-2">
                              <select
                                value={boundOut?.target ?? ''}
                                onChange={(e) => handleUpdateOutputPin(port.name, e.target.value, 0)}
                                className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200 outline-none focus:border-sky-500"
                              >
                                <option value="">-- Bỏ trống --</option>
                                {BOARD_OUTPUT_META.map((m) => (
                                  <option key={m.signal} value={m.signal}>
                                    {m.label}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="px-3 py-2">
                              {boundOut && maxOutLsb > 0 ? (
                                <input
                                  type="number"
                                  min={0}
                                  max={maxOutLsb}
                                  value={boundOut.lsb}
                                  onChange={(e) =>
                                    handleUpdateOutputPin(
                                      port.name,
                                      boundOut.target,
                                      Math.max(0, Math.min(maxOutLsb, Number(e.target.value) || 0)),
                                    )
                                  }
                                  className="w-16 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-200"
                                />
                              ) : (
                                <span className="text-slate-600">0</span>
                              )}
                            </td>
                            <td className="px-3 py-2">
                              {metaOut ? (
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-sans font-semibold ${
                                    metaOut.polarity === 'Active-Low'
                                      ? 'bg-amber-500/15 text-amber-300'
                                      : 'bg-emerald-500/15 text-emerald-300'
                                  }`}
                                >
                                  {metaOut.polarity}
                                </span>
                              ) : (
                                <span className="text-slate-600">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-4 text-slate-400 text-center">
                  Chưa có thông tin cổng cho Top Module này (kiểm tra lỗi cú pháp trong code nếu có).
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-4 py-2.5 bg-slate-950/80 border-t border-slate-800 text-xs">
          <span className="text-slate-400">
            Thay đổi sẽ tự động áp dụng khi bấm <strong>Biên dịch</strong> hoặc <strong>Nạp &amp; Chạy</strong> (<code>F9</code> / <code>Ctrl+Enter</code>).
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 font-semibold text-white"
          >
            Xong
          </button>
        </div>
      </div>
    </div>
  );
};
