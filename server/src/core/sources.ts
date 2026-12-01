/**
 * Validation and security screening of user sources before anything
 * touches the file system or a tool.
 *
 * This is NOT a Verilog parser: it only enforces file-name/size limits and
 * rejects a small set of constructs that would let user code reach outside
 * the sandboxed build directory when the simulator binary runs
 * (e.g. `$system`, `$fopen`, absolute `include paths).
 */
import type { Diagnostic, ParamOverride, SourceFile } from './types.js';

export const LIMITS = {
  maxFiles: 15,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 256 * 1024,
  maxParams: 32,
} as const;

/** HDL files passed to Verilator as compilation units. */
export const HDL_EXT = ['.v', '.sv'] as const;
/** Include headers (only reachable via `include) and memory init files. */
export const AUX_EXT = ['.vh', '.svh', '.hex', '.mem', '.mif', '.txt'] as const;

const FILE_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
export const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Decimal integer or Verilog based literal ([size]'[s]<base><digits>). No x/z. */
const PARAM_VALUE_RE = /^(?:-?\d[\d_]{0,30}|(?:\d{1,4})?'[sS]?(?:[bB][01_]{1,128}|[oO][0-7_]{1,64}|[dD][\d_]{1,40}|[hH][0-9a-fA-F_]{1,40}))$/;

/** System tasks that touch the host (files / shell) and are therefore banned. */
const BANNED_TASKS = [
  '$system',
  '$fopen',
  '$fclose',
  '$fwrite',
  '$fwriteb',
  '$fwriteh',
  '$fwriteo',
  '$fdisplay',
  '$fdisplayb',
  '$fdisplayh',
  '$fdisplayo',
  '$fstrobe',
  '$fmonitor',
  '$fflush',
  '$fgetc',
  '$fgets',
  '$fscanf',
  '$fread',
  '$fseek',
  '$ftell',
  '$rewind',
  '$ungetc',
  '$feof',
  '$ferror',
  '$writememh',
  '$writememb',
  '$dumpfile',
  '$dumpvars',
  '$dumpon',
  '$dumpoff',
  '$dumpall',
  '$dumpflush',
  '$dumplimit',
] as const;

export function fileExt(name: string): string {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i).toLowerCase();
}

export function isHdlFile(name: string): boolean {
  return (HDL_EXT as readonly string[]).includes(fileExt(name));
}

function diag(message: string, file: string | null = null, line: number | null = null, column: number | null = null): Diagnostic {
  return { severity: 'error', code: 'SECURITY', file, line, column, endColumn: null, message, detail: '' };
}

/**
 * Blanks out comments while preserving offsets/newlines, so reported
 * line/column numbers still match the original text.
 * String literals are kept (needed to check `include / $readmem paths).
 */
export function stripComments(src: string): string {
  const out: string[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '"') {
      // copy a string literal verbatim (with escapes)
      let j = i + 1;
      while (j < n && src[j] !== '"' && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      out.push(src.slice(i, Math.min(j + 1, n)));
      i = j + 1;
    } else if (c === '/' && d === '/') {
      let j = i;
      while (j < n && src[j] !== '\n') j++;
      out.push(' '.repeat(j - i));
      i = j;
    } else if (c === '/' && d === '*') {
      let j = i + 2;
      while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j++;
      const block = src.slice(i, Math.min(j + 2, n));
      out.push(block.replace(/[^\n]/g, ' '));
      i = j + 2;
    } else {
      out.push(c ?? '');
      i++;
    }
  }
  return out.join('');
}

function lineCol(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let last = -1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      last = i;
    }
  }
  return { line, column: offset - last };
}

/** A path inside a string literal is safe if it is a plain relative file name in the build dir. */
function isSafeRelativePath(p: string): boolean {
  return FILE_NAME_RE.test(p) && !p.includes('..');
}

