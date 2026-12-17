if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) await import("../telemetry/instrumentation.ts");

import { serve } from "@hono/node-server";
import pino from "pino";
import { parseKey } from "../crypto.ts";
import { openDb } from "../db/client.ts";
import { httpEnv } from "../env.ts";
import { createApp } from "./app.tsx";

const log = pino({ name: "trading212-mcp" });
const env = httpEnv();
const { app } = createApp({
  db: openDb(env.DATABASE_PATH),
  encryptionKey: parseKey(env.ENCRYPTION_KEY),
  adminPasswordHash: env.ADMIN_PASSWORD_HASH,
  publicUrl: env.PUBLIC_URL,
});

const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  log.info({ port: info.port, publicUrl: env.PUBLIC_URL }, "listening");
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    log.info({ signal: sig }, "shutting down");
    server.close(() => process.exit(0));
  });
}
