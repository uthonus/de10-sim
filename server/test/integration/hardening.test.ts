/**
 * Phase 5 Public-Deployment Hardening Integration Tests:
 *   1. Per-IP Sliding-Window Rate Limit (`429` + `retryAfterSec` + `trustProxy: true` `X-Forwarded-For` isolation)
 *      & Strict Payload Limits (`<= 15` files, `<= 256 KB` total source size)
 *   2. `MAX_SESSIONS_PER_IP` automatic oldest-session eviction & `SESSION_IDLE_TIMEOUT_MS` (500ms)
 *      auto-disconnect + `SIGKILL` + `/tmp` directory cleanup (`liveProcessGroupCount() === 0`)
 *   3. `MAX_CONCURRENT_COMPILES` + `MAX_COMPILE_QUEUE` overload protection returning HTTP `503`
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import WebSocket from 'ws';

import { liveProcessGroupCount } from '../../src/core/proc.js';
import { validateSources } from '../../src/core/sources.js';
import { encodeCommand, Op } from '../../src/sim/protocol.js';
import { buildServer } from '../../src/web/app.js';

const SIMPLE_SV = `
module simple_top (
  input  logic       CLOCK_50,
  input  logic [9:0] SW,
  output logic [9:0] LEDR
);
  always_ff @(posedge CLOCK_50) LEDR <= SW;
endmodule
`;

interface TrackedSocket {
  readonly ws: WebSocket;
  readonly messages: Array<Record<string, unknown>>;
  readonly closePromise: Promise<{ code: number; reason: string }>;
  waitForStatus(pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
}

function connectTrackedWs(url: string): Promise<TrackedSocket> {
  return new Promise<TrackedSocket>((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      pred: (m: Record<string, unknown>) => boolean;
      res: (m: Record<string, unknown>) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];

    const closePromise = new Promise<{ code: number; reason: string }>((resClose) => {
      ws.once('close', (code, reasonBuf) => {
        resClose({ code, reason: reasonBuf.toString('utf8') });
      });
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(data.toString()) as Record<string, unknown>;
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w && w.pred(msg)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.res(msg);
        }
      }
    });

    const handle: TrackedSocket = {
      ws,
      messages,
      closePromise,
      waitForStatus(pred, timeoutMs = 5000): Promise<Record<string, unknown>> {
        const found = messages.find(pred);
        if (found) return Promise.resolve(found);
        return new Promise((res, rej) => {
          const timer = setTimeout(
            () => rej(new Error(`Timeout waiting for WS status; seen=${JSON.stringify(messages)}`)),
            timeoutMs,
          );
          waiters.push({ pred, res, timer });
        });
      },
    };

    ws.once('open', () => resolve(handle));
    ws.once('error', reject);
  });
}

describe('Phase 5 Integration — Public Deployment Hardening', () => {
  it('enforces 15-file / 256KB source limits and per-IP HTTP 429 rate-limiting with retryAfterSec', async () => {
    // 1. Verify tightened source limits (max 15 files, max 256 KB)
    const sixteenFiles = Array.from({ length: 16 }, (_, i) => ({
      name: `m${i}.sv`,
      content: `module m${i}(input a, output b); assign b = a; endmodule`,
    }));
    const fileCountErrs = validateSources(sixteenFiles);
    assert.ok(fileCountErrs.some((e) => e.message.includes('15')));

    const over256Kb = validateSources([
      { name: 'huge.sv', content: `module huge; // ${'x'.repeat(260 * 1024)}\nendmodule` },
    ]);
    assert.ok(over256Kb.some((e) => e.message.includes('too large')));

    // 2. Verify HTTP 429 + retryAfterSec + X-Forwarded-For isolation (`trustProxy: true`)
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'de10-rl-'));
    const { app, sessions } = await buildServer({
      engineOverrides: {
        tmpRoot,
        compileRateLimitPerMin: 3,
      },
      staticDir: null,
    });

    try {
      const base = await app.listen({ port: 0, host: '127.0.0.1' });

      // Send 3 fast invalid-source compile requests from IP A (all count against IP A's 3/min quota)
      for (let i = 0; i < 3; i++) {
        const r = await fetch(`${base}/api/compile`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': '203.0.113.10',
          },
          body: JSON.stringify({ files: [] }), // fast 422 validation failure
        });
        assert.equal(r.status, 422);
      }

      // 4th request from IP A MUST be blocked with HTTP 429 + retryAfterSec
      const blocked = await fetch(`${base}/api/compile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: JSON.stringify({ files: [{ name: 'simple_top.sv', content: SIMPLE_SV }] }),
      });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
      const blockedJson = (await blocked.json()) as { ok: boolean; code: string; retryAfterSec: number; error: string };
      assert.equal(blockedJson.ok, false);
      assert.equal(blockedJson.code, 'RATE_LIMITED');
      assert.ok(blockedJson.retryAfterSec >= 1 && blockedJson.retryAfterSec <= 60);

      // Request from IP B (`198.51.100.42`) MUST still succeed (proves trustProxy per-IP isolation)
      const allowedOtherIp = await fetch(`${base}/api/compile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.42',
        },
        body: JSON.stringify({ files: [{ name: 'simple_top.sv', content: SIMPLE_SV }] }),
      });
      assert.equal(allowedOtherIp.status, 200);
      const okBody = (await allowedOtherIp.json()) as { sessionId: string };
      await sessions.disposeSession(okBody.sessionId);
    } finally {
      await app.close();
      assert.equal(liveProcessGroupCount(), 0);
      assert.deepEqual(await readdir(tmpRoot), []);
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces MAX_SESSIONS_PER_IP eviction and SESSION_IDLE_TIMEOUT_MS (500ms) with zero process/tmp leaks', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'de10-quota-idle-'));
    const { app, sessions } = await buildServer({
      engineOverrides: {
        tmpRoot,
        maxSessionsPerIp: 2,
        sessionIdleTimeoutMs: 500,
        compileRateLimitPerMin: 50,
      },
      staticDir: null,
    });

    try {
      const httpBase = await app.listen({ port: 0, host: '127.0.0.1' });
      const wsBase = httpBase.replace(/^http:/, 'ws:');

      const compileForIp = async (ip: string, idx: number): Promise<string> => {
        const r = await fetch(`${httpBase}/api/compile`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': ip,
          },
          body: JSON.stringify({
            files: [{ name: `s${idx}.sv`, content: SIMPLE_SV }],
          }),
        });
        assert.equal(r.status, 200);
        const j = (await r.json()) as { sessionId: string };
        return j.sessionId;
      };

      // Open Session 1 and Session 2 for IP 203.0.113.88 (maxSessionsPerIp = 2).
      // Send a 150ms PING heartbeat while compiling so we isolate MAX_SESSIONS_PER_IP eviction from 500ms idle timeout!
      const pingPkt = encodeCommand(Op.PING);
      const sid1 = await compileForIp('203.0.113.88', 1);
      const ws1 = await connectTrackedWs(`${wsBase}/ws/sim?sessionId=${sid1}`);
      await ws1.waitForStatus((m) => m['type'] === 'status' && m['state'] === 'ready');

      const heartbeat = setInterval(() => {
        if (ws1.ws.readyState === WebSocket.OPEN) ws1.ws.send(pingPkt);
      }, 150);

      let ws2: TrackedSocket | null = null;
      try {
        const sid2 = await compileForIp('203.0.113.88', 2);
        ws2 = await connectTrackedWs(`${wsBase}/ws/sim?sessionId=${sid2}`);
        await ws2.waitForStatus((m) => m['type'] === 'status' && m['state'] === 'ready');

        const hb2 = setInterval(() => {
          if (ws2 && ws2.ws.readyState === WebSocket.OPEN) ws2.ws.send(pingPkt);
        }, 150);

        let sid3: string;
        try {
          // Compiling Session 3 for the SAME IP MUST evict oldest Session 1 (`evicted_per_ip_limit`)!
          sid3 = await compileForIp('203.0.113.88', 3);

          const evictMsg = await ws1.waitForStatus(
            (m) => m['type'] === 'status' && m['reason'] === 'evicted_per_ip_limit',
          );
          assert.equal(evictMsg['state'], 'stopped');
          const ws1Closed = await ws1.closePromise;
          assert.equal(ws1Closed.code, 4000);
        } finally {
          clearInterval(hb2);
        }

        // Connect Session 3, stop all heartbeats, and leave BOTH Session 2 & Session 3 idle (> 500ms)
        clearInterval(heartbeat);
        const ws3 = await connectTrackedWs(`${wsBase}/ws/sim?sessionId=${sid3}`);
        await ws3.waitForStatus((m) => m['type'] === 'status' && m['state'] === 'ready');
        assert.equal(sessions.activeRunnerCount, 2);

        // Wait for the 500ms idle timeout sweep to notify, close, SIGKILL, and clean /tmp
        const [idle2, idle3] = await Promise.all([
          ws2.waitForStatus((m) => m['type'] === 'status' && m['reason'] === 'idle_timeout', 4000),
          ws3.waitForStatus((m) => m['type'] === 'status' && m['reason'] === 'idle_timeout', 4000),
        ]);
        assert.equal(idle2['state'], 'stopped');
        assert.equal(idle3['state'], 'stopped');

        const [c2, c3] = await Promise.all([ws2.closePromise, ws3.closePromise]);
        assert.equal(c2.code, 4000);
        assert.equal(c3.code, 4000);
      } finally {
        clearInterval(heartbeat);
      }

      await sessions.waitForIdle();
      assert.equal(liveProcessGroupCount(), 0, 'All idle-timed-out C++ processes must be SIGKILLed');
      assert.equal(sessions.activeRunnerCount, 0);
      assert.equal(sessions.totalSessions, 0);
      assert.deepEqual(await readdir(tmpRoot), [], 'Zero leftover temp directories after eviction + idle timeout');
    } finally {
      await app.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('returns HTTP 503 when concurrent compile queue overflows', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'de10-overload-'));
    const { app, sessions } = await buildServer({
      engineOverrides: {
        tmpRoot,
        maxConcurrentCompiles: 1,
        maxCompileQueue: 1, // 1 active + 1 queued = max 2 in-flight; 3rd+ must get HTTP 503 immediately
        compileRateLimitPerMin: 50,
        maxSessionsPerIp: 10,
      },
      staticDir: null,
    });

    try {
      const httpBase = await app.listen({ port: 0, host: '127.0.0.1' });

      // Fire 5 real Verilator+C++ compiles simultaneously
      const responses = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          fetch(`${httpBase}/api/compile`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              files: [
                {
                  name: `ov_${idx}.sv`,
                  content: `module ov_${idx}(input logic [9:0] SW, output logic [9:0] LEDR); assign LEDR = SW ^ 10'd${idx}; endmodule`,
                },
              ],
            }),
          }),
        ),
      );

      const statuses = responses.map((r) => r.status);
      assert.ok(statuses.includes(503), `Expected at least one HTTP 503 when flooding queue, got: ${statuses.join(',')}`);
      assert.ok(statuses.includes(200), `Expected in-quota compiles to succeed with 200, got: ${statuses.join(',')}`);

      await sessions.shutdown();
      assert.equal(liveProcessGroupCount(), 0);
      assert.deepEqual(await readdir(tmpRoot), []);
    } finally {
      await app.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
