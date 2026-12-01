/**
 * Built-in DE10-Standard Verilog / SystemVerilog example projects.
 * All examples follow physical DE10-Standard polarity:
 *   - SW[9:0]   : Active-High (1 = UP, 0 = DOWN)
 *   - KEY[3:0]  : Active-Low  (0 = PRESSED, 1 = RELEASED)
 *   - LEDR[9:0] : Active-High (1 = ON, 0 = OFF)
 *   - HEX0..5   : Active-Low  (0 = segment ON, 1 = segment OFF; bit[0]=a .. bit[6]=g)
 */
import type { ParamOverride, SourceFile } from '../core/types.js';

export interface ExampleProject {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly topModule: string;
  readonly files: readonly SourceFile[];
  readonly defaultParams: readonly ParamOverride[];
  readonly recommendedFreqHz: number;
}

const HEX_DECODER_SV = `// Bộ giải mã BCD/Hex sang LED 7 đoạn chuẩn DE10-Standard (Active-Low)
// Bit [0] = thanh a (trên) ... Bit [6] = thanh g (giữa)
module hex_7seg (
  input  logic [3:0] val,
  input  logic       blank,
  output logic [6:0] seg
);
  always_comb begin
    if (blank) begin
      seg = 7'b111_1111; // Tắt toàn bộ thanh (Active-Low)
    end else begin
      unique case (val)
        4'h0: seg = 7'b100_0000;
        4'h1: seg = 7'b111_1001;
        4'h2: seg = 7'b010_0100;
        4'h3: seg = 7'b011_0000;
        4'h4: seg = 7'b001_1001;
        4'h5: seg = 7'b001_0010;
        4'h6: seg = 7'b000_0010;
        4'h7: seg = 7'b111_1000;
        4'h8: seg = 7'b000_0000;
        4'h9: seg = 7'b001_0000;
        4'hA: seg = 7'b000_1000;
        4'hB: seg = 7'b000_0011;
        4'hC: seg = 7'b100_0110;
        4'hD: seg = 7'b010_0001;
        4'hE: seg = 7'b000_0110;
        4'hF: seg = 7'b000_1110;
      endcase
    end
  end
endmodule
`;

