/**
 * Local Monaco Editor configuration + SystemVerilog (IEEE 1800-2012) & Verilog-2001
 * Monarch syntax highlighter and dark FPGA theme.
 */
import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';

// Configure Monaco environment to use bundled local Vite web worker (zero CDN dependency)
const globalScope = globalThis as unknown as {
  MonacoEnvironment?: { getWorker: () => Worker };
};
if (!globalScope.MonacoEnvironment) {
  globalScope.MonacoEnvironment = {
    getWorker: () => new editorWorker(),
  };
}

loader.config({ monaco });

let registered = false;

export const DE10_EDITOR_THEME = 'de10-studio-dark';

const SV_KEYWORDS: readonly string[] = [
  'module',
  'endmodule',
  'macromodule',
  'package',
  'endpackage',
  'interface',
  'endinterface',
  'program',
  'endprogram',
  'function',
  'endfunction',
  'task',
  'endtask',
  'generate',
  'endgenerate',
  'begin',
  'end',
  'case',
  'casex',
  'casez',
  'endcase',
  'default',
  'if',
  'else',
  'for',
  'while',
  'repeat',
  'forever',
  'do',
  'return',
  'break',
  'continue',
  'always',
  'always_ff',
  'always_comb',
  'always_latch',
  'initial',
  'final',
  'assign',
  'deassign',
  'posedge',
  'negedge',
  'edge',
  'or',
  'and',
  'not',
  'xor',
  'xnor',
  'nand',
  'nor',
  'unique',
  'unique0',
  'priority',
  'genvar',
  'parameter',
  'localparam',
  'defparam',
  'typedef',
  'enum',
  'struct',
  'union',
  'packed',
  'signed',
  'unsigned',
  'const',
  'automatic',
  'static',
  'import',
  'export',
];

const SV_TYPES: readonly string[] = [
  'input',
  'output',
  'inout',
  'logic',
  'wire',
  'reg',
  'bit',
  'byte',
  'shortint',
  'int',
  'longint',
  'integer',
  'time',
  'real',
  'shortreal',
  'tri',
  'tri0',
  'tri1',
  'supply0',
  'supply1',
];

const DE10_PORTS: readonly string[] = [
  'CLOCK_50',
  'CLOCK2_50',
  'CLOCK3_50',
  'CLOCK4_50',
  'SW',
  'KEY',
  'LEDR',
  'HEX0',
  'HEX1',
  'HEX2',
  'HEX3',
  'HEX4',
  'HEX5',
];

