/**
 * Shared types for the DE10-Standard simulation core.
 * Everything that crosses a module boundary is declared here so the
 * server (phase 2) and the frontend (phase 3) can reuse the same contracts.
 */

/** A user-supplied source file (HDL or include/data file). */
export interface SourceFile {
  /** Bare file name, e.g. "top.sv". Validated against a strict whitelist. */
  readonly name: string;
  readonly content: string;
}

export type Severity = 'error' | 'warning' | 'info';

/** A single diagnostic, already mapped back to the user's file names. */
export interface Diagnostic {
  readonly severity: Severity;
  /** Verilator warning/error code, e.g. "WIDTHEXPAND", or "CXX" / "SECURITY" / "INTERNAL". */
  readonly code: string | null;
  /** User file name (e.g. "top.sv") or null when the message is global. */
  readonly file: string | null;
  /** 1-based line, or null. */
  readonly line: number | null;
  /** 1-based column, or null. */
  readonly column: number | null;
  /** 1-based end column (from Verilator's caret underline) when known. */
  readonly endColumn: number | null;
  readonly message: string;
  /** Extra context lines printed by the tool (notes, source excerpt). */
  readonly detail: string;
}

export type PortDirection = 'input' | 'output' | 'inout';

/** A top-level port as exposed by the Verilated C++ model (V<prefix>.h). */
export interface ModelPort {
  readonly name: string;
  readonly direction: PortDirection;
  readonly width: number;
  readonly msb: number;
  readonly lsb: number;
  /** Verilator storage class: 8/16/32/64 bit scalar or W (wide, >64 bits). */
  readonly storage: 'C' | 'S' | 'I' | 'Q' | 'W';
}

/** A parameter of a module discovered from Verilator's JSON AST. */
export interface ModuleParam {
  readonly name: string;
  /** Default value as printed by Verilator (e.g. "32'sh17d7840") or null if not constant. */
  readonly defaultValue: string | null;
  /** Default value as a decimal string when it is a plain integer constant. */
  readonly defaultDecimal: string | null;
}

/** A port as seen in the (pre-build) AST, used for top-module scoring / previews. */
export interface AstPort {
  readonly name: string;
  readonly direction: PortDirection;
  /** null when the data type is not a simple packed vector. */
  readonly width: number | null;
}

export interface ModuleInfo {
  /** Original (source) module name. */
  readonly name: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly params: readonly ModuleParam[];
  readonly ports: readonly AstPort[];
  /** True when no other module instantiates this module. */
  readonly isTopCandidate: boolean;
}

/* ------------------------------------------------------------------ */
/* DE10-Standard board signals                                          */
/* ------------------------------------------------------------------ */

export const BOARD_INPUTS = ['CLOCK_50', 'SW', 'KEY'] as const;
export type BoardInput = (typeof BOARD_INPUTS)[number];

export const BOARD_OUTPUTS = ['LEDR', 'HEX0', 'HEX1', 'HEX2', 'HEX3', 'HEX4', 'HEX5'] as const;
export type BoardOutput = (typeof BOARD_OUTPUTS)[number];

/** Physical width of each board signal. */
export const BOARD_WIDTH: Readonly<Record<BoardInput | BoardOutput, number>> = {
  CLOCK_50: 1,
  SW: 10,
  KEY: 4,
  LEDR: 10,
  HEX0: 7,
  HEX1: 7,
  HEX2: 7,
  HEX3: 7,
  HEX4: 7,
  HEX5: 7,
};

/**
 * Value a board output shows when no port drives it.
 * LEDR is active-high (0 = off); HEXn is active-low (1 = segment off).
 */
export const BOARD_OUTPUT_IDLE: Readonly<Record<BoardOutput, number>> = {
  LEDR: 0x000,
  HEX0: 0x7f,
  HEX1: 0x7f,
  HEX2: 0x7f,
  HEX3: 0x7f,
  HEX4: 0x7f,
  HEX5: 0x7f,
};

/** Drives a model input port from (a slice of) a board input. */
export interface InputBinding {
  readonly port: string;
  readonly source: BoardInput;
  /** Port bit 0 receives board bit `lsb`. */
  readonly lsb: number;
}

/** Drives (a slice of) a board output from a model output port. */
export interface OutputBinding {
  readonly port: string;
  readonly target: BoardOutput;
  /** Port bit 0 drives board bit `lsb`. */
  readonly lsb: number;
}

/** Ties a model input port to a constant (used for unbound inputs). */
export interface ConstantBinding {
  readonly port: string;
  readonly value: number;
}

export interface PinMap {
  readonly inputs: readonly InputBinding[];
  readonly outputs: readonly OutputBinding[];
  readonly constants: readonly ConstantBinding[];
}

/* ------------------------------------------------------------------ */
/* Compile API                                                          */
/* ------------------------------------------------------------------ */

export interface ParamOverride {
  readonly name: string;
  /** Integer literal: decimal (e.g. "5", "-3") or sized/based Verilog literal (e.g. "32'd5", "'h1F"). */
  readonly value: string;
}

export interface CompileRequest {
  readonly files: readonly SourceFile[];
  /** Explicit top module; auto-detected when omitted. */
  readonly top?: string;
  readonly params?: readonly ParamOverride[];
  /** Manual pin map; auto-bound when omitted. Missing ports are ignored with a warning. */
  readonly pinMap?: PinMap;
  /** Treat *.v files as SystemVerilog instead of Verilog-2001. Default false. */
  readonly vAsSystemVerilog?: boolean;
  /**
   * When true, passes `--x-initial unique` and `--x-assign unique` (plus random runtime seed)
   * so uninitialized registers start with random bits, catching missing-reset bugs.
   */
  readonly randomizeInit?: boolean;
}

export interface CompileTimings {
  readonly validateMs: number;
  readonly discoverMs: number;
  readonly verilateMs: number;
  readonly cxxMs: number;
  readonly totalMs: number;
  readonly runtimeCacheHit: boolean;
}

export interface CompileSuccess {
  readonly ok: true;
  readonly top: string;
  readonly modules: readonly ModuleInfo[];
  readonly ports: readonly ModelPort[];
  readonly pinMap: PinMap;
  readonly diagnostics: readonly Diagnostic[];
  /** Absolute path to the simulation executable. */
  readonly binaryPath: string;
  /** Build directory owned by this result; removed by dispose(). */
  readonly buildDir: string;
  readonly timings: CompileTimings;
  /** Removes the build directory. Idempotent. */
  dispose(): Promise<void>;
}

export type CompileStage = 'validate' | 'overload' | 'discover' | 'verilate' | 'harness' | 'cxx' | 'internal';

export interface CompileFailure {
  readonly ok: false;
  readonly stage: CompileStage;
  readonly timedOut: boolean;
  readonly diagnostics: readonly Diagnostic[];
  /** Populated when discovery succeeded before the failure. */
  readonly modules: readonly ModuleInfo[];
  readonly log: string;
}

export type CompileResult = CompileSuccess | CompileFailure;
