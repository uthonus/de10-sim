import {
  BookOpen,
  Cpu,
  Hammer,
  Layers,
  Pause,
  Play,
  RotateCcw,
  Shuffle,
  Sliders,
  StepForward,
  Trash,
  Wifi,
  WifiOff,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { BottomPanel } from './components/BottomPanel.js';
import { ConfigModal } from './components/ConfigModal.js';
import { De10Board } from './components/De10Board.js';
import { PinStateMonitor } from './components/PinStateMonitor.js';
import { VerilogEditor, type VerilogEditorHandle } from './components/VerilogEditor.js';
import { CLOCK_PRESETS } from './lib/de10-hw.js';
import { HardwareStore } from './lib/hw-store.js';
import { resolveSmartTopModule } from './lib/pin-suggest.js';
import { clearSavedWorkspace, loadSavedWorkspace, saveWorkspace } from './lib/storage.js';
import type {
  ApiCompileResponse,
  ConsoleEntry,
  Diagnostic,
  ExampleProject,
  ModuleInfo,
  ParamOverride,
  PinMap,
  SimLifecycleState,
  SourceFile,
  WsConnectionState,
} from './lib/types.js';
import { SimWsClient } from './lib/ws-client.js';

const FALLBACK_STARTER: readonly SourceFile[] = [
  {
    name: 'top.sv',
    content: `// Terasic DE10-Standard Starter Design (SystemVerilog IEEE 1800-2012)
// - SW[9:0]   : Active-High | KEY[3:0] : Active-Low (0 = đang nhấn)
// - LEDR[9:0] : Active-High | HEX0..5  : Active-Low (0 = thanh sáng)
module top (
  input  logic [9:0] SW,
  input  logic [3:0] KEY,
  output logic [9:0] LEDR,
  output logic [6:0] HEX0
);
  assign LEDR = (~KEY[0]) ? 10'h3FF : SW;

  always_comb begin
    unique case (SW[3:0])
      4'h0: HEX0 = 7'b100_0000;
      4'h1: HEX0 = 7'b111_1001;
      4'h2: HEX0 = 7'b010_0100;
      4'h3: HEX0 = 7'b011_0000;
      4'h4: HEX0 = 7'b001_1001;
      4'h5: HEX0 = 7'b001_0010;
      4'h6: HEX0 = 7'b000_0010;
      4'h7: HEX0 = 7'b111_1000;
      4'h8: HEX0 = 7'b000_0000;
      4'h9: HEX0 = 7'b001_0000;
      4'hA: HEX0 = 7'b000_1000;
      4'hB: HEX0 = 7'b000_0011;
      4'hC: HEX0 = 7'b100_0110;
      4'hD: HEX0 = 7'b010_0001;
      4'hE: HEX0 = 7'b000_0110;
      4'hF: HEX0 = 7'b000_1110;
    endcase
  end
endmodule
`,
  },
];

function isInputOrEditorFocused(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLButtonElement
  ) {
    return true;
  }
  if (el instanceof HTMLElement) {
    if (el.isContentEditable) return true;
    if (el.closest('.monaco-editor')) return true;
  }
  return false;
}

