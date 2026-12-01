/**
 * Safe `localStorage` persistence for user workspace (files, active tab,
 * top-module lock, parameter overrides, pin overrides, and clock settings).
 */
import type { ParamOverride, PinMap, SourceFile } from './types.js';

const STORAGE_KEY = 'de10_sim_workspace_v1';

export interface SavedWorkspace {
  readonly files: readonly SourceFile[];
  readonly activeFile: string;
  readonly manualTopModule: string | null;
  readonly paramOverrides: readonly ParamOverride[];
  readonly customPinMap: PinMap | null;
  readonly clockHz: number;
  readonly randomizeInit: boolean;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function loadSavedWorkspace(): SavedWorkspace | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isObj(parsed) || !Array.isArray(parsed['files']) || parsed['files'].length === 0) {
      return null;
    }

    const files: SourceFile[] = [];
    for (const f of parsed['files']) {
      if (!isObj(f) || typeof f['name'] !== 'string' || typeof f['content'] !== 'string') {
        return null;
      }
      files.push({ name: f['name'], content: f['content'] });
    }

    const activeFile =
      typeof parsed['activeFile'] === 'string' && files.some((f) => f.name === parsed['activeFile'])
        ? parsed['activeFile']
        : (files[0]?.name ?? 'top.sv');

    const manualTopModule =
      typeof parsed['manualTopModule'] === 'string' && parsed['manualTopModule'].length > 0
        ? parsed['manualTopModule']
        : null;

    const paramOverrides: ParamOverride[] = [];
    if (Array.isArray(parsed['paramOverrides'])) {
      for (const p of parsed['paramOverrides']) {
        if (isObj(p) && typeof p['name'] === 'string' && typeof p['value'] === 'string') {
          paramOverrides.push({ name: p['name'], value: p['value'] });
        }
      }
    }

    let customPinMap: PinMap | null = null;
    if (isObj(parsed['customPinMap'])) {
      const pm = parsed['customPinMap'];
      if (Array.isArray(pm['inputs']) && Array.isArray(pm['outputs']) && Array.isArray(pm['constants'])) {
        customPinMap = pm as unknown as PinMap;
      }
    }

    const clockHz = typeof parsed['clockHz'] === 'number' && Number.isFinite(parsed['clockHz']) ? parsed['clockHz'] : 1000;
    const randomizeInit = parsed['randomizeInit'] === true;

    return {
      files,
      activeFile,
      manualTopModule,
      paramOverrides,
      customPinMap,
      clockHz,
      randomizeInit,
    };
  } catch {
    return null;
  }
}

export function saveWorkspace(ws: SavedWorkspace): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(ws));
  } catch {
    /* ignore quota errors */
  }
}

export function clearSavedWorkspace(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
