#!/usr/bin/env node
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) await import("./telemetry/instrumentation.ts");

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { stdioEnv } from "./env.ts";
import { createMcpServer } from "./server.ts";
import { createT212Client } from "./t212/client.ts";

const env = stdioEnv();
const client = createT212Client({
  apiKey: env.T212_API_KEY,
  apiSecret: env.T212_API_SECRET,
  env: env.T212_ENV,
});
const server = createMcpServer(() => client, "stdio");
await server.connect(new StdioServerTransport());