function scanSource(file: SourceFile): Diagnostic[] {
  const errs: Diagnostic[] = [];
  const text = stripComments(file.content);

  const taskRe = /\$[A-Za-z_][A-Za-z0-9_$]*/g;
  for (let m = taskRe.exec(text); m; m = taskRe.exec(text)) {
    const task = m[0].toLowerCase();
    if ((BANNED_TASKS as readonly string[]).includes(task)) {
      const lc = lineCol(text, m.index);
      errs.push(diag(`System task ${m[0]} is disabled in the web simulator (host file/shell access).`, file.name, lc.line, lc.column));
    }
  }

  const includeRe = /`include\s*([<"])([^">\n]*)[">]/g;
  for (let m = includeRe.exec(text); m; m = includeRe.exec(text)) {
    const target = m[2] ?? '';
    if (m[1] === '<' || !isSafeRelativePath(target)) {
      const lc = lineCol(text, m.index);
      errs.push(diag(`\`include "${target}" must reference an uploaded file by plain name (no paths).`, file.name, lc.line, lc.column));
    }
  }

  const readmemRe = /\$readmem[hb]\s*\(\s*"([^"\n]*)"/gi;
  for (let m = readmemRe.exec(text); m; m = readmemRe.exec(text)) {
    const target = m[1] ?? '';
    if (!isSafeRelativePath(target)) {
      const lc = lineCol(text, m.index);
      errs.push(diag(`$readmem file "${target}" must be an uploaded file referenced by plain name.`, file.name, lc.line, lc.column));
    }
  }
  // $readmem with a non-literal file name cannot be checked statically.
  const readmemDynRe = /\$readmem[hb]\s*\(\s*(?!")/gi;
  for (let m = readmemDynRe.exec(text); m; m = readmemDynRe.exec(text)) {
    const lc = lineCol(text, m.index);
    errs.push(diag('$readmem must use a string literal file name.', file.name, lc.line, lc.column));
  }

  // Constructs that inject raw C++ into the model or call host C functions.
  const cppInjectRe = /`systemc_[A-Za-z_]+|\b(?:import|export)\s+"DPI(?:-C)?"/g;
  for (let m = cppInjectRe.exec(text); m; m = cppInjectRe.exec(text)) {
    const lc = lineCol(text, m.index);
    errs.push(diag(`Construct "${m[0]}" (C++/DPI injection) is not allowed.`, file.name, lc.line, lc.column));
  }
  return errs;
}

export function validateSources(files: readonly SourceFile[]): Diagnostic[] {
  const errs: Diagnostic[] = [];
  if (!Array.isArray(files) || files.length === 0) return [diag('No source files provided.')];
  if (files.length > LIMITS.maxFiles) errs.push(diag(`Too many files (${files.length} > ${LIMITS.maxFiles}).`));

  const seen = new Set<string>();
  let total = 0;
  let hdl = 0;
  for (const f of files) {
    if (typeof f?.name !== 'string' || typeof f?.content !== 'string') {
      errs.push(diag('Malformed file entry.'));
      continue;
    }
    const ext = fileExt(f.name);
    if (!FILE_NAME_RE.test(f.name) || f.name.includes('..')) {
      errs.push(diag(`Invalid file name "${f.name}" (allowed: letters, digits, _ . -; max 64 chars).`));
      continue;
    }
    if (!(HDL_EXT as readonly string[]).includes(ext) && !(AUX_EXT as readonly string[]).includes(ext)) {
      errs.push(diag(`Unsupported file type "${f.name}" (allowed: ${[...HDL_EXT, ...AUX_EXT].join(' ')}).`));
      continue;
    }
    const lower = f.name.toLowerCase();
    if (seen.has(lower)) errs.push(diag(`Duplicate file name "${f.name}".`));
    seen.add(lower);
    if (lower === 'sim_main.cpp' || lower.startsWith('vsim')) errs.push(diag(`Reserved file name "${f.name}".`));

    const bytes = Buffer.byteLength(f.content, 'utf8');
    total += bytes;
    if (bytes > LIMITS.maxFileBytes) errs.push(diag(`File "${f.name}" is too large (${bytes} bytes > ${LIMITS.maxFileBytes}).`, f.name));
    if (f.content.includes('\u0000')) errs.push(diag(`File "${f.name}" contains NUL bytes.`, f.name));
    if (isHdlFile(f.name) || ext === '.vh' || ext === '.svh') {
      if (isHdlFile(f.name)) hdl++;
      errs.push(...scanSource(f));
    }
  }
  if (total > LIMITS.maxTotalBytes) errs.push(diag(`Total source size too large (${total} bytes > ${LIMITS.maxTotalBytes}).`));
  if (hdl === 0 && errs.length === 0) errs.push(diag('At least one .v or .sv file is required.'));
  return errs;
}

export function validateTopName(top: string | undefined): Diagnostic[] {
  if (top === undefined) return [];
  return IDENT_RE.test(top) ? [] : [diag(`Invalid top module name "${top}".`)];
}

export function validateParams(params: readonly ParamOverride[] | undefined): Diagnostic[] {
  if (!params) return [];
  const errs: Diagnostic[] = [];
  if (params.length > LIMITS.maxParams) errs.push(diag(`Too many parameter overrides (> ${LIMITS.maxParams}).`));
  const seen = new Set<string>();
  for (const p of params) {
    if (typeof p?.name !== 'string' || !IDENT_RE.test(p.name)) {
      errs.push(diag(`Invalid parameter name "${String(p?.name)}".`));
      continue;
    }
    if (seen.has(p.name)) errs.push(diag(`Parameter "${p.name}" overridden twice.`));
    seen.add(p.name);
    const v = typeof p.value === 'string' ? p.value.trim() : '';
    if (!PARAM_VALUE_RE.test(v)) {
      errs.push(diag(`Parameter ${p.name}: value "${String(p.value)}" must be an integer literal (e.g. 50, 32'd50, 'hFF).`));
    }
  }
  return errs;
}
