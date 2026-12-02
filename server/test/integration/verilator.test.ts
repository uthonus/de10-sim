/**
 * End-to-end Verilator + C++ Harness integration tests on Linux/WSL.
 *
 * Covers the 3 mandatory Phase 1 test suites + DE10-Standard hardware polarity
 * and zero-leak resource cleanup:
 *   1. Combinational circuit (ALU + 7-segment decoder, partial ports SW[8:0], HEX0 only)
 *   2. Multi-module sequential circuit with `parameter` + `-G` override + Active-Low KEY reset
 *   3. Syntax & elaboration error catching with exact file/line/column diagnostics
 *   4. Missing/partial port resilience & process/directory leak verification
 */
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { compileDesign } from '../../src/core/compiler.js';
import { liveProcessGroupCount } from '../../src/core/proc.js';
import { SimRunner } from '../../src/sim/runner.js';

// DE10-Standard Active-Low 7-segment table (bit 0 = seg a ... bit 6 = seg g)
const SEG_ACTIVE_LOW: readonly number[] = [
  0b100_0000, // 0 -> 0x40
  0b111_1001, // 1 -> 0x79
  0b010_0100, // 2 -> 0x24
  0b011_0000, // 3 -> 0x30
  0b001_1001, // 4 -> 0x19
  0b001_0010, // 5 -> 0x12
  0b000_0010, // 6 -> 0x02
  0b111_1000, // 7 -> 0x78
  0b000_0000, // 8 -> 0x00
  0b001_0000, // 9 -> 0x10
  0b000_1000, // A -> 0x08
  0b000_0011, // b -> 0x03
  0b100_0110, // C -> 0x46
  0b010_0001, // d -> 0x21
  0b000_0110, // E -> 0x06
  0b000_1110, // F -> 0x0E
];

