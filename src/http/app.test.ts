import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashPassword } from "../crypto.ts";
import { openDb } from "../db/client.ts";
import { t212Credential, tokens } from "../db/schema.ts";
import { createApp } from "./app.tsx";

const PUBLIC = "https://t212.example.test";
const PASSWORD = "correct horse battery staple";
const GOOD = { key: "GOODKEY1234", secret: "GOODSECRET" };
const passwordHash = hashPassword(PASSWORD);

function setup() {
  const db = openDb(":memory:");
  let clock = 1_800_000_000_000;
  const t212Calls: Request[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    t212Calls.push(req);
    const auth = req.headers.get("authorization");
    const good = `Basic ${Buffer.from(`${GOOD.key}:${GOOD.secret}`).toString("base64")}`;
    if (auth !== good) return new Response("", { status: 401 });
    const path = new URL(req.url).pathname;
    if (path.endsWith("/account/summary"))
      return Response.json({ id: 1, currency: "GBP", totalValue: 10 });
    return new Response("", { status: 404 });
  }) as typeof globalThis.fetch;
  const { app } = createApp({
    db,
    encryptionKey: randomBytes(32),
    adminPasswordHash: passwordHash,
    publicUrl: PUBLIC,
    fetch,
    now: () => clock,
  });
  const req = (path: string, init?: RequestInit) => app.request(new URL(path, PUBLIC), init);
  return { db, app, req, t212Calls, advance: (ms: number) => (clock += ms) };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function register(req: ReturnType<typeof setup>["req"], name = "Test Client") {
  const res = await req("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: ["http://localhost:9999/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string };
}

async function startAuthorize(
  req: ReturnType<typeof setup>["req"],
  clientId: string,
  challenge: string,
) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://localhost:9999/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st4te",
  });
  const res = await req(`/authorize?${q}`);
  expect(res.status).toBe(200);
  const html = await res.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
  expect(requestId).toBeTruthy();
  return { html, requestId: requestId as string };
}

const login = (
  req: ReturnType<typeof setup>["req"],
  fields: Record<string, string>,
  ip = "203.0.113.7",
  extraHeaders: Record<string, string> = {},
) =>
  req("/authorize/login", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": ip,
      ...extraHeaders,
    },
    body: new URLSearchParams(fields).toString(),
  });

async function exchange(
  req: ReturnType<typeof setup>["req"],
  clientId: string,
  code: string,
  verifier: string,
) {
  const res = await req("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: "http://localhost:9999/callback",
    }).toString(),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

const mcp = (req: ReturnType<typeof setup>["req"], token: string | undefined, body: unknown) =>
  req("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

async function mcpJson(res: Response) {
  const text = await res.text();
  const data = text.startsWith("event:") || text.includes("data:") ? text.split("data: ")[1] : text;
  return JSON.parse(data ?? "{}");
}

async function fullLogin(s: ReturnType<typeof setup>, name?: string) {
  const { client_id } = await register(s.req, name);
  const { verifier, challenge } = pkce();
  const { requestId } = await startAuthorize(s.req, client_id, challenge);
  const res = await login(s.req, {
    request_id: requestId,
    password: PASSWORD,
    env: "demo",
    api_key: GOOD.key,
    api_secret: GOOD.secret,
  });
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get("location") ?? "");
  expect(loc.searchParams.get("state")).toBe("st4te");
  const tok = await exchange(s.req, client_id, loc.searchParams.get("code") ?? "", verifier);
  expect(tok.status).toBe(200);
  return { clientId: client_id, ...tok.body } as {
    clientId: string;
    access_token: string;
    refresh_token: string;
    expires_in: string;
  };
}

