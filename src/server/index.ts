import { createPulseServer } from "./app.js";
import { loadConfig } from "./config.js";

async function main() {
  const config = loadConfig();
  const handle = createPulseServer({ config });

  const ookla = await handle.ooklaDetector.detect();

  await new Promise<void>((resolve, reject) => {
    handle.server.once("error", reject);
    handle.server.listen(config.port, config.host, () => resolve());
  });

  const address = handle.server.address();
  const actualPort = typeof address === "object" && address ? address.port : config.port;
  const authMode = handle.auth.passwordConfigured
    ? "ADMIN_PASSWORD enabled (cookie session)"
    : "loopback-only admin (ADMIN_PASSWORD not set)";

  console.log(`[pulse] listening on http://${config.host}:${actualPort}`);
  console.log(`[pulse] db: ${config.dbPath}`);
  console.log(`[pulse] engine: ${ookla.available ? `Ookla CLI (${ookla.version})` : "Built-in direct HTTP (Ookla CLI not found)"}`);
  console.log(`[pulse] auth: ${authMode}`);

  const shutdown = async (signal: string) => {
    console.log(`[pulse] received ${signal}, shutting down...`);
    await handle.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[pulse] failed to start:", err instanceof Error ? err.message : err);
  process.exit(1);
});