export function ensureVerilogLanguages(): typeof monaco {
  if (registered) return monaco;
  registered = true;

  for (const id of ['systemverilog', 'verilog'] as const) {
    if (!monaco.languages.getLanguages().some((l) => l.id === id)) {
      monaco.languages.register({
        id,
        extensions: id === 'systemverilog' ? ['.sv', '.svh'] : ['.v', '.vh'],
        aliases: id === 'systemverilog' ? ['SystemVerilog', 'sv'] : ['Verilog', 'v'],
      });
    }

    monaco.languages.setLanguageConfiguration(id, {
      comments: {
        lineComment: '//',
        blockComment: ['/*', '*/'],
      },
      brackets: [
        ['{', '}'],
        ['[', ']'],
        ['(', ')'],
        ['begin', 'end'],
        ['case', 'endcase'],
        ['module', 'endmodule'],
      ],
      autoClosingPairs: [
        { open: '{', close: '}' },
        { open: '[', close: ']' },
        { open: '(', close: ')' },
        { open: '"', close: '"' },
        { open: 'begin', close: ' end' },
      ],
      surroundingPairs: [
        { open: '{', close: '}' },
        { open: '[', close: ']' },
        { open: '(', close: ')' },
        { open: '"', close: '"' },
      ],
    });

    monaco.languages.setMonarchTokensProvider(id, {
      defaultToken: '',
      tokenPostfix: `.${id}`,
      keywords: [...SV_KEYWORDS],
      typeKeywords: [...SV_TYPES],
      boardPorts: [...DE10_PORTS],
      operators: [
        '=',
        '<=',
        '==',
        '!=',
        '===',
        '!==',
        '==?',
        '!=?',
        '&&',
        '||',
        '!',
        '~',
        '&',
        '~&',
        '|',
        '~|',
        '^',
        '~^',
        '^~',
        '+',
        '-',
        '*',
        '/',
        '%',
        '<<',
        '>>',
        '<<<',
        '>>>',
        '?',
        ':',
        '+:',
        '-:',
      ],
      symbols: /[=><!~?:&|+\-*\/\^%]+/,
      tokenizer: {
        root: [
          // Compiler directives (`ifdef, `define, `include, `timescale)
          [/`[a-zA-Z_]\w*/, 'preprocessor'],
          // System tasks & functions ($clog2, $display, $signed)
          [/\$[a-zA-Z_]\w*/, 'predefined'],
          // Sized/based Verilog literals: 25'd25_000_000, 7'b100_0000, 4'shF, '0, '1
          [/\d*'[sS]?[bB][01xXzZ_?]+/, 'number.binary'],
          [/\d*'[sS]?[oO][0-7xXzZ_?]+/, 'number.octal'],
          [/\d*'[sS]?[hH][0-9a-fA-FxXzZ_?]+/, 'number.hex'],
          [/\d*'[sS]?[dD][0-9_]+/, 'number'],
          [/'[01xXzZ]/, 'number'],
          [/\d[\d_]*/, 'number'],
          // Identifiers & keywords
          [
            /[a-zA-Z_][\w$]*/,
            {
              cases: {
                '@keywords': 'keyword',
                '@typeKeywords': 'type',
                '@boardPorts': 'variable.predefined',
                '@default': 'identifier',
              },
            },
          ],
          { include: '@whitespace' },
          [/[{}()\[\]]/, '@brackets'],
          [/@symbols/, 'operator'],
          [/[;,.@#]/, 'delimiter'],
          [/"([^"\\]|\\.)*$/, 'string.invalid'],
          [/"/, 'string', '@string'],
        ],
        whitespace: [
          [/[ \t\r\n]+/, ''],
          [/\/\*/, 'comment', '@comment'],
          [/\/\/.*$/, 'comment'],
        ],
        comment: [
          [/[^\/*]+/, 'comment'],
          [/\*\//, 'comment', '@pop'],
          [/[\/*]/, 'comment'],
        ],
        string: [
          [/[^\\"]+/, 'string'],
          [/\\./, 'string.escape'],
          [/"/, 'string', '@pop'],
        ],
      },
    });
  }

  monaco.editor.defineTheme(DE10_EDITOR_THEME, {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'keyword', foreground: '38BDF8', fontStyle: 'bold' },
      { token: 'type', foreground: 'C084FC' },
      { token: 'variable.predefined', foreground: 'FB7185', fontStyle: 'bold' },
      { token: 'predefined', foreground: 'FBBF24' },
      { token: 'preprocessor', foreground: '34D399' },
      { token: 'number', foreground: 'FDBA74' },
      { token: 'number.hex', foreground: 'FDBA74' },
      { token: 'number.binary', foreground: 'A7F3D0' },
      { token: 'comment', foreground: '64748B', fontStyle: 'italic' },
      { token: 'string', foreground: '86EFAC' },
      { token: 'operator', foreground: '94A3B8' },
    ],
    colors: {
      'editor.background': '#080C14',
      'editor.lineHighlightBackground': '#0F172A',
      'editorLineNumber.foreground': '#475569',
      'editorLineNumber.activeForeground': '#E2E8F0',
      'editorGutter.background': '#080C14',
      'editorCursor.foreground': '#38BDF8',
      'editor.selectionBackground': '#0284C744',
    },
  });

  return monaco;
}

export function languageForFileName(name: string): 'systemverilog' | 'verilog' {
  const lower = name.toLowerCase();
  if (lower.endsWith('.v') || lower.endsWith('.vh')) return 'verilog';
  return 'systemverilog';
}
