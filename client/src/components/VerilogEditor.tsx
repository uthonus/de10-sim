import Editor from '@monaco-editor/react';
import { Download, Edit3, FileCode2, FolderUp, Plus, X } from 'lucide-react';
import type * as MonacoNS from 'monaco-editor';
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

import type { Diagnostic, SourceFile } from '../lib/types.js';
import { DE10_EDITOR_THEME, ensureVerilogLanguages, languageForFileName } from '../lib/verilog-lang.js';

export interface VerilogEditorHandle {
  jumpToLocation(file: string | null, line: number | null, column: number | null): void;
}

export interface VerilogEditorProps {
  readonly files: readonly SourceFile[];
  readonly activeFile: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly onSelectFile: (name: string) => void;
  readonly onChangeContent: (name: string, content: string) => void;
  readonly onAddFile: (name: string, initialContent?: string) => string | null;
  readonly onRenameFile: (oldName: string, newName: string) => string | null;
  readonly onDeleteFile: (name: string) => void;
  readonly onTriggerCompile: () => void;
}

const VALID_HDL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,60}\.(sv|v|svh|vh)$/i;

export const VerilogEditor = forwardRef<VerilogEditorHandle, VerilogEditorProps>(function VerilogEditor(
  {
    files,
    activeFile,
    diagnostics,
    onSelectFile,
    onChangeContent,
    onAddFile,
    onRenameFile,
    onDeleteFile,
    onTriggerCompile,
  },
  ref,
) {
  const monacoRef = useRef<typeof MonacoNS | null>(null);
  const editorRef = useRef<MonacoNS.editor.IStandaloneCodeEditor | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const compileCbRef = useRef(onTriggerCompile);
  compileCbRef.current = onTriggerCompile;

  const [creatingFile, setCreatingFile] = useState(false);
  const [newFileName, setNewFileName] = useState('new_module.sv');
  const [renamingTab, setRenamingTab] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [tabError, setTabError] = useState<string | null>(null);

  const pendingJumpRef = useRef<{ line: number; column: number } | null>(null);

  useImperativeHandle(
    ref,
    () => ({
      jumpToLocation(file, line, column) {
        const targetLine = line && line > 0 ? line : 1;
        const targetCol = column && column > 0 ? column : 1;
        if (file && file !== activeFile && files.some((f) => f.name === file)) {
          pendingJumpRef.current = { line: targetLine, column: targetCol };
          onSelectFile(file);
          return;
        }
        const ed = editorRef.current;
        if (ed) {
          ed.revealPositionInCenter({ lineNumber: targetLine, column: targetCol });
          ed.setPosition({ lineNumber: targetLine, column: targetCol });
          ed.focus();
        }
      },
    }),
    [activeFile, files, onSelectFile],
  );

  // Execute deferred jump after switching active tab
  useEffect(() => {
    const jump = pendingJumpRef.current;
    const ed = editorRef.current;
    if (jump && ed) {
      pendingJumpRef.current = null;
      requestAnimationFrame(() => {
        ed.revealPositionInCenter({ lineNumber: jump.line, column: jump.column });
        ed.setPosition({ lineNumber: jump.line, column: jump.column });
        ed.focus();
      });
    }
  }, [activeFile]);

  // Apply Verilator diagnostics as red/yellow squiggly underlines across Monaco models
  useEffect(() => {
    const m = monacoRef.current;
    if (!m) return;

    for (const model of m.editor.getModels()) {
      const uriPath = model.uri.path.replace(/^\//, '');
      const fileDiags = diagnostics.filter((d) => d.file === uriPath);
      const markers: MonacoNS.editor.IMarkerData[] = fileDiags.map((d) => {
        const startLine = d.line && d.line > 0 ? d.line : 1;
        const startCol = d.column && d.column > 0 ? d.column : 1;
        const endCol = d.endColumn && d.endColumn > startCol ? d.endColumn : startCol + 6;
        return {
          severity:
            d.severity === 'error'
              ? m.MarkerSeverity.Error
              : d.severity === 'warning'
                ? m.MarkerSeverity.Warning
                : m.MarkerSeverity.Info,
          message: d.code ? `[${d.code}] ${d.message}` : d.message,
          startLineNumber: startLine,
          startColumn: startCol,
          endLineNumber: startLine,
          endColumn: endCol,
        };
      });
      m.editor.setModelMarkers(model, 'verilator', markers);
    }
  }, [diagnostics, files, activeFile]);

  const currentSource = files.find((f) => f.name === activeFile) ?? files[0];

  const handleConfirmNewFile = (): void => {
    const trimmed = newFileName.trim();
    if (!VALID_HDL_NAME.test(trimmed)) {
      setTabError('Tên file hợp lệ cần có đuôi .sv, .v, .svh hoặc .vh');
      return;
    }
    const err = onAddFile(trimmed);
    if (err) {
      setTabError(err);
      return;
    }
    setTabError(null);
    setCreatingFile(false);
    setNewFileName('new_module.sv');
  };

  const handleConfirmRename = (oldName: string): void => {
    const trimmed = renameValue.trim();
    if (trimmed === oldName) {
      setRenamingTab(null);
      setTabError(null);
      return;
    }
    if (!VALID_HDL_NAME.test(trimmed)) {
      setTabError('Tên file mới cần có đuôi .sv, .v, .svh hoặc .vh');
      return;
    }
    const err = onRenameFile(oldName, trimmed);
    if (err) {
      setTabError(err);
      return;
    }
    setRenamingTab(null);
    setTabError(null);
  };

  const handleDownloadActiveFile = (): void => {
    if (!currentSource) return;
    const blob = new Blob([currentSource.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = currentSource.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleUploadFiles = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const list = e.target.files;
    if (!list || list.length === 0) return;
    for (let i = 0; i < list.length; i++) {
      const file = list.item(i);
      if (!file) continue;
      if (!VALID_HDL_NAME.test(file.name)) {
        setTabError(`Bỏ qua "${file.name}": chỉ nhận .sv, .v, .svh, .vh`);
        continue;
      }
      const text = await file.text();
      if (files.some((f) => f.name.toLowerCase() === file.name.toLowerCase())) {
        onChangeContent(file.name, text);
        onSelectFile(file.name);
      } else {
        onAddFile(file.name, text);
      }
    }
    e.target.value = '';
  };

  return (
    <div className="flex flex-col h-full min-h-0 bg-[#080C14]">
      {/* Multi-Tab Bar (horizontally scrollable without squishing tabs or action buttons) */}
      <div className="flex items-center justify-between gap-2 px-2 py-1 bg-slate-900/90 border-b border-slate-800 min-w-0">
        <div className="flex-1 flex items-center gap-1 overflow-x-auto tabs-scroll min-w-0 py-0.5">
          {files.map((file) => {
            const isActive = file.name === currentSource?.name;
            const hasErr = diagnostics.some((d) => d.file === file.name && d.severity === 'error');
            const hasWarn = !hasErr && diagnostics.some((d) => d.file === file.name && d.severity === 'warning');

            if (renamingTab === file.name) {
              return (
                <input
                  key={file.name}
                  type="text"
                  value={renameValue}
                  autoFocus
                  onChange={(ev) => setRenameValue(ev.target.value)}
                  onBlur={() => handleConfirmRename(file.name)}
                  onKeyDown={(ev) => {
                    if (ev.key === 'Enter') handleConfirmRename(file.name);
                    if (ev.key === 'Escape') {
                      setRenamingTab(null);
                      setTabError(null);
                    }
                  }}
                  className="px-2 py-1 text-xs font-mono rounded bg-slate-950 border border-sky-500 text-slate-100 outline-none w-40"
                />
              );
            }

            return (
              <div
                key={file.name}
                onClick={() => onSelectFile(file.name)}
                onDoubleClick={() => {
                  setRenamingTab(file.name);
                  setRenameValue(file.name);
                }}
                className={`group flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-mono cursor-pointer transition-colors shrink-0 whitespace-nowrap ${
                  isActive
                    ? 'bg-sky-500/15 text-sky-300 border border-sky-500/40'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/70 border border-transparent'
                }`}
              >
                <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-80" />
                <span
                  className={
                    hasErr ? 'text-rose-400 underline decoration-wavy' : hasWarn ? 'text-amber-300' : undefined
                  }
                >
                  {file.name}
                </span>
                <button
                  type="button"
                  title="Đổi tên file (hoặc double-click)"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setRenamingTab(file.name);
                    setRenameValue(file.name);
                  }}
                  className="opacity-60 group-hover:opacity-100 text-slate-400 hover:text-sky-300 p-0.5 shrink-0"
                >
                  <Edit3 className="w-3 h-3" />
                </button>
                {files.length > 1 && (
                  <button
                    type="button"
                    title="Xóa file"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onDeleteFile(file.name);
                    }}
                    className="opacity-70 group-hover:opacity-100 text-slate-400 hover:text-rose-400 p-0.5 shrink-0"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })}

          {creatingFile ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                value={newFileName}
                autoFocus
                onChange={(e) => setNewFileName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleConfirmNewFile();
                  if (e.key === 'Escape') {
                    setCreatingFile(false);
                    setTabError(null);
                  }
                }}
                onBlur={handleConfirmNewFile}
                className="px-2 py-1 text-xs font-mono rounded bg-slate-950 border border-sky-500 text-slate-100 outline-none w-36"
              />
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setTabError(null);
                setCreatingFile(true);
              }}
              title="Thêm file .sv / .v mới"
              className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-slate-400 hover:text-sky-300 hover:bg-slate-800/70 transition-colors shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>File mới</span>
            </button>
          )}
        </div>

        {/* File Import / Export Actions */}
        <div className="flex items-center gap-1 shrink-0">
          <input
            ref={uploadInputRef}
            type="file"
            accept=".sv,.v,.svh,.vh"
            multiple
            onChange={(e) => void handleUploadFiles(e)}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => uploadInputRef.current?.click()}
            title="Mở file .sv / .v từ máy tính"
            className="flex items-center gap-1 px-2 py-1 rounded text-xs text-slate-300 hover:text-white hover:bg-slate-800 transition-colors"
          >
            <FolderUp className="w-3.5 h-3.5 text-sky-400" />
            <span className="hidden xl:inline">Mở file</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadActiveFile}
            title="Tải file đang mở xuống máy (.sv / .v)"
            className="flex items-center gap-1 px-2 py-1 rounded text-xs text-slate-300 hover:text-white hover:bg-slate-800 transition-colors"
          >
            <Download className="w-3.5 h-3.5 text-emerald-400" />
            <span className="hidden xl:inline">Tải xuống</span>
          </button>
        </div>
      </div>

      {tabError && (
        <div className="px-3 py-1 bg-rose-950/70 border-b border-rose-800/60 text-[11px] text-rose-200 flex items-center justify-between">
          <span>{tabError}</span>
          <button type="button" onClick={() => setTabError(null)} className="text-rose-300 hover:text-white">
            Đóng
          </button>
        </div>
      )}

      {/* Monaco Editor Canvas */}
      <div className="flex-1 min-h-0">
        {currentSource && (
          <Editor
            path={currentSource.name}
            language={languageForFileName(currentSource.name)}
            value={currentSource.content}
            theme={DE10_EDITOR_THEME}
            beforeMount={() => {
              monacoRef.current = ensureVerilogLanguages();
            }}
            onMount={(editor, monacoInstance) => {
              editorRef.current = editor;
              monacoRef.current = monacoInstance;
              editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.Enter, () => {
                compileCbRef.current();
              });
              editor.addCommand(monacoInstance.KeyCode.F9, () => {
                compileCbRef.current();
              });
            }}
            onChange={(val) => {
              if (val !== undefined) {
                onChangeContent(currentSource.name, val);
              }
            }}
            options={{
              fontSize: 13.5,
              fontFamily: '"JetBrains Mono", "Fira Code", Consolas, monospace',
              fontLigatures: true,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              automaticLayout: true,
              tabSize: 2,
              insertSpaces: true,
              renderWhitespace: 'selection',
              smoothScrolling: true,
              padding: { top: 10, bottom: 10 },
            }}
          />
        )}
      </div>
    </div>
  );
});
