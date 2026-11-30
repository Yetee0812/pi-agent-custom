import { serve } from "@hono/node-server";
import { loadOrCreateConfig } from "../config/loader.js";
import { HarnessRuntimeService } from "../runtime/service.js";
import { createHttpApp } from "../server/app.js";

async function main() {
  const loadedConfig = loadOrCreateConfig();
  const { host, port } = loadedConfig.config.server;

  console.log(`[harness] Data directory: ${loadedConfig.dataDir}`);
  console.log(`[harness] Config path:    ${loadedConfig.configPath}`);
  if (loadedConfig.generatedApiKey) {
    console.log(`[harness] Generated new API key (saved with chmod 600): ${loadedConfig.apiKey}`);
  }

  const service = await HarnessRuntimeService.create({ loadedConfig });
  const app = createHttpApp(service);

  const server = serve({
    fetch: app.fetch,
    hostname: host,
    port,
  });

  console.log(`[harness] Listening on http://${host}:${port} (API Key required for /v1/*)`);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[harness] Received ${signal}, shutting down gracefully...`);
    server.close();
    await service.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[harness] Fatal startup error:", err);
  process.exit(1);
});
