/**
 * Unit tests for pure parser, validator, pin-planner, and harness generation logic.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { makeFileMapper, parseVerilatorOutput } from '../../src/core/diagnostics.js';
import { verilogConstToDecimal } from '../../src/core/discover.js';
import { generateHarness } from '../../src/core/harness.js';
import { parseModelHeader } from '../../src/core/header.js';
import { autoBind, resolvePinMap } from '../../src/core/pinmap.js';
import { validateParams, validateSources, validateTopName } from '../../src/core/sources.js';

describe('parseModelHeader', () => {
  it('extracts scalar, 16-bit, 32-bit, 64-bit, and wide ports accurately', () => {
    const sample = `
      class alignas(VL_CACHE_LINE_BYTES) Vsim VL_NOT_FINAL : public VerilatedModel {
        public:
          VL_IN8(&CLOCK_50,0,0);
          VL_IN8(&SW,3,0);
          VL_IN8(&KEY,3,0);
          VL_OUT8(&HEX0,6,0);
          VL_OUT16(&LEDR,9,0);
          VL_IN(&bus32,31,0);
          VL_OUT64(&wide64,63,0);
          VL_INW(&huge,99,0,4);
      };
    `;
    const ports = parseModelHeader(sample);
    assert.equal(ports.length, 8);
    assert.deepEqual(ports[0], { name: 'CLOCK_50', direction: 'input', msb: 0, lsb: 0, width: 1, storage: 'C' });
    assert.deepEqual(ports[1], { name: 'SW', direction: 'input', msb: 3, lsb: 0, width: 4, storage: 'C' });
    assert.deepEqual(ports[4], { name: 'LEDR', direction: 'output', msb: 9, lsb: 0, width: 10, storage: 'S' });
    assert.deepEqual(ports[6], { name: 'wide64', direction: 'output', msb: 63, lsb: 0, width: 64, storage: 'Q' });
    assert.deepEqual(ports[7], { name: 'huge', direction: 'input', msb: 99, lsb: 0, width: 100, storage: 'W' });
  });
});

describe('autoBind & resolvePinMap', () => {
  it('binds canonical and alias names, ignores missing HEX1..5, and ties extra inputs to 0', () => {
    const header = `
      VL_IN8(&clk,0,0);
      VL_IN8(&rst_n,0,0);
      VL_IN8(&sw,3,0);
      VL_IN8(&extra_in,7,0);
      VL_OUT8(&led,7,0);
      VL_OUT8(&seg0,6,0);
      VL_OUT16(&debug_bus,15,0);
    `;
    const ports = parseModelHeader(header);
    const pm = autoBind(ports);

    assert.deepEqual(pm.inputs, [
      { port: 'clk', source: 'CLOCK_50', lsb: 0 },
      { port: 'rst_n', source: 'KEY', lsb: 0 },
      { port: 'sw', source: 'SW', lsb: 0 },
    ]);
    assert.deepEqual(pm.outputs, [
      { port: 'led', target: 'LEDR', lsb: 0 },
      { port: 'seg0', target: 'HEX0', lsb: 0 },
    ]);
    assert.deepEqual(pm.constants, [{ port: 'extra_in', value: 0 }]);

    // Generated C++ harness compiles cleanly against partial ports and sets idle HEX1..5 = 0x7F
    const cpp = generateHarness({ ports, pinMap: pm });
    assert.match(cpp, /top->clk =/);
    assert.match(cpp, /hex\[1\] = 0x7F; \/\/ HEX1: not driven/);
    assert.match(cpp, /hex\[5\] = 0x7F; \/\/ HEX5: not driven/);
    assert.doesNotMatch(cpp, /debug_bus =/);
  });

  it('detects conflicting output bit slices in custom pin maps', () => {
    const ports = parseModelHeader(`
      VL_OUT8(&a,3,0);
      VL_OUT8(&b,3,0);
    `);
    const res = resolvePinMap(ports, {
      inputs: [],
      outputs: [
        { port: 'a', target: 'LEDR', lsb: 0 },
        { port: 'b', target: 'LEDR', lsb: 2 },
      ],
      constants: [],
    });
    assert.equal(res.diagnostics.some((d) => d.severity === 'error'), true);
  });
});

describe('validateSources & validateParams (Zero-Bug Security Guardrails)', () => {
  it('blocks path traversal, shell injection, and dangerous system tasks', () => {
    assert.ok(validateSources([{ name: '../evil.sv', content: 'module m; endmodule' }]).length > 0);
    assert.ok(validateSources([{ name: 'a;rm -rf.sv', content: 'module m; endmodule' }]).length > 0);
    assert.ok(validateSources([{ name: 'top.sv', content: 'module m; initial $system("id"); endmodule' }]).length > 0);
    assert.ok(validateSources([{ name: 'top.sv', content: '`include "/etc/passwd"\nmodule m; endmodule' }]).length > 0);
    assert.ok(validateSources([{ name: 'top.sv', content: 'import "DPI-C" function void f();\nmodule m; endmodule' }]).length > 0);

    // Comments mentioning $system must NOT trigger false positives
    assert.deepEqual(
      validateSources([{ name: 'top.sv', content: '// $system("not real")\nmodule m(input a, output b); assign b = a; endmodule' }]),
      [],
    );
  });

  it('validates top module and parameter override syntax strictly', () => {
    assert.ok(validateTopName('top; uname -a').length > 0);
    assert.deepEqual(validateTopName('de10_top_1'), []);

    assert.ok(validateParams([{ name: 'DIV', value: '10; echo pwned' }]).length > 0);
    assert.deepEqual(
      validateParams([
        { name: 'DIVIDER', value: '4' },
        { name: 'MASK', value: "16'hFF00" },
      ]),
      [],
    );
  });
});

describe('parseVerilatorOutput & verilogConstToDecimal', () => {
  it('parses file, line, column, endColumn, and maps build paths back to user files', () => {
    const mapper = makeFileMapper('/tmp/de10-build-xyz/src', ['alu.sv']);
    const stderr = [
      "%Error: /tmp/de10-build-xyz/src/alu.sv:14:9: syntax error, unexpected ';', expecting endmodule",
      '   14 |   assign ;',
      '      |         ^~',
      '%Error: Exiting due to 1 error(s)',
    ].join('\n');
    const diags = parseVerilatorOutput(stderr, mapper);
    assert.equal(diags.length, 1);
    assert.equal(diags[0]?.severity, 'error');
    assert.equal(diags[0]?.file, 'alu.sv');
    assert.equal(diags[0]?.line, 14);
    assert.equal(diags[0]?.column, 9);
    assert.equal(diags[0]?.endColumn, 11);
  });

  it('converts Verilator AST constant literals to decimal strings', () => {
    assert.equal(verilogConstToDecimal("32'sh17d7840"), '25000000');
    assert.equal(verilogConstToDecimal("4'b1010"), '10');
    assert.equal(verilogConstToDecimal('42'), '42');
  });
});