describe("HTTP + OAuth", () => {
  it("advertises protected-resource and authorization-server metadata", async () => {
    const s = setup();
    const prm = await (await s.req("/.well-known/oauth-protected-resource/mcp")).json();
    expect(prm).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });
    const asm = await (await s.req("/.well-known/oauth-authorization-server")).json();
    expect(asm).toMatchObject({
      issuer: PUBLIC,
      authorization_endpoint: `${PUBLIC}/authorize`,
      token_endpoint: `${PUBLIC}/token`,
      registration_endpoint: `${PUBLIC}/register`,
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("rejects /mcp without a token and points to the resource metadata", async () => {
    const s = setup();
    const res = await mcp(s.req, undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("runs the full flow: register, authorize + login, token, then MCP tool call", async () => {
    const s = setup();
    const { access_token, refresh_token, expires_in } = await fullLogin(s);
    expect(Number(expires_in)).toBe(3600);
    expect(refresh_token).toBeTruthy();

    const init = await mcp(s.req, access_token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    expect(init.status).toBe(200);

    const list = await mcpJson(
      await mcp(s.req, access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }),
    );
    expect(list.result.tools).toHaveLength(14);

    const call = await mcpJson(
      await mcp(s.req, access_token, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_account_summary", arguments: {} },
      }),
    );
    expect(call.result.structuredContent).toMatchObject({
      id: 1,
      currency: "GBP",
      environment: "demo",
    });
  });

  it("login page shows the client name and stays usable on errors", async () => {
    const s = setup();
    const { client_id } = await register(s.req, "Claude Code");
    const { html, requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    expect(html).toContain("<strong>Claude Code</strong>");
    const res = await login(s.req, { request_id: requestId, password: "wrong", env: "demo" });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Wrong admin password.");
  });

  it("blocks the 6th failed password attempt from one IP within 15 minutes", async () => {
    const s = setup();
    const { client_id } = await register(s.req);
    const { requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    for (let i = 0; i < 5; i++) {
      expect((await login(s.req, { request_id: requestId, password: "nope" })).status).toBe(401);
    }
    const blocked = await login(s.req, { request_id: requestId, password: PASSWORD });
    expect(blocked.status).toBe(429);
    // another IP is unaffected
    expect(
      (await login(s.req, { request_id: requestId, password: "nope" }, "198.51.100.1")).status,
    ).toBe(401);
    s.advance(15 * 60_000 + 1);
    const again = await startAuthorize(s.req, client_id, pkce().challenge);
    expect((await login(s.req, { request_id: again.requestId, password: "nope" })).status).toBe(
      401,
    );
  });

  it("a spoofed X-Forwarded-For does not reset the per-IP limit", async () => {
    const s = setup();
    const { client_id } = await register(s.req);
    const { requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await login(s.req, { request_id: requestId, password: "nope" }, "203.0.113.9", {
        "x-forwarded-for": `198.51.100.${i}`,
      });
      statuses.push(r.status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it("caps failed logins across all IPs at 20 per 15 minutes", async () => {
    const s = setup();
    const { client_id } = await register(s.req);
    const { requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    for (let i = 0; i < 20; i++) {
      expect(
        (await login(s.req, { request_id: requestId, password: "nope" }, `192.0.2.${i}`)).status,
      ).toBe(401);
    }
    expect(
      (await login(s.req, { request_id: requestId, password: PASSWORD }, "192.0.2.250")).status,
    ).toBe(429);
  });

  it("rejects bad Trading 212 credentials and stores nothing", async () => {
    const s = setup();
    const { client_id } = await register(s.req);
    const { requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    const res = await login(s.req, {
      request_id: requestId,
      password: PASSWORD,
      env: "demo",
      api_key: "BAD",
      api_secret: "BAD",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(
      "Trading 212 rejected these credentials for the demo account.",
    );
    expect(s.db.select().from(t212Credential).all()).toHaveLength(0);
  });

  it("requires credentials on first login", async () => {
    const s = setup();
    const { client_id } = await register(s.req);
    const { requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    const res = await login(s.req, { request_id: requestId, password: PASSWORD });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Enter your Trading 212 API key and secret.");
  });

  it("stores the secret encrypted and tokens only as hashes", async () => {
    const s = setup();
    const { access_token, refresh_token } = await fullLogin(s);
    const [cred] = s.db.select().from(t212Credential).all();
    expect(cred?.apiSecretEnc).not.toContain(GOOD.secret);
    expect(cred?.apiKeyEnc).not.toContain(GOOD.key);
    const hashes = s.db
      .select()
      .from(tokens)
      .all()
      .map((t) => t.tokenHash);
    expect(hashes).not.toContain(access_token);
    expect(hashes).not.toContain(refresh_token);
  });

  it("a new key login revokes earlier tokens; a keep-key login does not", async () => {
    const s = setup();
    const first = await fullLogin(s, "first");
    const second = await fullLogin(s, "second"); // enters the key again: revokes `first`
    const ping = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await mcp(s.req, first.access_token, ping)).status).toBe(401);
    expect((await mcp(s.req, second.access_token, ping)).status).not.toBe(401);

    // third client keeps the stored key (empty key fields): second stays valid
    const { client_id } = await register(s.req, "third");
    const { verifier, challenge } = pkce();
    const { html, requestId } = await startAuthorize(s.req, client_id, challenge);
    expect(html).toContain("…1234");
    const res = await login(s.req, { request_id: requestId, password: PASSWORD });
    expect(res.status).toBe(302);
    const code = new URL(res.headers.get("location") ?? "").searchParams.get("code") ?? "";
    expect((await exchange(s.req, client_id, code, verifier)).status).toBe(200);
    expect((await mcp(s.req, second.access_token, ping)).status).not.toBe(401);
  });

  it("expired access tokens get 401; the refresh token issues a new one", async () => {
    const s = setup();
    const { access_token, refresh_token, clientId } = await fullLogin(s);
    s.advance(3600_000 + 1000);
    const ping = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await mcp(s.req, access_token, ping)).status).toBe(401);
    const res = await s.req("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refresh_token ?? "",
        client_id: clientId,
      }).toString(),
    });
    expect(res.status).toBe(200);
    const fresh = (await res.json()) as { access_token: string };
    expect((await mcp(s.req, fresh.access_token, ping)).status).not.toBe(401);
  });

  it("an authorization code works once and fails with the wrong PKCE verifier", async () => {
    const s = setup();
    const { client_id } = await register(s.req);
    const { verifier, challenge } = pkce();
    const { requestId } = await startAuthorize(s.req, client_id, challenge);
    const res = await login(s.req, {
      request_id: requestId,
      password: PASSWORD,
      api_key: GOOD.key,
      api_secret: GOOD.secret,
    });
    const code = new URL(res.headers.get("location") ?? "").searchParams.get("code") ?? "";
    expect(
      (await exchange(s.req, client_id, code, "wrong-verifier-wrong-verifier-wrong-verifier"))
        .status,
    ).toBe(400);
    expect((await exchange(s.req, client_id, code, verifier)).status).toBe(200);
    expect((await exchange(s.req, client_id, code, verifier)).status).toBe(400);
  });
});
