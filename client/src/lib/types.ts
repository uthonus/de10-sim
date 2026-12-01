/**
 * Strict frontend types matching the Fastify backend contracts (`server/src/core/types.ts`).
 * Zero `any` allowed.
 */

export interface SourceFile {
  readonly name: string;
  readonly content: string;
}

export type Severity = 'error' | 'warning' | 'info';

export interface Diagnostic {
  readonly severity: Severity;
  readonly code: string | null;
  readonly file: string | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly endColumn: number | null;
  readonly message: string;
  readonly detail: string;
}

export type PortDirection = 'input' | 'output' | 'inout';

export interface ModelPort {
  readonly name: string;
  readonly direction: PortDirection;
  readonly width: number;
  readonly msb: number;
  readonly lsb: number;
  readonly storage: 'C' | 'S' | 'I' | 'Q' | 'W';
}

export interface ModuleParam {
  readonly name: string;
  readonly defaultValue: string | null;
  readonly defaultDecimal: string | null;
}

export interface AstPort {
  readonly name: string;
  readonly direction: PortDirection;
  readonly width: number | null;
}

export interface ModuleInfo {
  readonly name: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly params: readonly ModuleParam[];
  readonly ports: readonly AstPort[];
  readonly isTopCandidate: boolean;
}

export type BoardInput = 'CLOCK_50' | 'SW' | 'KEY';
export type BoardOutput = 'LEDR' | 'HEX0' | 'HEX1' | 'HEX2' | 'HEX3' | 'HEX4' | 'HEX5';

export interface InputBinding {
  readonly port: string;
  readonly source: BoardInput;
  readonly lsb: number;
}

export interface OutputBinding {
  readonly port: string;
  readonly target: BoardOutput;
  readonly lsb: number;
}

export interface ConstantBinding {
  readonly port: string;
  readonly value: number;
}

export interface PinMap {
  readonly inputs: readonly InputBinding[];
  readonly outputs: readonly OutputBinding[];
  readonly constants: readonly ConstantBinding[];
}

export interface ParamOverride {
  readonly name: string;
  readonly value: string;
}

export interface ExampleProject {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly topModule: string;
  readonly files: readonly SourceFile[];
  readonly defaultParams: readonly ParamOverride[];
  readonly recommendedFreqHz: number;
}

export interface CompileTimings {
  readonly validateMs: number;
  readonly discoverMs: number;
  readonly verilateMs: number;
  readonly cxxMs: number;
  readonly totalMs: number;
  readonly runtimeCacheHit: boolean;
}

export interface ApiCompileSuccess {
  readonly ok: true;
  readonly sessionId: string;
  readonly topModule: string;
  readonly modules: readonly ModuleInfo[];
  readonly ports: readonly ModelPort[];
  readonly pinMap: PinMap;
  readonly diagnostics: readonly Diagnostic[];
  readonly timings: CompileTimings;
}

export interface ApiCompileFailure {
  readonly ok: false;
  readonly code?: 'RATE_LIMITED' | 'SERVER_BUSY' | 'CAPACITY_FULL' | string;
  readonly retryAfterSec?: number;
  readonly stage?: string;
  readonly timedOut?: boolean;
  readonly error?: string;
  readonly diagnostics?: readonly Diagnostic[];
  readonly modules?: readonly ModuleInfo[];
}

export type ApiCompileResponse = ApiCompileSuccess | ApiCompileFailure;

export type WsConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
export type SimLifecycleState = 'idle' | 'ready' | 'running' | 'paused' | 'finished' | 'stopped' | 'error';

export interface ConsoleEntry {
  readonly id: number;
  readonly timestamp: number;
  readonly line: string;
}