export const DE10_EXAMPLES: readonly ExampleProject[] = [
  {
    id: 'alu_abs_comb',
    title: '1. ALU Tổ hợp & Trị tuyệt đối bù 2',
    description:
      'SW[3:0] = Toán hạng A (bù 2), SW[7:4] = Toán hạng B, SW[9:8] = Phép toán (00: A+B, 01: A-B, 10: |A| bù 2, 11: A^B). Hiển thị kết quả lên LEDR và HEX0..HEX2.',
    topModule: 'de10_alu_top',
    defaultParams: [],
    recommendedFreqHz: 1000,
    files: [
      {
        name: 'de10_alu_top.sv',
        content: `// Bài mẫu 1: ALU Tổ hợp & Trị tuyệt đối bù 2 trên DE10-Standard
module de10_alu_top (
  input  logic [9:0] SW,
  input  logic [3:0] KEY,
  output logic [9:0] LEDR,
  output logic [6:0] HEX0,
  output logic [6:0] HEX1,
  output logic [6:0] HEX2
);
  logic [3:0] a, b;
  logic [1:0] op;
  logic [4:0] result;
  logic       neg_sign;

  assign a  = SW[3:0];
  assign b  = SW[7:4];
  assign op = SW[9:8];

  always_comb begin
    neg_sign = 1'b0;
    unique case (op)
      2'b00: result = {1'b0, a} + {1'b0, b};
      2'b01: begin
        result   = {1'b0, a} - {1'b0, b};
        neg_sign = result[4];
      end
      2'b10: begin
        // Trị tuyệt đối bù 2 của A (4-bit có dấu -8..+7)
        neg_sign = a[3];
        result   = a[3] ? ({1'b0, ~a} + 5'd1) : {1'b0, a};
      end
      2'b11: result = {1'b0, a ^ b};
    endcase
  end

  // Nhấn giữ KEY[0] (Active-Low = 0) để đảo sáng kiểm tra toàn bộ đèn LEDR
  assign LEDR = (~KEY[0]) ? 10'h3FF : {op, 3'b000, result};

  hex_7seg u_hex0 (.val(result[3:0]),         .blank(1'b0), .seg(HEX0));
  hex_7seg u_hex1 (.val({3'b000, result[4]}), .blank(1'b0), .seg(HEX1));
  // HEX2 hiển thị dấu trừ '-' (chỉ bật thanh g -> 7'b011_1111) khi âm
  assign HEX2 = neg_sign ? 7'b011_1111 : 7'b111_1111;
endmodule
`,
      },
      { name: 'hex_7seg.sv', content: HEX_DECODER_SV },
    ],
  },
  {
    id: 'counter_7seg_1hz',
    title: '2. Bộ đếm BCD 6 số 1Hz (Đa Module + Parameter)',
    description:
      'Bộ đếm thập phân 000000..999999 trên 6 LED 7 đoạn HEX5..HEX0. KEY[0] (Active-Low) = Reset, KEY[1] = Xóa nhanh, SW[0] = Cho phép đếm, SW[1] = Đếm lùi. Hỗ trợ ghi đè parameter DIVIDER khi mô phỏng.',
    topModule: 'de10_counter_1hz',
    defaultParams: [{ name: 'DIVIDER', value: '10' }],
    recommendedFreqHz: 1000,
    files: [
      {
        name: 'clk_prescaler.sv',
        content: `// Bộ chia tần số có tham số hóa chuẩn công nghiệp
module clk_prescaler #(
  parameter int DIVIDER = 50_000_000
) (
  input  logic clk,
  input  logic rst_n,
  input  logic en,
  output logic pulse_out
);
  localparam int W = (DIVIDER <= 1) ? 1 : $clog2(DIVIDER);
  logic [W-1:0] cnt;

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
      cnt       <= '0;
      pulse_out <= 1'b0;
    end else if (en) begin
      if (DIVIDER <= 1 || cnt == W'(DIVIDER - 1)) begin
        cnt       <= '0;
        pulse_out <= 1'b1;
      end else begin
        cnt       <= cnt + 1'b1;
        pulse_out <= 1'b0;
      end
    end else begin
      pulse_out <= 1'b0;
    end
  end
endmodule
`,
      },
      { name: 'hex_7seg.sv', content: HEX_DECODER_SV },
      {
        name: 'de10_counter_1hz.sv',
        content: `// Bài mẫu 2: Bộ đếm BCD 6 chữ số trên HEX5..HEX0
module de10_counter_1hz #(
  parameter int DIVIDER = 50_000_000
) (
  input  logic       CLOCK_50,
  input  logic [9:0] SW,
  input  logic [3:0] KEY,
  output logic [9:0] LEDR,
  output logic [6:0] HEX0,
  output logic [6:0] HEX1,
  output logic [6:0] HEX2,
  output logic [6:0] HEX3,
  output logic [6:0] HEX4,
  output logic [6:0] HEX5
);
  wire rst_n = KEY[0]; // Active-Low
  wire clr_n = KEY[1]; // Active-Low synchronous clear
  wire en    = SW[0];  // 1 = chạy, 0 = dừng
  wire down  = SW[1];  // 0 = đếm tiến, 1 = đếm lùi

  logic tick_1hz;
  logic [3:0] d [0:5];

  clk_prescaler #(.DIVIDER(DIVIDER)) u_div (
    .clk       (CLOCK_50),
    .rst_n     (rst_n),
    .en        (en),
    .pulse_out (tick_1hz)
  );

  always_ff @(posedge CLOCK_50 or negedge rst_n) begin
    if (!rst_n) begin
      for (int i = 0; i < 6; i++) d[i] <= 4'd0;
    end else if (!clr_n) begin
      for (int i = 0; i < 6; i++) d[i] <= 4'd0;
    end else if (tick_1hz) begin
      if (!down) begin
        // Đếm tiến BCD 6 chữ số
        if (d[0] < 4'd9) d[0] <= d[0] + 4'd1;
        else begin
          d[0] <= 4'd0;
          if (d[1] < 4'd9) d[1] <= d[1] + 4'd1;
          else begin
            d[1] <= 4'd0;
            if (d[2] < 4'd9) d[2] <= d[2] + 4'd1;
            else begin
              d[2] <= 4'd0;
              if (d[3] < 4'd9) d[3] <= d[3] + 4'd1;
              else begin
                d[3] <= 4'd0;
                if (d[4] < 4'd9) d[4] <= d[4] + 4'd1;
                else begin
                  d[4] <= 4'd0;
                  d[5] <= (d[5] < 4'd9) ? (d[5] + 4'd1) : 4'd0;
                end
              end
            end
          end
        end
      end else begin
        // Đếm lùi BCD 6 chữ số
        if (d[0] > 4'd0) d[0] <= d[0] - 4'd1;
        else begin
          d[0] <= 4'd9;
          if (d[1] > 4'd0) d[1] <= d[1] - 4'd1;
          else begin
            d[1] <= 4'd9;
            if (d[2] > 4'd0) d[2] <= d[2] - 4'd1;
            else begin
              d[2] <= 4'd9;
              if (d[3] > 4'd0) d[3] <= d[3] - 4'd1;
              else begin
                d[3] <= 4'd9;
                if (d[4] > 4'd0) d[4] <= d[4] - 4'd1;
                else begin
                  d[4] <= 4'd9;
                  d[5] <= (d[5] > 4'd0) ? (d[5] - 4'd1) : 4'd9;
                end
              end
            end
          end
        end
      end
    end
  end

  assign LEDR = {down, en, d[1], d[0]};

  hex_7seg u0 (.val(d[0]), .blank(1'b0), .seg(HEX0));
  hex_7seg u1 (.val(d[1]), .blank(1'b0), .seg(HEX1));
  hex_7seg u2 (.val(d[2]), .blank(1'b0), .seg(HEX2));
  hex_7seg u3 (.val(d[3]), .blank(1'b0), .seg(HEX3));
  hex_7seg u4 (.val(d[4]), .blank(1'b0), .seg(HEX4));
  hex_7seg u5 (.val(d[5]), .blank(1'b0), .seg(HEX5));
endmodule
`,
      },
    ],
  },
  {
    id: 'traffic_fsm',
    title: '3. Máy trạng thái FSM Đèn giao thông Ngã tư',
    description:
      'FSM điều khiển đèn giao thông 2 hướng Bắc-Nam (LEDR[2:0]) & Đông-Tây (LEDR[5:3]) kèm đồng hồ đếm ngược trên HEX1..HEX0. KEY[0] = Reset, KEY[1] = Xin đường ưu tiên, SW[0] = Chế độ ban đêm nhấp nháy đèn vàng.',
    topModule: 'de10_traffic_fsm',
    defaultParams: [{ name: 'TICKS_PER_SEC', value: '10' }],
    recommendedFreqHz: 10,
    files: [
      { name: 'hex_7seg.sv', content: HEX_DECODER_SV },
      {
        name: 'de10_traffic_fsm.sv',
        content: `// Bài mẫu 3: Máy trạng thái hữu hạn (FSM) điều khiển giao thông
module de10_traffic_fsm #(
  parameter int TICKS_PER_SEC = 50_000_000
) (
  input  logic       CLOCK_50,
  input  logic [9:0] SW,
  input  logic [3:0] KEY,
  output logic [9:0] LEDR,
  output logic [6:0] HEX0,
  output logic [6:0] HEX1,
  output logic [6:0] HEX5
);
  typedef enum logic [2:0] {
    S_NS_GREEN  = 3'd0,
    S_NS_YELLOW = 3'd1,
    S_EW_GREEN  = 3'd2,
    S_EW_YELLOW = 3'd3,
    S_NIGHT     = 3'd4
  } state_t;

  state_t state;
  wire rst_n     = KEY[0];  // Active-Low Reset
  wire ped_req   = ~KEY[1]; // Nhấn KEY[1] để rút ngắn pha xanh còn <= 2s
  wire night_sw  = SW[0];   // Gạt SW[0] lên 1: chế độ nhấp nháy đèn vàng ban đêm

  localparam int W = (TICKS_PER_SEC <= 1) ? 1 : $clog2(TICKS_PER_SEC);
  logic [W-1:0] sub_cnt;
  logic         sec_tick;
  logic         blink;
  logic [3:0]   sec_left;

  always_ff @(posedge CLOCK_50 or negedge rst_n) begin
    if (!rst_n) begin
      sub_cnt  <= '0;
      sec_tick <= 1'b0;
      blink    <= 1'b0;
    end else if (TICKS_PER_SEC <= 1 || sub_cnt == W'(TICKS_PER_SEC - 1)) begin
      sub_cnt  <= '0;
      sec_tick <= 1'b1;
      blink    <= ~blink;
    end else begin
      sub_cnt  <= sub_cnt + 1'b1;
      sec_tick <= 1'b0;
    end
  end

  always_ff @(posedge CLOCK_50 or negedge rst_n) begin
    if (!rst_n) begin
      state    <= S_NS_GREEN;
      sec_left <= 4'd6;
    end else if (night_sw) begin
      state    <= S_NIGHT;
      sec_left <= 4'd0;
    end else if (state == S_NIGHT) begin
      state    <= S_NS_GREEN;
      sec_left <= 4'd6;
    end else if (ped_req && (state == S_NS_GREEN || state == S_EW_GREEN) && sec_left > 4'd2) begin
      sec_left <= 4'd2;
    end else if (sec_tick) begin
      if (sec_left > 4'd1) begin
        sec_left <= sec_left - 4'd1;
      end else begin
        unique case (state)
          S_NS_GREEN:  begin state <= S_NS_YELLOW; sec_left <= 4'd2; end
          S_NS_YELLOW: begin state <= S_EW_GREEN;  sec_left <= 4'd6; end
          S_EW_GREEN:  begin state <= S_EW_YELLOW; sec_left <= 4'd2; end
          default:     begin state <= S_NS_GREEN;  sec_left <= 4'd6; end
        endcase
      end
    end
  end

  // LEDR[2:0] = Bắc-Nam {Đỏ, Vàng, Xanh}; LEDR[5:3] = Đông-Tây {Đỏ, Vàng, Xanh}
  logic [2:0] ns_ryg, ew_ryg;
  always_comb begin
    unique case (state)
      S_NS_GREEN:  begin ns_ryg = 3'b001; ew_ryg = 3'b100; end
      S_NS_YELLOW: begin ns_ryg = 3'b010; ew_ryg = 3'b100; end
      S_EW_GREEN:  begin ns_ryg = 3'b100; ew_ryg = 3'b001; end
      S_EW_YELLOW: begin ns_ryg = 3'b100; ew_ryg = 3'b010; end
      default:     begin ns_ryg = {1'b0, blink, 1'b0}; ew_ryg = {1'b0, blink, 1'b0}; end
    endcase
  end

  assign LEDR = {1'b0, state, ew_ryg, ns_ryg};

  hex_7seg u_hex0 (.val(sec_left % 4'd10), .blank(night_sw), .seg(HEX0));
  hex_7seg u_hex1 (.val(sec_left / 4'd10), .blank(night_sw), .seg(HEX1));
  hex_7seg u_hex5 (.val({1'b0, state}),    .blank(1'b0),     .seg(HEX5));
endmodule
`,
      },
    ],
  },
];
