#!/usr/bin/env node
/**
 * Standalone HTTP + WebSocket server entrypoint for DE10-Standard Web Simulator.
 */
import { buildServer } from './app.js';

async function start(): Promise<void> {
  const port = Number(process.env['PORT'] ?? 3001);
  const host = process.env['HOST'] ?? '0.0.0.0';

  const { app, engine } = await buildServer({ logger: true });

  const shutdown = async (sig: string): Promise<void> => {
    app.log.info(`Received ${sig}, shutting down gracefully...`);
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  const address = await app.listen({ port: Number.isFinite(port) ? port : 3001, host });
  console.log(`DE10-Standard Sim Server listening at ${address} (${engine.verilatorVersion})`);
}

start().catch((err: unknown) => {
  console.error('Failed to start DE10-Standard Sim Server:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