export const App: React.FC = () => {
  // Mutable 60 FPS hardware store (NEVER triggers React re-renders on binary frames)
  const hwStoreRef = useRef<HardwareStore | null>(null);
  if (hwStoreRef.current === null) {
    hwStoreRef.current = new HardwareStore();
  }
  const hwStore = hwStoreRef.current;

  const wsClientRef = useRef<SimWsClient | null>(null);
  const editorRef = useRef<VerilogEditorHandle | null>(null);

  const initialSaved = useMemo(() => loadSavedWorkspace(), []);
  const hadSavedRef = useRef<boolean>(initialSaved !== null);

  // Discrete UI states
  const [files, setFiles] = useState<readonly SourceFile[]>(initialSaved?.files ?? FALLBACK_STARTER);
  const [activeFile, setActiveFile] = useState<string>(initialSaved?.activeFile ?? 'top.sv');
  const [examples, setExamples] = useState<readonly ExampleProject[]>([]);
  const [selectedExampleId, setSelectedExampleId] = useState<string>('');

  const [discoveredModules, setDiscoveredModules] = useState<readonly ModuleInfo[]>([]);
  const [manualTopModule, setManualTopModule] = useState<string | null>(initialSaved?.manualTopModule ?? null);
  const [paramOverrides, setParamOverrides] = useState<readonly ParamOverride[]>(initialSaved?.paramOverrides ?? []);
  const [customPinMap, setCustomPinMap] = useState<PinMap | null>(initialSaved?.customPinMap ?? null);
  const [configModalOpen, setConfigModalOpen] = useState<boolean>(false);

  const [wsState, setWsState] = useState<WsConnectionState>('connecting');
  const [simState, setSimState] = useState<SimLifecycleState>('idle');
  const [hasClock, setHasClock] = useState<boolean>(true);
  const [isCompiling, setIsCompiling] = useState<boolean>(false);
  const [dirtySinceCompile, setDirtySinceCompile] = useState<boolean>(true);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [compiledTopName, setCompiledTopName] = useState<string>('de10_standard');

  const [clockHz, setClockHz] = useState<number>(initialSaved?.clockHz ?? 1_000);
  const [randomizeInit, setRandomizeInit] = useState<boolean>(initialSaved?.randomizeInit ?? false);
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [consoleEntries, setConsoleEntries] = useState<readonly ConsoleEntry[]>([]);
  const [compileSummary, setCompileSummary] = useState<string | null>(null);

  // User-friendly overload / rate-limit / idle-timeout notice banner
  const [serviceNotice, setServiceNotice] = useState<{
    readonly kind: 'rate_limit' | 'busy' | 'idle';
    readonly message: string;
  } | null>(null);
  const [cooldownSec, setCooldownSec] = useState<number>(0);
  const discoverBackoffUntilRef = useRef<number>(0);

  // Tick down 429 rate-limit countdown once per second
  useEffect(() => {
    if (cooldownSec <= 0) {
      if (serviceNotice?.kind === 'rate_limit') setServiceNotice(null);
      return;
    }
    const t = setTimeout(() => {
      setCooldownSec((c) => Math.max(0, c - 1));
    }, 1000);
    return () => clearTimeout(t);
  }, [cooldownSec, serviceNotice]);

  // Smart Top Module resolution (prioritizes active tab unless user explicitly locked a module)
  const effectiveTopModule = useMemo(
    () => resolveSmartTopModule(discoveredModules, activeFile, manualTopModule),
    [discoveredModules, activeFile, manualTopModule],
  );

  const effectiveTopInfo = useMemo(
    () => discoveredModules.find((m) => m.name === effectiveTopModule) ?? null,
    [discoveredModules, effectiveTopModule],
  );

  // Mark dirty when switching tabs changes the auto-selected Top Module
  const prevEffectiveTopRef = useRef<string | null>(effectiveTopModule);
  useEffect(() => {
    if (prevEffectiveTopRef.current !== effectiveTopModule) {
      prevEffectiveTopRef.current = effectiveTopModule;
      setDirtySinceCompile(true);
    }
  }, [effectiveTopModule]);

  // Debounced auto-save to localStorage
  useEffect(() => {
    const timer = setTimeout(() => {
      saveWorkspace({
        files,
        activeFile,
        manualTopModule,
        paramOverrides,
        customPinMap,
        clockHz,
        randomizeInit,
      });
    }, 400);
    return () => clearTimeout(timer);
  }, [files, activeFile, manualTopModule, paramOverrides, customPinMap, clockHz, randomizeInit]);

  // Debounced AST discovery (`/api/discover`) to populate Top Module list, ports & parameters
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      if (Date.now() < discoverBackoffUntilRef.current) return;
      void (async () => {
        try {
          const res = await fetch('/api/discover', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files }),
          });
          if (res.status === 429) {
            const rlData = (await res.json()) as { retryAfterSec?: number };
            const waitSec = rlData.retryAfterSec ?? 10;
            discoverBackoffUntilRef.current = Date.now() + waitSec * 1000;
            if (!cancelled) {
              setCooldownSec(waitSec);
              setServiceNotice({
                kind: 'rate_limit',
                message: `Bạn thao tác phân tích quá nhanh, vui lòng thử lại sau ${waitSec} giây.`,
              });
            }
            return;
          }
          const data = (await res.json()) as {
            ok?: boolean;
            modules?: readonly ModuleInfo[];
          };
          if (!cancelled && Array.isArray(data.modules)) {
            setDiscoveredModules(data.modules);
          }
        } catch {
          /* ignore transient offline discovery */
        }
      })();
    }, 450);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [files]);

  // Establish persistent WebSocket connection with exponential backoff
  useEffect(() => {
    const client = new SimWsClient(hwStore, {
      onConnectionChange: (st) => setWsState(st),
      onLifecycleChange: (st, detail) => {
        setSimState(st);
        if (detail?.hasClock !== undefined) setHasClock(detail.hasClock);
        if (st === 'idle' || st === 'stopped') {
          setActiveSessionId(null);
        }
        if (detail?.reason === 'idle_timeout' || detail?.reason === 'evicted_per_ip_limit') {
          setServiceNotice({
            kind: 'idle',
            message:
              detail.message ??
              'Phiên mô phỏng đã tạm ngắt do hết thời gian chờ không thao tác. Bấm "Kết nối lại" để tiếp tục.',
          });
        } else if (detail?.reason === 'capacity_full') {
          setServiceNotice({
            kind: 'busy',
            message: detail.message ?? 'Máy chủ hiện đang đầy slot mô phỏng, vui lòng thử lại sau ít phút.',
          });
        }
      },
      onConsoleUpdate: (entries) => setConsoleEntries(entries),
    });
    wsClientRef.current = client;
    client.connect();
    return () => {
      client.dispose();
      wsClientRef.current = null;
    };
  }, [hwStore]);

  // Fetch built-in DE10-Standard examples from backend
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/examples');
        if (!res.ok) return;
        const data = (await res.json()) as { ok?: boolean; examples?: readonly ExampleProject[] };
        if (cancelled || !data.ok || !Array.isArray(data.examples) || data.examples.length === 0) return;
        setExamples(data.examples);

        // Only overwrite workspace with Example 1 if user did NOT have auto-saved code in localStorage
        if (!hadSavedRef.current) {
          const first = data.examples[0];
          if (first) {
            setSelectedExampleId(first.id);
            setFiles(first.files);
            setActiveFile(first.files[0]?.name ?? 'top.sv');
            setManualTopModule(null);
            setParamOverrides(first.defaultParams);
            setCustomPinMap(null);
            setClockHz(first.recommendedFreqHz);
            setDirtySinceCompile(true);
          }
        }
      } catch {
        /* backend offline */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const applyExample = useCallback(
    (ex: ExampleProject): void => {
      wsClientRef.current?.stopSession();
      wsClientRef.current?.clearConsole();
      hwStore.resetOutputs();
      setSelectedExampleId(ex.id);
      setFiles(ex.files);
      setActiveFile(ex.files[0]?.name ?? 'top.sv');
      setManualTopModule(null);
      setParamOverrides(ex.defaultParams);
      setCustomPinMap(null);
      setClockHz(ex.recommendedFreqHz);
      setDiagnostics([]);
      setCompileSummary(`Bài mẫu: ${ex.title}`);
      setActiveSessionId(null);
      setDirtySinceCompile(true);
    },
    [hwStore],
  );

  const handleLoadExample = (exampleId: string): void => {
    const ex = examples.find((item) => item.id === exampleId);
    if (ex) applyExample(ex);
  };

  const handleResetWorkspace = (): void => {
    clearSavedWorkspace();
    const first = examples[0];
    if (first) {
      applyExample(first);
    } else {
      wsClientRef.current?.stopSession();
      wsClientRef.current?.clearConsole();
      hwStore.resetOutputs();
      setFiles(FALLBACK_STARTER);
      setActiveFile('top.sv');
      setManualTopModule(null);
      setParamOverrides([]);
      setCustomPinMap(null);
      setDiagnostics([]);
      setCompileSummary('Đã khôi phục Workspace mặc định');
      setActiveSessionId(null);
      setDirtySinceCompile(true);
    }
  };

  const runCompile = useCallback(
    async (autoRunAfterCompile: boolean): Promise<boolean> => {
      if (isCompiling || cooldownSec > 0) return false;
      setIsCompiling(true);
      setServiceNotice(null);
      setCompileSummary('Đang biên dịch (Verilator -O2)...');
      wsClientRef.current?.clearConsole();

      const validParams = effectiveTopInfo
        ? paramOverrides.filter((p) => effectiveTopInfo.params.some((mp) => mp.name === p.name))
        : paramOverrides;

      try {
        // Re-open WebSocket automatically if previously closed by idle timeout
        await wsClientRef.current?.ensureConnected();

        const res = await fetch('/api/compile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            files,
            ...(effectiveTopModule ? { topModule: effectiveTopModule } : {}),
            parameters: validParams,
            ...(customPinMap ? { pinOverrides: customPinMap } : {}),
            randomizeInit,
          }),
        });

        const body = (await res.json()) as ApiCompileResponse;
        if (!body.ok) {
          if (res.status === 429) {
            const waitSec = body.retryAfterSec ?? 10;
            setCooldownSec(waitSec);
            setServiceNotice({
              kind: 'rate_limit',
              message: `Bạn biên dịch quá nhanh, vui lòng thử lại sau ${waitSec} giây.`,
            });
            setCompileSummary(`Chờ ${waitSec}s (Rate limit)`);
            return false;
          }

          if (res.status === 503) {
            setServiceNotice({
              kind: 'busy',
              message:
                body.error ??
                'Máy chủ hiện đang bận biên dịch hoặc đã đầy slot mô phỏng. Vui lòng chờ vài giây rồi thử lại.',
            });
            setCompileSummary('Máy chủ đang bận (503)');
            return false;
          }

          const errs = body.diagnostics ?? [
            {
              severity: 'error' as const,
              code: 'COMPILE',
              file: null,
              line: null,
              column: null,
              endColumn: null,
              message: body.error ?? 'Biên dịch thất bại.',
              detail: '',
            },
          ];
          setDiagnostics(errs);
          if (body.modules) setDiscoveredModules(body.modules);
          setCompileSummary(`Lỗi biên dịch (${errs.filter((d) => d.severity === 'error').length} lỗi)`);
          return false;
        }

        setDiagnostics(body.diagnostics);
        setDiscoveredModules(body.modules);
        setActiveSessionId(body.sessionId);
        setCompiledTopName(body.topModule);
        setDirtySinceCompile(false);
        setCompileSummary(
          `Top: ${body.topModule} • ${body.timings.totalMs} ms${
            validParams.length > 0 ? ` • [${validParams.map((p) => `${p.name}=${p.value}`).join(', ')}]` : ''
          }`,
        );

        hwStore.resetOutputs();
        wsClientRef.current?.loadSession({
          sessionId: body.sessionId,
          freqHz: clockHz,
          sw: hwStore.sw,
          key: hwStore.key,
          autoRun: autoRunAfterCompile,
        });
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setDiagnostics([
          {
            severity: 'error',
            code: 'NETWORK',
            file: null,
            line: null,
            column: null,
            endColumn: null,
            message: `Không kết nối được server biên dịch: ${msg}`,
            detail: '',
          },
        ]);
        setCompileSummary('Mất kết nối Backend');
        return false;
      } finally {
        setIsCompiling(false);
      }
    },
    [clockHz, cooldownSec, customPinMap, effectiveTopInfo, effectiveTopModule, files, hwStore, isCompiling, paramOverrides, randomizeInit],
  );

  const autoPausedRef = useRef<boolean>(false);

  const handleToggleRunPause = useCallback(async (): Promise<void> => {
    autoPausedRef.current = false;
    if (simState === 'running') {
      wsClientRef.current?.sendPause();
      return;
    }
    if (!activeSessionId || dirtySinceCompile) {
      await runCompile(true);
      return;
    }
    wsClientRef.current?.sendRun();
  }, [activeSessionId, dirtySinceCompile, runCompile, simState]);

  // Eco mode: auto-pause the simulator while the tab is hidden/minimized (saves CPU & battery),
  // then resume automatically when the user comes back — only if WE paused it.
  const simStateRef = useRef(simState);
  simStateRef.current = simState;
  useEffect(() => {
    const onVisibilityChange = (): void => {
      const client = wsClientRef.current;
      if (!client) return;
      if (document.hidden) {
        if (simStateRef.current === 'running') {
          autoPausedRef.current = true;
          client.sendPause();
        }
        return;
      }
      if (autoPausedRef.current) {
        autoPausedRef.current = false;
        if (simStateRef.current === 'paused' || simStateRef.current === 'running') {
          client.sendRun();
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  const handleStepClock = async (): Promise<void> => {
    if (!activeSessionId || dirtySinceCompile) {
      const ok = await runCompile(false);
      if (ok) {
        setTimeout(() => wsClientRef.current?.sendStep(1), 60);
      }
      return;
    }
    if (simState === 'running') {
      wsClientRef.current?.sendPause();
    }
    wsClientRef.current?.sendStep(1);
  };

  const handleHardReset = (): void => {
    if (!activeSessionId) {
      hwStore.resetOutputs();
      return;
    }
    wsClientRef.current?.sendReset();
  };

  const handleChangeClockHz = (nextHz: number): void => {
    setClockHz(nextHz);
    if (activeSessionId) {
      wsClientRef.current?.sendFrequency(nextHz);
    }
  };

  // Global Shortcuts: F9 / Ctrl+Enter = Compile & Load; Space = Run/Pause (outside editor/inputs)
  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent): void => {
      if (configModalOpen) return;
      if (e.key === 'F9' || ((e.ctrlKey || e.metaKey) && e.key === 'Enter')) {
        e.preventDefault();
        void runCompile(false);
        return;
      }
      if (e.code === 'Space' && !e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (isInputOrEditorFocused()) return;
        e.preventDefault();
        void handleToggleRunPause();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [configModalOpen, handleToggleRunPause, runCompile]);

  const handleBoardInputChange = useCallback((sw: number, keyActiveLow: number): void => {
    wsClientRef.current?.sendInputs(sw, keyActiveLow);
  }, []);

  // Multi-tab file handlers
  const handleChangeFileContent = useCallback((name: string, content: string): void => {
    setFiles((prev) => prev.map((f) => (f.name === name ? { ...f, content } : f)));
    setDirtySinceCompile(true);
  }, []);

  const handleAddFile = useCallback(
    (name: string, initialContent?: string): string | null => {
      if (files.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
        return `File "${name}" đã tồn tại.`;
      }
      const modName = name.replace(/\.(sv|v|svh|vh)$/i, '').replace(/[^A-Za-z0-9_]/g, '_');
      const template =
        initialContent ??
        `module ${modName} (\n  input  logic [9:0] SW,\n  output logic [9:0] LEDR\n);\n  assign LEDR = SW;\nendmodule\n`;
      setFiles((prev) => [...prev, { name, content: template }]);
      setActiveFile(name);
      setDirtySinceCompile(true);
      return null;
    },
    [files],
  );

  const handleRenameFile = useCallback(
    (oldName: string, newName: string): string | null => {
      if (
        oldName.toLowerCase() !== newName.toLowerCase() &&
        files.some((f) => f.name.toLowerCase() === newName.toLowerCase())
      ) {
        return `File "${newName}" đã tồn tại.`;
      }
      setFiles((prev) => prev.map((f) => (f.name === oldName ? { ...f, name: newName } : f)));
      if (activeFile === oldName) setActiveFile(newName);
      setDirtySinceCompile(true);
      return null;
    },
    [activeFile, files],
  );

  const handleDeleteFile = useCallback(
    (name: string): void => {
      if (files.length <= 1) return;
      const remaining = files.filter((f) => f.name !== name);
      setFiles(remaining);
      if (activeFile === name && remaining[0]) {
        setActiveFile(remaining[0].name);
      }
      setDirtySinceCompile(true);
    },
    [activeFile, files],
  );

  const handleClickDiagnostic = useCallback((diag: Diagnostic): void => {
    editorRef.current?.jumpToLocation(diag.file, diag.line, diag.column);
  }, []);

  const activeConfigBadgeCount = paramOverrides.length + (customPinMap ? 1 : 0);

  return (
    <div className="h-screen w-screen flex flex-col bg-slate-950 text-slate-100 overflow-hidden">
      {/* ================================================================= */}
      {/* COMPACT RESPONSIVE TOOLBAR (FITS 15.6" LAPTOPS WITHOUT CLIPPING)  */}
      {/* ================================================================= */}
      <header className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-2.5 py-1.5 bg-slate-900 border-b border-slate-800 shrink-0">
        {/* Left Group: Brand + Examples + Smart Top-Module Selector */}
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <div className="flex items-center gap-1.5 shrink-0 mr-1">
            <div className="w-6 h-6 rounded-md bg-sky-500/15 border border-sky-500/40 flex items-center justify-center">
              <Cpu className="w-3.5 h-3.5 text-sky-400" />
            </div>
            <span className="text-xs font-bold tracking-wide text-white hidden xl:inline">
              DE10-Standard
            </span>
          </div>

          {/* Examples Selector */}
          <div className="flex items-center gap-1">
            <BookOpen className="w-3.5 h-3.5 text-slate-400 hidden 2xl:block" />
            <select
              aria-label="Chọn bài mẫu"
              value={selectedExampleId}
              onChange={(e) => handleLoadExample(e.target.value)}
              className="bg-slate-950 border border-slate-700 hover:border-slate-600 rounded px-2 py-1 text-[11px] text-slate-200 outline-none focus:border-sky-500 max-w-[165px]"
            >
              <option value="" disabled>
                -- Bài mẫu --
              </option>
              {examples.map((ex) => (
                <option key={ex.id} value={ex.id}>
                  {ex.title}
                </option>
              ))}
            </select>
          </div>

          {/* Smart Top-Module Selector */}
          <div className="flex items-center gap-1 bg-slate-950 border border-slate-800 rounded px-2 py-1">
            <Layers className="w-3 h-3 text-sky-400 shrink-0" />
            <span className="text-[10px] text-slate-400 hidden xl:inline">Top:</span>
            <select
              aria-label="Chọn Top Module"
              value={manualTopModule ?? ''}
              onChange={(e) => {
                setManualTopModule(e.target.value === '' ? null : e.target.value);
                setDirtySinceCompile(true);
              }}
              className="bg-transparent text-[11px] font-mono text-sky-300 outline-none cursor-pointer max-w-[150px]"
            >
              <option value="" className="bg-slate-900 text-slate-100">
                Auto ({effectiveTopModule ?? 'theo tab'})
              </option>
              {discoveredModules.map((m) => (
                <option key={m.name} value={m.name} className="bg-slate-900 text-slate-100">
                  {m.name} {m.file ? `(${m.file})` : ''}
                </option>
              ))}
            </select>
          </div>

          {/* Pin Planner & Parameter Override Modal Button */}
          <button
            type="button"
            onClick={() => setConfigModalOpen(true)}
            title="Mở Pin Planner & Ghi đè Parameter (DIVIDER, ...)"
            className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium border transition-colors ${
              activeConfigBadgeCount > 0
                ? 'bg-sky-500/15 border-sky-500/40 text-sky-200'
                : 'bg-slate-800/80 hover:bg-slate-700 border-slate-700 text-slate-300'
            }`}
          >
            <Sliders className="w-3 h-3 text-sky-400" />
            <span>Pin &amp; Param</span>
            {activeConfigBadgeCount > 0 && (
              <span className="px-1 rounded bg-sky-500/30 text-[10px] font-mono text-sky-200">
                {activeConfigBadgeCount}
              </span>
            )}
          </button>
        </div>

        {/* Center/Right Group: Sim Controls + Clock + Status Badge */}
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {/* Compile */}
          <button
            type="button"
            disabled={isCompiling || cooldownSec > 0}
            onClick={() => void runCompile(false)}
            title="Biên dịch & Nạp (F9 hoặc Ctrl+Enter)"
            className="flex items-center gap-1 px-2.5 py-1 rounded text-xs font-semibold bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100 border border-slate-700 transition-colors"
          >
            <Hammer className={`w-3.5 h-3.5 text-sky-400 ${isCompiling ? 'animate-spin' : ''}`} />
            <span>
              {isCompiling ? 'Build...' : cooldownSec > 0 ? `Chờ ${cooldownSec}s` : 'Biên dịch'}
            </span>
          </button>

          {/* Run / Pause */}
          <button
            type="button"
            disabled={isCompiling || cooldownSec > 0}
            onClick={() => void handleToggleRunPause()}
            title="Chạy hoặc Tạm dừng xung nhịp (Phím Space)"
            className={`flex items-center gap-1 px-2.5 py-1 rounded text-xs font-semibold transition-colors disabled:opacity-50 ${
              simState === 'running'
                ? 'bg-amber-600 hover:bg-amber-500 text-white'
                : 'bg-emerald-600 hover:bg-emerald-500 text-white'
            }`}
          >
            {simState === 'running' ? (
              <>
                <Pause className="w-3.5 h-3.5" />
                <span>Dừng</span>
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5" />
                <span>{dirtySinceCompile || !activeSessionId ? 'Nạp & Chạy' : 'Chạy'}</span>
              </>
            )}
          </button>

          {/* Single-Step */}
          <button
            type="button"
            disabled={isCompiling || wsState !== 'connected'}
            onClick={() => void handleStepClock()}
            title={hasClock ? 'Nhích 1 chu kỳ xung CLOCK_50' : 'Mạch tổ hợp'}
            className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 border border-slate-700 transition-colors"
          >
            <StepForward className="w-3.5 h-3.5 text-sky-300" />
            <span className="hidden sm:inline">Bước đơn</span>
          </button>

          {/* Hard Reset */}
          <button
            type="button"
            disabled={isCompiling}
            onClick={handleHardReset}
            title="Reset cứng toàn bộ mô hình về trạng thái cấp nguồn"
            className="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 border border-slate-700 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5 text-rose-400" />
            <span className="hidden md:inline">Reset</span>
          </button>

          {/* Clock Speed */}
          <div className="flex items-center gap-1 bg-slate-950 border border-slate-800 rounded px-2 py-1">
            <span className="text-[10px] text-slate-400 hidden xl:inline">CLK:</span>
            <select
              aria-label="Tốc độ xung CLOCK_50"
              value={clockHz}
              onChange={(e) => handleChangeClockHz(Number(e.target.value))}
              className="bg-transparent text-[11px] font-mono font-semibold text-sky-300 outline-none cursor-pointer"
            >
              {CLOCK_PRESETS.map((p) => (
                <option key={p.hz} value={p.hz} className="bg-slate-900 text-slate-100">
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          {/* Randomize Init */}
          <button
            type="button"
            onClick={() => {
              setRandomizeInit((v) => !v);
              setDirtySinceCompile(true);
            }}
            title="Khởi tạo ngẫu nhiên thanh ghi chưa reset (--x-initial unique) để phát hiện lỗi quên Reset"
            className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium border transition-colors ${
              randomizeInit
                ? 'bg-purple-500/20 border-purple-500/50 text-purple-200'
                : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <Shuffle className="w-3 h-3" />
            <span className="hidden 2xl:inline">Rand Init</span>
          </button>

          {/* Reset Workspace */}
          <button
            type="button"
            onClick={handleResetWorkspace}
            title="Xóa dữ liệu lưu tạm (localStorage) và khôi phục bài mẫu gốc"
            className="p-1.5 rounded bg-slate-950 hover:bg-rose-950/60 border border-slate-800 hover:border-rose-800/60 text-slate-400 hover:text-rose-300 transition-colors"
          >
            <Trash className="w-3.5 h-3.5" />
          </button>

          {/* WebSocket Connection Pill (Guaranteed visible, never clipped) */}
          <div
            className={`flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium border shrink-0 ${
              wsState === 'connected'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : wsState === 'reconnecting' || wsState === 'connecting'
                  ? 'bg-amber-500/10 border-amber-500/30 text-amber-300 animate-pulse'
                  : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
            }`}
          >
            {wsState === 'connected' ? (
              <>
                <Wifi className="w-3 h-3" />
                <span>Connected</span>
              </>
            ) : (
              <>
                <WifiOff className="w-3 h-3" />
                <span>{wsState === 'reconnecting' ? 'Reconnecting' : wsState === 'connecting' ? 'Connecting' : 'Offline'}</span>
              </>
            )}
          </div>
        </div>
      </header>

      {/* Friendly Public-Deployment Overload / Rate-Limit / Idle-Timeout Banner */}
      {serviceNotice && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs border-b shrink-0 ${
            serviceNotice.kind === 'rate_limit'
              ? 'bg-amber-950/75 border-amber-700/60 text-amber-200'
              : serviceNotice.kind === 'busy'
                ? 'bg-rose-950/75 border-rose-800/60 text-rose-200'
                : 'bg-sky-950/80 border-sky-800/60 text-sky-200'
          }`}
        >
          <div className="flex items-center gap-2">
            <span className="font-medium">
              {serviceNotice.kind === 'rate_limit' && cooldownSec > 0
                ? `Bạn biên dịch quá nhanh, vui lòng thử lại sau ${cooldownSec} giây.`
                : serviceNotice.message}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {(serviceNotice.kind === 'idle' || serviceNotice.kind === 'busy') && (
              <button
                type="button"
                disabled={isCompiling || cooldownSec > 0}
                onClick={() => {
                  setServiceNotice(null);
                  void runCompile(true);
                }}
                className="px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white font-semibold transition-colors"
              >
                Kết nối &amp; Chạy lại
              </button>
            )}
            <button
              type="button"
              onClick={() => setServiceNotice(null)}
              className="px-2 py-1 rounded bg-slate-800/80 hover:bg-slate-700 text-slate-300"
            >
              Đóng
            </button>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MAIN SPLIT WORKSPACE (LEFT: CODE + WAVEFORM | RIGHT: DE10 BOARD)  */}
      {/* ================================================================= */}
      <main className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12">
        {/* Left Column */}
        <section className="lg:col-span-6 flex flex-col min-h-0 border-r border-slate-800">
          <div className="flex-1 min-h-0">
            <VerilogEditor
              ref={editorRef}
              files={files}
              activeFile={activeFile}
              diagnostics={diagnostics}
              onSelectFile={setActiveFile}
              onChangeContent={handleChangeFileContent}
              onAddFile={handleAddFile}
              onRenameFile={handleRenameFile}
              onDeleteFile={handleDeleteFile}
              onTriggerCompile={() => void runCompile(false)}
            />
          </div>

          <BottomPanel
            hwStore={hwStore}
            topModuleName={compiledTopName}
            diagnostics={diagnostics}
            consoleEntries={consoleEntries}
            compileSummary={compileSummary}
            onClickDiagnostic={handleClickDiagnostic}
            onClearConsole={() => wsClientRef.current?.clearConsole()}
          />
        </section>

        {/* Right Column */}
        <section className="lg:col-span-6 flex flex-col min-h-0 overflow-y-auto bg-slate-950/90 p-3 gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs px-1">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-slate-200">Bo mạch Terasic DE10-Standard</span>
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase ${
                  simState === 'running'
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                    : simState === 'paused' || simState === 'ready'
                      ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                      : 'bg-slate-800 text-slate-400'
                }`}
              >
                {simState}
              </span>
              <span className="px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/25 text-[10px] font-mono text-amber-300">
                Active-Low: KEY[3:0], HEX[5:0]
              </span>
            </div>
            <span className="text-[11px] text-slate-400">
              Phím <code className="text-sky-300">F9</code> Build • <code className="text-emerald-300">Space</code> Run/Pause •{' '}
              <code className="text-amber-300">1..4</code> KEY0..3
            </span>
          </div>

          <De10Board hwStore={hwStore} onInputChange={handleBoardInputChange} />

          <PinStateMonitor hwStore={hwStore} />
        </section>
      </main>

      {/* Pin Planner & Parameter Override Modal */}
      <ConfigModal
        open={configModalOpen}
        topModuleInfo={effectiveTopInfo}
        paramOverrides={paramOverrides}
        customPinMap={customPinMap}
        onChangeParams={(next) => {
          setParamOverrides(next);
          setDirtySinceCompile(true);
        }}
        onChangePinMap={(next) => {
          setCustomPinMap(next);
          setDirtySinceCompile(true);
        }}
        onClose={() => setConfigModalOpen(false)}
      />
    </div>
  );
};
