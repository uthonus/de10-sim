/**
 * Hardened Fastify HTTP + Binary WebSocket Server Factory.
 * Strict TypeScript (`noImplicitAny: true`), zero `any`.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';

import { compileDesign } from '../core/compiler.js';
import { loadEngineConfig, type EngineConfig } from '../core/config.js';
import { isBoardInput, isBoardOutput } from '../core/pinmap.js';
import { liveProcessGroupCount } from '../core/proc.js';
import type {
  BoardInput,
  BoardOutput,
  ConstantBinding,
  InputBinding,
  OutputBinding,
  ParamOverride,
  PinMap,
  SourceFile,
} from '../core/types.js';
import { discoverProject } from './discover-only.js';
import { DE10_EXAMPLES } from './examples.js';
import { SlidingWindowRateLimiter } from './rate-limiter.js';
import { CapacityError, SessionManager, type SessionManagerOptions } from './session-manager.js';
import { attachSimWebSocket } from './ws-sim.js';

export interface BuildServerOptions {
  readonly logger?: boolean;
  readonly engineOverrides?: Partial<EngineConfig>;
  readonly sessionOptions?: SessionManagerOptions;
  readonly allowedOrigins?: readonly string[];
  /** Directory containing built frontend (`client/dist`). Auto-detected if omitted; pass `null` to disable. */
  readonly staticDir?: string | null;
}

export interface ServerBundle {
  readonly app: FastifyInstance;
  readonly sessions: SessionManager;
  readonly engine: EngineConfig;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseSourceFiles(raw: unknown): SourceFile[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SourceFile[] = [];
  for (const item of raw) {
    if (!isObj(item) || typeof item['name'] !== 'string' || typeof item['content'] !== 'string') {
      return null;
    }
    out.push({ name: item['name'], content: item['content'] });
  }
  return out;
}

function parseParamOverrides(raw: unknown): ParamOverride[] | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    const out: ParamOverride[] = [];
    for (const item of raw) {
      if (!isObj(item) || typeof item['name'] !== 'string') return null;
      const v = item['value'];
      if (typeof v !== 'string' && typeof v !== 'number') return null;
      out.push({ name: item['name'], value: String(v) });
    }
    return out;
  }
  if (isObj(raw)) {
    const out: ParamOverride[] = [];
    for (const [name, v] of Object.entries(raw)) {
      if (typeof v !== 'string' && typeof v !== 'number') return null;
      out.push({ name, value: String(v) });
    }
    return out;
  }
  return null;
}

function parsePinOverrides(raw: unknown): PinMap | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (!isObj(raw)) return null;

  if (Array.isArray(raw['inputs']) || Array.isArray(raw['outputs'])) {
    const inputs: InputBinding[] = [];
    const outputs: OutputBinding[] = [];
    const constants: ConstantBinding[] = [];

    if (Array.isArray(raw['inputs'])) {
      for (const b of raw['inputs']) {
        if (!isObj(b) || typeof b['port'] !== 'string' || typeof b['source'] !== 'string' || !isBoardInput(b['source'])) {
          return null;
        }
        const lsb = typeof b['lsb'] === 'number' ? b['lsb'] : 0;
        inputs.push({ port: b['port'], source: b['source'] as BoardInput, lsb });
      }
    }
    if (Array.isArray(raw['outputs'])) {
      for (const b of raw['outputs']) {
        if (!isObj(b) || typeof b['port'] !== 'string' || typeof b['target'] !== 'string' || !isBoardOutput(b['target'])) {
          return null;
        }
        const lsb = typeof b['lsb'] === 'number' ? b['lsb'] : 0;
        outputs.push({ port: b['port'], target: b['target'] as BoardOutput, lsb });
      }
    }
    if (Array.isArray(raw['constants'])) {
      for (const c of raw['constants']) {
        if (!isObj(c) || typeof c['port'] !== 'string' || typeof c['value'] !== 'number') {
          return null;
        }
        constants.push({ port: c['port'], value: c['value'] });
      }
    }
    return { inputs, outputs, constants };
  }

  const inputs: InputBinding[] = [];
  const outputs: OutputBinding[] = [];
  for (const [port, signal] of Object.entries(raw)) {
    if (signal === null || signal === '') continue;
    if (typeof signal !== 'string') return null;
    if (isBoardInput(signal)) {
      inputs.push({ port, source: signal, lsb: 0 });
    } else if (isBoardOutput(signal)) {
      outputs.push({ port, target: signal, lsb: 0 });
    } else {
      return null;
    }
  }
  return { inputs, outputs, constants: [] };
}

