/**
 * Parser for Verilator (and g++) diagnostics.
 *
 * Verilator format (5.x):
 *   %Error: top.sv:12:5: syntax error, unexpected ...
 *   %Warning-WIDTHEXPAND: top.sv:3:45: Operator EQ expects 32 bits ...
 *                                : ... note: In instance 'top.u'
 *       3 |   always_ff ...
 *         |             ^~
 *   %Error: Exiting due to 3 error(s)
 *
 * Absolute paths inside the build directory are mapped back to user file names.
 */
import path from 'node:path';
import type { Diagnostic, Severity } from './types.js';

const HEAD_RE = /^%(Error|Warning)(?:-([A-Za-z0-9_]+))?:\s*(.*)$/;
const LOC_RE = /^([^:\s][^:]*?):(\d+):(?:(\d+):)?\s*(.*)$/;
const CARET_RE = /^\s*\|\s*(\s*)(\^~*)/;
const GCC_RE = /^([^:\s][^:]*?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning|note):\s*(.*)$/;

export interface FileMapper {
  /** Maps a path printed by a tool to a user file name, or null if not a user file. */
  (printed: string): string | null;
}

export function makeFileMapper(buildSrcDir: string, userFiles: readonly string[]): FileMapper {
  const set = new Set(userFiles);
  const norm = path.resolve(buildSrcDir);
  return (printed: string): string | null => {
    const p = printed.trim();
    const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(norm, p);
    if (path.dirname(abs) === norm && set.has(path.basename(abs))) return path.basename(abs);
    if (set.has(p)) return p;
    return null;
  };
}

function isNoise(msg: string): boolean {
  return /^Exiting due to \d+ (error|warning)/i.test(msg) || /^Command Failed/i.test(msg);
}

export function parseVerilatorOutput(text: string, mapFile: FileMapper): Diagnostic[] {
  const out: Diagnostic[] = [];
  const lines = text.split(/\r?\n/);
  let cur: {
    severity: Severity;
    code: string | null;
    file: string | null;
    line: number | null;
    column: number | null;
    endColumn: number | null;
    message: string;
    detail: string[];
  } | null = null;

  const flush = (): void => {
    if (cur && !isNoise(cur.message)) {
      out.push({
        severity: cur.severity,
        code: cur.code,
        file: cur.file,
        line: cur.line,
        column: cur.column,
        endColumn: cur.endColumn,
        message: cur.message,
        detail: cur.detail.join('\n'),
      });
    }
    cur = null;
  };

  for (const raw of lines) {
    const head = HEAD_RE.exec(raw);
    if (head) {
      flush();
      const kind = head[1];
      const rest = head[3] ?? '';
      const loc = LOC_RE.exec(rest);
      let file: string | null = null;
      let line: number | null = null;
      let column: number | null = null;
      let message = rest;
      if (loc && loc[1] !== undefined) {
        const mapped = mapFile(loc[1]);
        // Only treat the prefix as a location if it maps to a user file or looks like a path.
        if (mapped !== null || /\.(s?vh?|v|sv|vlt|cpp|h)$/i.test(loc[1])) {
          file = mapped;
          line = Number(loc[2]);
          column = loc[3] !== undefined ? Number(loc[3]) : null;
          message = loc[4] ?? '';
          if (mapped === null) message = `${path.basename(loc[1])}:${loc[2]}: ${message}`;
        }
      }
      cur = {
        severity: kind === 'Error' ? 'error' : 'warning',
        code: head[2] ?? null,
        file,
        line,
        column,
        endColumn: null,
        message: message.trim(),
        detail: [],
      };
      continue;
    }
    if (!cur) continue;
    if (raw.trim() === '') continue;
    if (cur.column !== null && cur.endColumn === null) {
      const caret = CARET_RE.exec(raw);
      if (caret && caret[2] !== undefined) cur.endColumn = cur.column + caret[2].length;
    }
    if (/For warning description see|Use "\/\* verilator lint_off/.test(raw)) continue;
    if (cur.detail.length < 12) cur.detail.push(raw.replace(/\s+$/, ''));
  }
  flush();
  return out;
}

/** Parses g++ / make errors (should only happen for internal harness bugs or C++-level limits). */
export function parseCxxOutput(text: string, mapFile: FileMapper): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = GCC_RE.exec(raw);
    if (!m) continue;
    const kind = m[4] ?? 'error';
    if (kind === 'note') continue;
    out.push({
      severity: kind === 'warning' ? 'warning' : 'error',
      code: 'CXX',
      file: mapFile(m[1] ?? ''),
      line: null, // C++ lines do not correspond to user HDL lines
      column: null,
      endColumn: null,
      message: `${path.basename(m[1] ?? '')}:${m[2]}: ${m[5] ?? ''}`.trim(),
      detail: '',
    });
    if (out.length >= 20) break;
  }
  return out;
}
