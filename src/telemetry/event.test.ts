import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "../crypto.ts";
import { openDb } from "../db/client.ts";
import { createApp } from "../http/app.tsx";
import { createMcpServer } from "../server.ts";
import { createT212Client } from "../t212/client.ts";

const exporter = new InMemorySpanExporter();

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(
    new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
  );
});
beforeEach(() => exporter.reset());

const KEY = "SECRETKEY-abc123";
const SECRET = "SECRETVALUE-xyz789";
const t212Fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  if (
    req.headers.get("authorization") !==
    `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString("base64")}`
  ) {
    return new Response("", { status: 401 });
  }
  return Response.json({ id: 1, currency: "GBP" }, { headers: { "x-ratelimit-remaining": "4" } });
}) as typeof fetch;

const roots = () => exporter.getFinishedSpans().filter((s) => !s.parentSpanContext);

describe("wide events", () => {
  it("stdio: one root span per tool call with registry fields", async () => {
    const t212 = createT212Client(
      { apiKey: KEY, apiSecret: SECRET, env: "demo" },
      { fetch: t212Fetch },
    );
    const server = createMcpServer(() => t212, "stdio");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "inspector", version: "1" });
    await client.connect(b);
    await client.callTool({ name: "get_account_summary", arguments: {} });

    expect(roots()).toHaveLength(1);
    const [span] = roots();
    expect(span?.name).toBe("mcp.tool get_account_summary");
    expect(span?.attributes).toMatchObject({
      "app.mcp.tool": "get_account_summary",
      "app.mcp.transport": "stdio",
      "app.mcp.client_name": "inspector",
      "app.t212.env": "demo",
      "app.t212.endpoint": "GET /api/v0/equity/account/summary",
      "app.t212.status_code": 200,
      "app.t212.ratelimit_remaining": 4,
      "app.t212.retry_count": 0,
      "app.cache.hit": false,
      "app.http_client.call_count": 1,
    });
  });

  it("http: the request span carries the tool fields and no secret ever reaches a span", async () => {
    const password = "correct horse battery staple";
    const { app } = createApp({
      db: openDb(":memory:"),
      encryptionKey: randomBytes(32),
      adminPasswordHash: hashPassword(password),
      publicUrl: "https://t212.example.test",
      fetch: t212Fetch,
    });
    const req = (p: string, init?: RequestInit) =>
      app.request(new URL(p, "https://t212.example.test"), init);
    const reg = (await (
      await req("/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "c",
          redirect_uris: ["http://localhost:1/cb"],
          token_endpoint_auth_method: "none",
        }),
      })
    ).json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const { createHash } = await import("node:crypto");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const html = await (
      await req(
        `/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "http://localhost:1/cb", code_challenge: challenge, code_challenge_method: "S256" })}`,
      )
    ).text();
    const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const login = await req("/authorize/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        request_id: requestId,
        password,
        env: "demo",
        api_key: KEY,
        api_secret: SECRET,
      }).toString(),
    });
    const code = new URL(login.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const tok = (await (
      await req("/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: reg.client_id,
          redirect_uri: "http://localhost:1/cb",
        }).toString(),
      })
    ).json()) as { access_token: string; refresh_token: string };
    exporter.reset();
    await req("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tok.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_account_summary", arguments: {} },
      }),
    });
    const mcpRoots = roots();
    expect(mcpRoots).toHaveLength(1);
    expect(mcpRoots[0]?.attributes).toMatchObject({
      "http.request.method": "POST",
      "app.mcp.tool": "get_account_summary",
      "app.mcp.transport": "http",
      "app.oauth.client_id": reg.client_id,
      "app.t212.status_code": 200,
    });

    // Allowlist check across every span from the whole flow above.
    const secrets = [
      KEY,
      SECRET,
      password,
      tok.access_token,
      tok.refresh_token,
      code,
      verifier,
      "Basic ",
    ];
    for (const span of exporter.getFinishedSpans()) {
      const dump = JSON.stringify(span.attributes);
      for (const s of secrets)
        expect(dump, `${span.name} leaks ${s.slice(0, 6)}…`).not.toContain(s);
      expect(Object.keys(span.attributes).some((k) => /authorization|cookie/i.test(k))).toBe(false);
    }
  });
});