describe('Phase 1 Integration — Verilator Auto-Wrapper & DE10-Standard Harness', () => {
  it('Case 1: compiles & simulates a combinational ALU with partial ports (no CLOCK_50, only HEX0)', async () => {
    const aluSource = `
      module comb_alu (
        input  logic [9:0] SW,
        output logic [9:0] LEDR,
        output logic [6:0] HEX0
      );
        logic [3:0] a, b;
        logic [1:0] op;
        logic [4:0] y;

        assign a  = SW[3:0];
        assign b  = SW[7:4];
        assign op = SW[9:8];

        always_comb begin
          unique case (op)
            2'b00: y = a + b;
            2'b01: y = a - b;
            2'b10: y = {1'b0, a & b};
            2'b11: y = {1'b0, a ^ b};
          endcase
        end

        assign LEDR = {5'b0, y};

        // Active-Low 7-segment decoder for lower nibble y[3:0]
        always_comb begin
          unique case (y[3:0])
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
    `;

    const res = await compileDesign({ files: [{ name: 'comb_alu.sv', content: aluSource }] });
    assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res, null, 2));
    assert.equal(res.top, 'comb_alu');

    let buildDir = res.buildDir;
    try {
      const sim = await SimRunner.start({ binaryPath: res.binaryPath });
      try {
        // Test ADD: a=5, b=7, op=00 => y = 12 (0xC)
        let f = await sim.setInputs((0b00 << 8) | (7 << 4) | 5, 0x0f);
        assert.equal(f.ledr, 12);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[0xc]);
        // Unbound HEX1..HEX5 must remain 0x7F (all segments OFF, active-low)
        assert.deepEqual(f.hex.slice(1), [0x7f, 0x7f, 0x7f, 0x7f, 0x7f]);

        // Test ADD carry: a=15, b=3, op=00 => y = 18 (0x12), lower nibble = 2
        f = await sim.setInputs((0b00 << 8) | (3 << 4) | 15, 0x0f);
        assert.equal(f.ledr, 18);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[2]);

        // Test XOR: a=0xA, b=0x5, op=11 => y = 0xF
        f = await sim.setInputs((0b11 << 8) | (0x5 << 4) | 0xa, 0x0f);
        assert.equal(f.ledr, 0x0f);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[0xf]);
      } finally {
        await sim.stop();
      }
      assert.equal(liveProcessGroupCount(), 0, 'No simulator process group may remain alive');
    } finally {
      await res.dispose();
    }

    // Verify temporary build directory was removed
    await assert.rejects(() => stat(buildDir));
  });

  it('Case 2: compiles & simulates a multi-module sequential circuit with parameter override (-GDIVIDER=4)', async () => {
    const clkDivFile = {
      name: 'clk_div.sv',
      content: `
        module clk_div #(
          parameter int DIV = 25_000_000
        ) (
          input  logic clk,
          input  logic rst_n,
          input  logic en,
          output logic tick
        );
          localparam int W = (DIV <= 1) ? 1 : $clog2(DIV);
          logic [W-1:0] cnt;

          always_ff @(posedge clk or negedge rst_n) begin
            if (!rst_n) begin
              cnt  <= '0;
              tick <= 1'b0;
            end else if (en) begin
              if (cnt == W'(DIV - 1)) begin
                cnt  <= '0;
                tick <= 1'b1;
              end else begin
                cnt  <= cnt + 1'b1;
                tick <= 1'b0;
              end
            end else begin
              tick <= 1'b0;
            end
          end
        endmodule
      `,
    };

    const hexDecFile = {
      name: 'hex_decoder.v', // Verilog-2001 mixed with SystemVerilog!
      content: `
        module hex_decoder (
          input  wire [3:0] bin,
          output reg  [6:0] seg
        );
          always @(*) begin
            case (bin)
              4'h0: seg = 7'b1000000;
              4'h1: seg = 7'b1111001;
              4'h2: seg = 7'b0100100;
              4'h3: seg = 7'b0110000;
              4'h4: seg = 7'b0011001;
              4'h5: seg = 7'b0010010;
              4'h6: seg = 7'b0000010;
              4'h7: seg = 7'b1111000;
              4'h8: seg = 7'b0000000;
              4'h9: seg = 7'b0010000;
              4'hA: seg = 7'b0001000;
              4'hB: seg = 7'b0000011;
              4'hC: seg = 7'b1000110;
              4'hD: seg = 7'b0100001;
              4'hE: seg = 7'b0000110;
              4'hF: seg = 7'b0001110;
            endcase
          end
        endmodule
      `,
    };

    const topFile = {
      name: 'de10_counter_top.sv',
      content: `
        module de10_counter_top #(
          parameter int DIVIDER = 25_000_000
        ) (
          input  logic       CLOCK_50,
          input  logic [1:0] SW,     // partial SW[1:0]: SW[0]=enable, SW[1]=up/down
          input  logic [3:0] KEY,    // Active-Low KEY[0] = async reset
          output logic [7:0] LEDR,   // partial LEDR[7:0]
          output logic [6:0] HEX0,
          output logic [6:0] HEX1
        );
          logic tick;
          logic [7:0] count;

          clk_div #(.DIV(DIVIDER)) u_div (
            .clk   (CLOCK_50),
            .rst_n (KEY[0]),
            .en    (SW[0]),
            .tick  (tick)
          );

          always_ff @(posedge CLOCK_50 or negedge KEY[0]) begin
            if (!KEY[0]) begin
              count <= 8'd0;
            end else if (tick) begin
              count <= SW[1] ? (count - 8'd1) : (count + 8'd1);
            end
          end

          assign LEDR = count;

          hex_decoder u_hex0 (.bin(count[3:0]), .seg(HEX0));
          hex_decoder u_hex1 (.bin(count[7:4]), .seg(HEX1));
        endmodule
      `,
    };

    // Auto-detect top module across 3 files (.sv + .v) and override DIVIDER=4
    const res = await compileDesign({
      files: [clkDivFile, hexDecFile, topFile],
      params: [{ name: 'DIVIDER', value: '4' }],
    });
    assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res, null, 2));
    assert.equal(res.top, 'de10_counter_top');
    assert.equal(res.modules.length, 3);
    const topMeta = res.modules.find((m) => m.name === 'de10_counter_top');
    assert.equal(topMeta?.params[0]?.name, 'DIVIDER');
    assert.equal(topMeta?.params[0]?.defaultDecimal, '25000000');

    try {
      const sim = await SimRunner.start({ binaryPath: res.binaryPath });
      try {
        // Assert Active-Low reset via KEY[0]=0 (pressed), SW[0]=1 (enable)
        let f = await sim.setInputs(0b01, 0b1110);
        f = await sim.step(5);
        assert.equal(f.ledr, 0, 'Counter must stay 0 while Active-Low KEY[0] is held at 0');
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[0]);
        assert.equal(f.hex[1], SEG_ACTIVE_LOW[0]);

        // Release KEY[0]=1 (KEY=0xF). With DIVIDER=4:
        //   cycles 1..4 produce tick=1 on cycle 4 -> count increments on cycle 5!
        await sim.setInputs(0b01, 0b1111);
        f = await sim.step(41); // 10 ticks processed => count == 10 (0x0A)
        assert.equal(f.ledr, 10);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[0xa]);
        assert.equal(f.hex[1], SEG_ACTIVE_LOW[0]);
        assert.equal(f.hex[2], 0x7f);

        // Switch to count-down (SW[1]=1, SW[0]=1 => SW=0b11) and step 8 cycles (2 ticks => 10 - 2 = 8)
        await sim.setInputs(0b11, 0b1111);
        f = await sim.step(8);
        assert.equal(f.ledr, 8);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[8]);

        // Hard reset returns counter to 0 while keeping SW/KEY
        f = await sim.reset();
        assert.equal(f.cycles, 0n);
        assert.equal(f.ledr, 0);

        // Eco Max-Speed mode (`freq = 0`, ~50% single-core duty cycle): advances cycles smoothly & pauses cleanly
        await sim.setFrequency(0);
        await sim.run();
        await new Promise((r) => setTimeout(r, 120));
        f = await sim.pause();
        assert.ok(f.cycles > 1000n, `Expected >1000 cycles at duty-cycled Max Speed, got ${f.cycles}`);
      } finally {
        await sim.stop();
      }
      assert.equal(liveProcessGroupCount(), 0);
    } finally {
      await res.dispose();
    }
  });

  it('Case 3: catches Verilog/SystemVerilog syntax & elaboration errors with exact file, line, and column', async () => {
    const brokenSource = [
      'module broken_demo (',
      '  input  logic [9:0] SW,',
      '  output logic [9:0] LEDR',
      ');',
      '  // Line 6 has a deliberate syntax error',
      '  assign LEDR = SW & ;',
      'endmodule',
    ].join('\n');

    const res = await compileDesign({
      files: [{ name: 'broken_demo.sv', content: brokenSource }],
    });

    assert.equal(res.ok, false);
    assert.equal(res.timedOut, false);
    assert.ok(res.diagnostics.length >= 1);

    const err = res.diagnostics.find((d) => d.severity === 'error');
    assert.ok(err, 'Expected at least one error diagnostic');
    assert.equal(err.file, 'broken_demo.sv');
    assert.equal(err.line, 6);
    assert.ok(typeof err.column === 'number' && err.column >= 1);
    assert.equal(liveProcessGroupCount(), 0);
  });

  it('Case 4: compiles Quartus-style lab circuits (2s-complement |A| = (~A)+1, internal clk1hz countdown, and randomizeInit)', async () => {
    // 4A. 2's complement absolute value with width-mismatched `S = (~A) + 1;` and unused bits
    const absLabSource = `
      module abs_2s_lab (
        input  logic [9:0] SW,
        output logic [9:0] LEDR,
        output logic [6:0] HEX0
      );
        logic [3:0] A;
        logic [3:0] S;
        logic [3:0] trunc_chk;

        assign A = SW[3:0];
        assign trunc_chk = SW[4:0]; // 5-bit slice into 4-bit signal -> WIDTHTRUNC warning
        // Deliberate width mismatch & Quartus lab idiom: (~A) + 1
        always_comb begin
          if (A[3]) S = (~A) + 1;
          else      S = A;
        end

        assign LEDR = {5'b0, trunc_chk[0], S};

        always_comb begin
          case (S)
            4'd0: HEX0 = 7'b100_0000;
            4'd1: HEX0 = 7'b111_1001;
            4'd2: HEX0 = 7'b010_0100;
            4'd3: HEX0 = 7'b011_0000;
            4'd4: HEX0 = 7'b001_1001;
            4'd5: HEX0 = 7'b001_0010;
            4'd6: HEX0 = 7'b000_0010;
            4'd7: HEX0 = 7'b111_1000;
            4'd8: HEX0 = 7'b000_0000;
            default: HEX0 = 7'b111_1111;
          endcase
        end
      endmodule
    `;

    const absRes = await compileDesign({
      files: [{ name: 'lab_file_mismatch.sv', content: absLabSource }],
    });
    assert.equal(absRes.ok, true, absRes.ok ? '' : JSON.stringify(absRes, null, 2));

    try {
      // Must preserve lint warnings (DECLFILENAME, UNUSEDSIGNAL, WIDTHTRUNC) without failing!
      const warnCodes = new Set(absRes.diagnostics.filter((d) => d.severity === 'warning').map((d) => d.code));
      assert.ok(warnCodes.has('DECLFILENAME'), `Expected DECLFILENAME warning, got: ${[...warnCodes].join(',')}`);
      assert.ok(warnCodes.has('UNUSEDSIGNAL'), `Expected UNUSEDSIGNAL warning, got: ${[...warnCodes].join(',')}`);
      assert.ok(warnCodes.has('WIDTHTRUNC'), `Expected WIDTHTRUNC warning, got: ${[...warnCodes].join(',')}`);

      const sim = await SimRunner.start({ binaryPath: absRes.binaryPath });
      try {
        // A = -5 (4'b1011 = 0xB) -> |A| = 5
        let f = await sim.setInputs(0b1011, 0x0f);
        assert.equal(f.ledr & 0x0f, 5);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[5]);

        // A = -8 (4'b1000 = 0x8) -> (~4'b1000)+1 = 4'b1000 (8)
        f = await sim.setInputs(0b1000, 0x0f);
        assert.equal(f.ledr & 0x0f, 8);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[8]);

        // A = +6 (4'b0110) -> |A| = 6
        f = await sim.setInputs(0b0110, 0x0f);
        assert.equal(f.ledr & 0x0f, 6);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[6]);
      } finally {
        await sim.stop();
      }
    } finally {
      await absRes.dispose();
    }

    // 4B. Countdown 7-seg LED using internally generated divided clock `always_ff @(posedge clk1hz or posedge RST)`
    //     + `randomizeInit: true` exposing an unreset shadow register!
    const clk1hzSource = `
      module countdown_clk1hz #(
        parameter HALF_PERIOD = 2
      ) (
        input  logic       CLOCK_50,
        input  logic [3:0] KEY,
        output logic [9:0] LEDR,
        output logic [6:0] HEX0
      );
        wire RST = ~KEY[0]; // Active-High internal reset derived from Active-Low KEY[0]
        logic [3:0] div_cnt;
        logic       clk1hz;
        logic [3:0] digit;
        logic [9:0] unreset_reg; // Intentionally NEVER reset to test randomizeInit!

        always_ff @(posedge CLOCK_50) begin
          if (KEY[1] == 1'b0) unreset_reg <= 10'd0;
        end

        // Clock divider generating internal clk1hz
        always_ff @(posedge CLOCK_50 or posedge RST) begin
          if (RST) begin
            div_cnt <= 4'd0;
            clk1hz  <= 1'b0;
          end else if (div_cnt == HALF_PERIOD - 1) begin
            div_cnt <= 4'd0;
            clk1hz  <= ~clk1hz;
          end else begin
            div_cnt <= div_cnt + 1;
          end
        end

        // Sequential block clocked by internally generated clk1hz!
        always_ff @(posedge clk1hz or posedge RST) begin
          if (RST)        digit <= 4'd9;
          else if (digit == 4'd0) digit <= 4'd9;
          else            digit <= digit - 4'd1;
        end

        assign LEDR = unreset_reg;

        always_comb begin
          case (digit)
            4'd0: HEX0 = 7'b100_0000;
            4'd1: HEX0 = 7'b111_1001;
            4'd2: HEX0 = 7'b010_0100;
            4'd3: HEX0 = 7'b011_0000;
            4'd4: HEX0 = 7'b001_1001;
            4'd5: HEX0 = 7'b001_0010;
            4'd6: HEX0 = 7'b000_0010;
            4'd7: HEX0 = 7'b111_1000;
            4'd8: HEX0 = 7'b000_0000;
            4'd9: HEX0 = 7'b001_0000;
            default: HEX0 = 7'b111_1111;
          endcase
        end
      endmodule
    `;

    const cdRes = await compileDesign({
      files: [{ name: 'countdown_clk1hz.sv', content: clk1hzSource }],
      randomizeInit: true,
    });
    assert.equal(cdRes.ok, true, cdRes.ok ? '' : JSON.stringify(cdRes, null, 2));

    try {
      const sim = await SimRunner.start({ binaryPath: cdRes.binaryPath });
      try {
        // Check randomizeInit: across power-on / resets, unreset_reg (10 bits) will almost certainly be non-zero
        let sawNonZeroUnreset = (sim.lastFrame?.ledr ?? 0) !== 0;
        for (let attempt = 0; attempt < 5 && !sawNonZeroUnreset; attempt++) {
          const rf = await sim.reset();
          if (rf.ledr !== 0) sawNonZeroUnreset = true;
        }
        assert.equal(sawNonZeroUnreset, true, 'randomizeInit=true must randomize uninitialized registers');

        // Pulse Active-Low KEY[0] = 0 (RST=1) -> digit loads 9, clk1hz=0
        let f = await sim.setInputs(0, 0b1110);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[9]);

        // Release KEY[0] = 1 (RST=0). With HALF_PERIOD=2:
        //   cycle 2: clk1hz 0->1 (posedge!) -> digit: 9 -> 8
        //   cycle 4: clk1hz 1->0
        //   cycle 6: clk1hz 0->1 (posedge!) -> digit: 8 -> 7
        await sim.setInputs(0, 0b1111);
        f = await sim.step(2);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[8]);

        f = await sim.step(4);
        assert.equal(f.hex[0], SEG_ACTIVE_LOW[7]);
      } finally {
        await sim.stop();
      }
    } finally {
      await cdRes.dispose();
    }
    assert.equal(liveProcessGroupCount(), 0);
  });
});
