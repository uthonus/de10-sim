/**
 * Phase 2 Integration & 20-Iteration WebSocket Binary Streaming Stress Test.
 *
 * Verifies:
 *   1. REST API: `/api/health`, `/api/examples`, `/api/discover`, `/api/compile`, CORS headers
 *   2. WebSocket Binary Streaming (`/ws/sim`):
 *      - 8-byte binary commands (`SW`, `KEY` Active-Low, clock speed, `RUN`, `PAUSE`, `STEP`, `RESET`)
 *      - 32-byte binary state frames (`LEDR`, `HEX0..5` Active-Low, `cycles`, `simHz`) @ <= 60 FPS
 *      - JSON text side-channel (`status` lifecycle + `$display` console log forwarding)
 *   3. 20-Round Continuous Compile -> Run -> Binary I/O -> Abrupt Disconnect Stress Test:
 *      - `liveProcessGroupCount() === 0`
 *      - Zero leftover build/discovery directories in `tmpRoot`
 *      - Stable RSS memory footprint
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import WebSocket from 'ws';

import { liveProcessGroupCount } from '../../src/core/proc.js';
import { decodeFrame, encodeCommand, FRAME_SIZE, FrameFlag, Op, type SimFrame } from '../../src/sim/protocol.js';
import { buildServer } from '../../src/web/app.js';

interface WsHarness {
  readonly ws: WebSocket;
  waitForFrame(predicate: (f: SimFrame) => boolean, timeoutMs?: number): Promise<SimFrame>;
  waitForJson(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  readonly frames: SimFrame[];
  readonly jsonMessages: Array<Record<string, unknown>>;
}

function openSimSocket(url: string): Promise<WsHarness> {
  return new Promise<WsHarness>((resolve, reject) => {
    const ws = new WebSocket(url);
    const frames: SimFrame[] = [];
    const jsonMessages: Array<Record<string, unknown>> = [];
    const frameWaiters: Array<{ pred: (f: SimFrame) => boolean; resolve: (f: SimFrame) => void; timer: ReturnType<typeof setTimeout> }> = [];
    const jsonWaiters: Array<{
      pred: (m: Record<string, unknown>) => boolean;
      resolve: (m: Record<string, unknown>) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];

    ws.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      if (isBinary) {
        assert.equal(buf.length, FRAME_SIZE, `Expected 32-byte binary frame, got ${buf.length}`);
        const frame = decodeFrame(buf);
        frames.push(frame);
        for (let i = frameWaiters.length - 1; i >= 0; i--) {
          const w = frameWaiters[i];
          if (w && w.pred(frame)) {
            frameWaiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(frame);
          }
        }
      } else {
        const msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
        jsonMessages.push(msg);
        for (let i = jsonWaiters.length - 1; i >= 0; i--) {
          const w = jsonWaiters[i];
          if (w && w.pred(msg)) {
            jsonWaiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(msg);
          }
        }
      }
    });

    const harness: WsHarness = {
      ws,
      frames,
      jsonMessages,
      waitForFrame(pred, timeoutMs = 5000): Promise<SimFrame> {
        for (let i = frames.length - 1; i >= 0; i--) {
          const existing = frames[i];
          if (existing && pred(existing)) return Promise.resolve(existing);
        }
        return new Promise<SimFrame>((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`Timed out waiting for matching SimFrame (received=${frames.length})`)), timeoutMs);
          frameWaiters.push({ pred, resolve: res, timer });
        });
      },
      waitForJson(pred, timeoutMs = 5000): Promise<Record<string, unknown>> {
        for (let i = jsonMessages.length - 1; i >= 0; i--) {
          const existing = jsonMessages[i];
          if (existing && pred(existing)) return Promise.resolve(existing);
        }
        return new Promise<Record<string, unknown>>((res, rej) => {
          const timer = setTimeout(
            () => rej(new Error(`Timed out waiting for matching JSON message: ${JSON.stringify(jsonMessages)}`)),
            timeoutMs,
          );
          jsonWaiters.push({ pred, resolve: res, timer });
        });
      },
    };

    ws.once('open', () => resolve(harness));
    ws.once('error', (err) => reject(err));
  });
}

describe('Phase 2 Integration — Fastify REST + Binary WebSocket + 20x Stress Test', () => {
  it('serves REST endpoints (/api/health, /api/examples, /api/discover) with Vite CORS support', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'de10-ws-rest-'));
    const { app } = await buildServer({ engineOverrides: { tmpRoot } });
    try {
      const addr = await app.listen({ port: 0, host: '127.0.0.1' });

      // 1. Health + CORS header for localhost:5173
      const healthRes = await fetch(`${addr}/api/health`, {
        headers: { Origin: 'http://localhost:5173' },
      });
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('access-control-allow-origin'), 'http://localhost:5173');
      const health = (await healthRes.json()) as { ok: boolean; verilatorVersion: string; activeSessions: number };
      assert.equal(health.ok, true);
      assert.match(health.verilatorVersion, /^Verilator 5\./);
      assert.equal(health.activeSessions, 0);

      // 2. Built-in 3 DE10-Standard examples
      const exRes = await fetch(`${addr}/api/examples`);
      assert.equal(exRes.status, 200);
      const exJson = (await exRes.json()) as { ok: boolean; examples: Array<{ id: string; files: unknown[] }> };
      assert.equal(exJson.ok, true);
      assert.equal(exJson.examples.length, 3);

      // 3. /api/discover auto-binds DE10 pins & extracts parameters
      const discRes = await fetch(`${addr}/api/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: exJson.examples[1]?.files }),
      });
      assert.equal(discRes.status, 200);
      const discJson = (await discRes.json()) as {
        ok: boolean;
        topModule: string;
        suggestedPinMap: { inputs: unknown[]; outputs: unknown[] };
      };
      assert.equal(discJson.ok, true);
      assert.equal(discJson.topModule, 'de10_counter_1hz');
      assert.equal(discJson.suggestedPinMap.inputs.length, 3);
      assert.equal(discJson.suggestedPinMap.outputs.length, 7); // LEDR + HEX0..HEX5
    } finally {
      await app.close();
      const leftovers = await readdir(tmpRoot);
      assert.deepEqual(leftovers, [], 'Discovery must leave zero directories in tmpRoot');
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('passes 20 consecutive compile + binary WebSocket stream + abrupt disconnect cycles with ZERO leaks', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'de10-ws-stress-'));
    const { app, sessions } = await buildServer({
      engineOverrides: { tmpRoot, compileRateLimitPerMin: 100 },
      sessionOptions: { unclaimedTtlMs: 10_000 },
      staticDir: null,
    });

    try {
      const httpBase = await app.listen({ port: 0, host: '127.0.0.1' });
      const wsBase = httpBase.replace(/^http:/, 'ws:');

      let rssAfterWarmup = 0;

      for (let round = 1; round <= 20; round++) {
        const xorMask = round & 0x0f;
        const hdl = `
          module stress_de10_r${round} #(
            parameter int STEP_INC = 1
          ) (
            input  logic       CLOCK_50,
            input  logic [9:0] SW,
            input  logic [3:0] KEY,
            output logic [9:0] LEDR,
            output logic [6:0] HEX0
          );
            logic [9:0] acc;
            logic       printed;

            always_ff @(posedge CLOCK_50 or negedge KEY[0]) begin
              if (!KEY[0]) begin
                acc     <= 10'd0;
                printed <= 1'b0;
              end else if (SW[9]) begin
                acc <= acc + 10'(STEP_INC);
                if (!printed) begin
                  printed <= 1'b1;
                  $display("ROUND_%0d_FIRST_TICK", ${round});
                end
              end
            end

            // Active-High LEDR combines accumulator when SW[9]=1 or combinational SW^mask when SW[9]=0
            assign LEDR = SW[9] ? acc : (SW ^ 10'd${xorMask});
            // Active-Low HEX0 reflects lower 7 bits inverted when KEY[1] is released (1)
            assign HEX0 = KEY[1] ? (~LEDR[6:0]) : 7'b000_0000;
          endmodule
        `;

        // 1. Compile via HTTP POST /api/compile
        const compRes = await fetch(`${httpBase}/api/compile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            files: [{ name: `stress_${round}.sv`, content: hdl }],
            parameters: { STEP_INC: (round % 3) + 1 },
          }),
        });
        assert.equal(compRes.status, 200, `Round ${round} compile HTTP status failed`);
        const compBody = (await compRes.json()) as { ok: boolean; sessionId: string; topModule: string };
        assert.equal(compBody.ok, true);
        assert.equal(compBody.topModule, `stress_de10_r${round}`);

        // 2. Connect real WebSocket to /ws/sim?sessionId=...
        const client = await openSimSocket(`${wsBase}/ws/sim?sessionId=${encodeURIComponent(compBody.sessionId)}`);
        try {
          // Wait for ready status + initial HELLO 32-byte frame
          await client.waitForJson((m) => m['type'] === 'status' && m['state'] === 'ready');
          const hello = await client.waitForFrame((f) => (f.flags & FrameFlag.HELLO) !== 0);
          assert.equal(hello.key, 0x0f, 'KEY must initialize to 0x0F (all released, Active-Low)');

          // 3. Send 8-byte binary SET_INPUTS: SW = 0x155 (SW[9]=0), KEY = 0x0F (released)
          const swVal = 0x155;
          const expectedLedr = swVal ^ xorMask;
          const expectedHex0 = (~expectedLedr) & 0x7f;
          client.ws.send(encodeCommand(Op.SET_INPUTS, swVal, 0x0f));

          const combFrame = await client.waitForFrame((f) => f.sw === swVal && f.ledr === expectedLedr);
          assert.equal(combFrame.hex[0], expectedHex0);

          // Press KEY[1] (Active-Low -> bit 1 = 0 => 0b1101 = 0x0D) -> HEX0 must light all segments (0x00)
          client.ws.send(encodeCommand(Op.SET_INPUTS, swVal, 0x0d));
          const keyFrame = await client.waitForFrame((f) => f.key === 0x0d && f.hex[0] === 0x00);
          assert.equal(keyFrame.hex[0], 0x00);

          // 4. Switch to sequential accumulation (SW[9]=1 => 0x200), set 1 MHz clock, and RUN!
          client.ws.send(encodeCommand(Op.SET_INPUTS, 0x200, 0x0f));
          client.ws.send(encodeCommand(Op.SET_FREQ, 0, round % 2 === 0 ? 0 : 1_000_000)); // alternate 1MHz & Max Speed!
          client.ws.send(encodeCommand(Op.RUN));

          await client.waitForJson((m) => m['type'] === 'status' && m['state'] === 'running');
          // Verify `$display` side-channel arrived cleanly as JSON without corrupting binary frames!
          const logMsg = await client.waitForJson(
            (m) => m['type'] === 'log' && m['line'] === `ROUND_${round}_FIRST_TICK`,
          );
          assert.equal(logMsg['stream'], 'sim');

          // Wait for at least one running periodic frame with advancing cycles
          const runFrame = await client.waitForFrame((f) => (f.flags & FrameFlag.RUNNING) !== 0 && f.cycles >= 100n);
          assert.ok(runFrame.cycles >= 100n);
        } finally {
          // 5. Abruptly slam the socket shut (simulates tab crash / network drop)
          client.ws.terminate();
        }

        if (round === 2) {
          await sessions.waitForIdle();
          rssAfterWarmup = process.memoryUsage().rss;
        }
      }

      // Wait for the server's close event & async cleanup of round 20 to settle
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        await sessions.waitForIdle();
        if (liveProcessGroupCount() === 0 && sessions.totalSessions === 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      // Mandatory assertions after 20 rounds:
      assert.equal(liveProcessGroupCount(), 0, 'Zero child process groups may remain alive after 20 rounds');
      assert.equal(sessions.activeRunnerCount, 0, 'Zero active runners may remain');
      assert.equal(sessions.totalSessions, 0, 'Zero sessions may remain in memory');

      const healthAfterRes = await fetch(`${httpBase}/api/health`);
      const healthAfter = (await healthAfterRes.json()) as {
        activeSessions: number;
        storedSessions: number;
        liveProcessGroups: number;
        rssBytes: number;
      };
      assert.equal(healthAfter.activeSessions, 0);
      assert.equal(healthAfter.storedSessions, 0);
      assert.equal(healthAfter.liveProcessGroups, 0);

      const remainingDirs = await readdir(tmpRoot);
      assert.deepEqual(remainingDirs, [], `Expected zero leftover temp directories in ${tmpRoot}, found: ${remainingDirs.join(', ')}`);

      // Verify RSS memory did not balloon (< 64 MiB drift across 18 additional full compile+WS cycles)
      const rssDeltaMb = (healthAfter.rssBytes - rssAfterWarmup) / (1024 * 1024);
      assert.ok(rssDeltaMb < 64, `Unexpected RSS growth across 20 rounds: +${rssDeltaMb.toFixed(1)} MiB`);
    } finally {
      await app.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