export async function buildServer(opts: BuildServerOptions = {}): Promise<ServerBundle> {
  const engine = await loadEngineConfig(opts.engineOverrides);
  const sessions = new SessionManager({
    maxActiveSessions: engine.maxActiveSessions,
    maxSessionsPerIp: engine.maxSessionsPerIp,
    idleTimeoutMs: engine.sessionIdleTimeoutMs,
    ...opts.sessionOptions,
  });

  const compileLimiter = new SlidingWindowRateLimiter(engine.compileRateLimitPerMin, 60_000);
  const discoverLimiter = new SlidingWindowRateLimiter(engine.discoverRateLimitPerMin, 60_000);

  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy: true,
    bodyLimit: 512 * 1024, // 512 KiB max HTTP request payload
  });

  const envOrigins = (process.env['CORS_ORIGINS'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const defaultOrigins = new Set<string>([
    'http://localhost:3001',
    'http://127.0.0.1:3001',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:4173',
    'http://127.0.0.1:4173',
    ...envOrigins,
    ...(opts.allowedOrigins ?? []),
  ]);

  await app.register(cors, {
    hook: 'preHandler',
    delegator: (req, callback) => {
      const reqHost = req.headers.host;
      callback(null, {
        methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        origin: (origin, cb) => {
          if (!origin || defaultOrigins.has(origin)) {
            cb(null, true);
            return;
          }
          // Allow same-host origin when deployed behind Railway / Fly.io / Cloudflare Tunnel
          try {
            if (reqHost && new URL(origin).host === reqHost) {
              cb(null, true);
              return;
            }
          } catch {
            /* malformed origin */
          }
          cb(null, false);
        },
      });
    },
  });

  await app.register(websocket, {
    options: {
      maxPayload: 64 * 1024,
    },
  });

  app.addHook('onClose', async () => {
    compileLimiter.dispose();
    discoverLimiter.dispose();
    await sessions.shutdown();
  });

  // ---- GET /api/health ----------------------------------------------------
  app.get('/api/health', async () => {
    return {
      ok: true,
      verilatorVersion: engine.verilatorVersion,
      activeSessions: sessions.activeRunnerCount,
      maxActiveSessions: sessions.maxActiveSessions,
      storedSessions: sessions.totalSessions,
      liveProcessGroups: liveProcessGroupCount(),
      rssBytes: process.memoryUsage().rss,
      uptimeSec: Math.round(process.uptime()),
    };
  });

  // ---- GET /api/examples --------------------------------------------------
  app.get('/api/examples', async () => {
    return {
      ok: true,
      examples: DE10_EXAMPLES,
    };
  });

  // ---- POST /api/discover (30 req/min/IP) ---------------------------------
  app.post('/api/discover', async (request, reply) => {
    const rl = discoverLimiter.consume(request.ip);
    if (!rl.allowed) {
      reply.header('Retry-After', String(rl.retryAfterSec));
      return reply.code(429).send({
        ok: false,
        code: 'RATE_LIMITED',
        error: `Bạn gửi yêu cầu phân tích quá nhanh, vui lòng thử lại sau ${rl.retryAfterSec} giây.`,
        retryAfterSec: rl.retryAfterSec,
      });
    }

    if (!isObj(request.body)) {
      return reply.code(400).send({ ok: false, error: 'JSON object body required.' });
    }
    const files = parseSourceFiles(request.body['files']);
    if (!files) {
      return reply.code(400).send({ ok: false, error: '`files` must be an array of { name, content }.' });
    }
    const rawTop = request.body['topModule'] ?? request.body['top'];
    if (rawTop !== undefined && typeof rawTop !== 'string') {
      return reply.code(400).send({ ok: false, error: '`topModule` must be a string.' });
    }
    const vAsSv = request.body['vAsSystemVerilog'] === true;

    const result = await discoverProject(
      {
        files,
        ...(typeof rawTop === 'string' && rawTop.length > 0 ? { topModule: rawTop } : {}),
        vAsSystemVerilog: vAsSv,
      },
      opts.engineOverrides,
    );
    return reply.code(result.ok ? 200 : 422).send(result);
  });

  // ---- POST /api/compile (10 req/min/IP + 503 Overload Protection) --------
  app.post('/api/compile', async (request, reply) => {
    const clientIp = request.ip;
    const rl = compileLimiter.consume(clientIp);
    if (!rl.allowed) {
      reply.header('Retry-After', String(rl.retryAfterSec));
      return reply.code(429).send({
        ok: false,
        code: 'RATE_LIMITED',
        error: `Bạn biên dịch quá nhanh, vui lòng thử lại sau ${rl.retryAfterSec} giây.`,
        retryAfterSec: rl.retryAfterSec,
      });
    }

    if (!sessions.canAcceptCompileForIp(clientIp)) {
      return reply.code(503).send({
        ok: false,
        code: 'CAPACITY_FULL',
        error: `Máy chủ hiện đã đầy (${sessions.maxActiveSessions} phiên đang chạy). Vui lòng thử lại sau ít phút.`,
      });
    }

    if (!isObj(request.body)) {
      return reply.code(400).send({ ok: false, error: 'JSON object body required.' });
    }
    const files = parseSourceFiles(request.body['files']);
    if (!files) {
      return reply.code(400).send({ ok: false, error: '`files` must be an array of { name, content }.' });
    }

    const rawTop = request.body['topModule'] ?? request.body['top'];
    if (rawTop !== undefined && rawTop !== null && typeof rawTop !== 'string') {
      return reply.code(400).send({ ok: false, error: '`topModule` must be a string.' });
    }

    const params = parseParamOverrides(request.body['parameters'] ?? request.body['params']);
    if (params === null) {
      return reply.code(400).send({ ok: false, error: 'Invalid `parameters` format.' });
    }

    const pinMap = parsePinOverrides(request.body['pinOverrides'] ?? request.body['pinMap']);
    if (pinMap === null) {
      return reply.code(400).send({ ok: false, error: 'Invalid `pinOverrides` format.' });
    }

    const randomizeInit = request.body['randomizeInit'] === true;
    const vAsSystemVerilog = request.body['vAsSystemVerilog'] === true;

    const compiled = await compileDesign(
      {
        files,
        ...(typeof rawTop === 'string' && rawTop.length > 0 ? { top: rawTop } : {}),
        ...(params !== undefined ? { params } : {}),
        ...(pinMap !== undefined ? { pinMap } : {}),
        randomizeInit,
        vAsSystemVerilog,
      },
      opts.engineOverrides,
    );

    if (!compiled.ok) {
      if (compiled.stage === 'overload') {
        return reply.code(503).send({
          ok: false,
          code: 'SERVER_BUSY',
          stage: 'overload',
          error:
            compiled.diagnostics[0]?.message ??
            'Máy chủ đang bận biên dịch nhiều yêu cầu cùng lúc, vui lòng thử lại sau vài giây.',
          diagnostics: compiled.diagnostics,
        });
      }
      return reply.code(422).send({
        ok: false,
        stage: compiled.stage,
        timedOut: compiled.timedOut,
        diagnostics: compiled.diagnostics,
        modules: compiled.modules,
      });
    }

    try {
      const sessionId = await sessions.register(compiled, clientIp);
      return reply.code(200).send({
        ok: true,
        sessionId,
        topModule: compiled.top,
        modules: compiled.modules,
        ports: compiled.ports,
        pinMap: compiled.pinMap,
        diagnostics: compiled.diagnostics,
        timings: compiled.timings,
      });
    } catch (err: unknown) {
      if (err instanceof CapacityError) {
        return reply.code(503).send({
          ok: false,
          code: 'CAPACITY_FULL',
          error: err.message,
        });
      }
      throw err;
    }
  });

  // ---- DELETE /api/sessions/:sessionId ------------------------------------
  app.delete<{ Params: { sessionId: string } }>('/api/sessions/:sessionId', async (request) => {
    await sessions.disposeSession(request.params.sessionId);
    return { ok: true };
  });

  // ---- GET /ws/sim (Binary + JSON WebSocket) ------------------------------
  app.get<{ Querystring: { sessionId?: string } }>('/ws/sim', { websocket: true }, (socket, request) => {
    const initialSessionId = typeof request.query.sessionId === 'string' ? request.query.sessionId : undefined;
    attachSimWebSocket(socket, sessions, initialSessionId);
  });

  // ---- Production Static Frontend (`client/dist`) -------------------------
  if (opts.staticDir !== null) {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const candidateDir = opts.staticDir ?? path.resolve(moduleDir, '../../../client/dist');
    const hasIndex = await stat(path.join(candidateDir, 'index.html'))
      .then((s) => s.isFile())
      .catch(() => false);

    if (hasIndex) {
      await app.register(fastifyStatic, {
        root: candidateDir,
        prefix: '/',
      });

      app.setNotFoundHandler((request, reply) => {
        if (request.url.startsWith('/api/') || request.url.startsWith('/ws/')) {
          return reply.code(404).send({ ok: false, error: 'Not found' });
        }
        return reply.sendFile('index.html');
      });
    }
  }

  return { app, sessions, engine };
}
