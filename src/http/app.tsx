import { mcpAuthRouter, StreamableHTTPTransport } from "@hono/mcp";
import { httpInstrumentationMiddleware } from "@hono/otel";
import { trace } from "@opentelemetry/api";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { decrypt, encrypt, verifyPassword } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { t212Credential } from "../db/schema.ts";
import { createMcpServer } from "../server.ts";
import {
  createT212Client,
  type T212Client,
  type T212Credential,
  T212Error,
} from "../t212/client.ts";
import { asRootEvent, event } from "../telemetry/event.ts";
import type { EventFields } from "../telemetry/fields.ts";
import { LoginPage, MessagePage } from "./login.tsx";
import { SqliteOAuthProvider } from "./oauth-provider.ts";

export interface AppDeps {
  db: Db;
  encryptionKey: Buffer;
  adminPasswordHash: string;
  publicUrl: string;
  /** Used for Trading 212 calls; injectable for tests. */
  fetch?: typeof fetch;
  now?: () => number;
}

export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60_000;
/** Cap across all IPs: holds even if a request reaches the origin directly with a forged IP header. */
export const LOGIN_MAX_GLOBAL_FAILURES = 20;

function clientIp(c: { req: { header: (n: string) => string | undefined } }) {
  // Cloudflare sets CF-Connecting-IP and overwrites any client value. X-Forwarded-For is not used:
  // Traefik passes the client's own value through, so it is spoofable.
  return c.req.header("cf-connecting-ip") ?? c.req.header("x-real-ip") ?? "direct";
}

export function createApp(deps: AppDeps) {
  const now = deps.now ?? Date.now;
  const publicUrl = new URL(deps.publicUrl);
  const resourceUrl = new URL("/mcp", publicUrl);

  // --- credential store (single row) -------------------------------------------------------
  const loadCredential = () =>
    deps.db.select().from(t212Credential).where(eq(t212Credential.id, 1)).get();
  const decryptCredential = (
    row: NonNullable<ReturnType<typeof loadCredential>>,
  ): T212Credential => ({
    apiKey: decrypt(deps.encryptionKey, row.apiKeyEnc),
    apiSecret: decrypt(deps.encryptionKey, row.apiSecretEnc),
    env: row.env,
  });
  function saveCredential(cred: T212Credential) {
    const values = {
      id: 1,
      apiKeyEnc: encrypt(deps.encryptionKey, cred.apiKey),
      apiSecretEnc: encrypt(deps.encryptionKey, cred.apiSecret),
      env: cred.env,
      updatedAt: now(),
    };
    deps.db
      .insert(t212Credential)
      .values(values)
      .onConflictDoUpdate({ target: t212Credential.id, set: values })
      .run();
  }

  // One client per stored credential, so the T212 response cache survives across requests.
  let cachedClient: { updatedAt: number; client: T212Client } | undefined;
  function getClient(): T212Client {
    const row = loadCredential();
    if (!row) throw new Error("No Trading 212 credential stored. Log in again.");
    if (cachedClient?.updatedAt !== row.updatedAt) {
      cachedClient = {
        updatedAt: row.updatedAt,
        client: createT212Client(decryptCredential(row), { fetch: deps.fetch }),
      };
    }
    return cachedClient.client;
  }

  // --- login attempt limiter -----------------------------------------------------------------
  const failures = new Map<string, number[]>();
  const recentFailures = (ip: string) =>
    (failures.get(ip) ?? []).filter((t) => t > now() - LOGIN_WINDOW_MS);
  let globalFailures: number[] = [];
  const recentGlobalFailures = () => {
    globalFailures = globalFailures.filter((t) => t > now() - LOGIN_WINDOW_MS);
    return globalFailures.length;
  };

  function currentSummary() {
    const row = loadCredential();
    if (!row) return undefined;
    return { env: row.env, keyHint: `…${decrypt(deps.encryptionKey, row.apiKeyEnc).slice(-4)}` };
  }

  const provider = new SqliteOAuthProvider(deps.db, {
    now,
    renderLogin: (c, requestId, pending) =>
      c.html(
        <LoginPage
          requestId={requestId}
          clientName={pending.client.client_name ?? "An MCP client"}
          current={currentSummary()}
        />,
      ),
  });

  const app = new Hono();

  // The request span is the wide event; strip the query so OAuth params never reach telemetry.
  app.use(
    httpInstrumentationMiddleware({
      captureRequestHeaders: ["user-agent", "content-type", "content-length"],
      getUrlFull: (c) => {
        const u = new URL(c.req.url);
        return `${publicUrl.origin}${u.pathname}`;
      },
    }),
  );
  app.use((_c, next) => asRootEvent(trace.getActiveSpan(), next));

  app.get("/", (c) =>
    c.text(
      `trading212-mcp: read-only Trading 212 MCP server. Connect your MCP client to ${resourceUrl.href}`,
    ),
  );
  app.get("/healthz", (c) => c.json({ ok: true }));

  app.route(
    "/",
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl.origin, // no trailing slash: issuer must match exactly
      resourceServerUrl: resourceUrl,
      scopesSupported: ["t212:read"],
      resourceName: "Trading 212 (read-only)",
    }),
  );

  app.post("/authorize/login", async (c) => {
    c.header("Cache-Control", "no-store");
    const ip = clientIp(c);
    const form = await c.req.parseBody();
    const field = (k: string) => (typeof form[k] === "string" ? (form[k] as string).trim() : "");
    const requestId = field("request_id");
    const env = field("env") === "live" ? "live" : "demo";

    const result = (r: EventFields["app.auth.result"]) => event.set({ "app.auth.result": r });

    if (
      recentFailures(ip).length >= LOGIN_MAX_FAILURES ||
      recentGlobalFailures() >= LOGIN_MAX_GLOBAL_FAILURES
    ) {
      result("rate_limited");
      return c.html(
        <MessagePage
          title="Too many attempts"
          message="Too many failed logins from this address. Wait 15 minutes, then start again from your MCP client."
        />,
        429,
      );
    }

    const pending = provider.takePending(requestId);
    if (!pending) {
      result("expired_request");
      return c.html(
        <MessagePage
          title="Login link expired"
          message="This login request has expired. Start the connection again from your MCP client."
        />,
        400,
      );
    }
    const clientName = pending.client.client_name ?? "An MCP client";
    event.set({ "app.oauth.client_id": pending.client.client_id });
    const again = (error: string, status: 400 | 401 | 502) =>
      c.html(
        <LoginPage
          requestId={requestId}
          clientName={clientName}
          error={error}
          current={currentSummary()}
          env={env}
        />,
        status,
      );

    if (!verifyPassword(field("password"), deps.adminPasswordHash)) {
      failures.set(ip, [...recentFailures(ip), now()]);
      globalFailures.push(now());
      result("bad_password");
      return again("Wrong admin password.", 401);
    }
    failures.delete(ip);

    const apiKey = field("api_key");
    const apiSecret = field("api_secret");
    if (apiKey || apiSecret) {
      if (!apiKey || !apiSecret) return again("Enter both the API key and the API secret.", 400);
      const cred = { apiKey, apiSecret, env } as const;
      try {
        await createT212Client(cred, { fetch: deps.fetch }).accountSummary();
      } catch (err) {
        result(
          err instanceof T212Error && err.code === "unauthorized"
            ? "bad_t212_credentials"
            : "t212_error",
        );
        if (err instanceof T212Error && err.code === "unauthorized") {
          return again(`Trading 212 rejected these credentials for the ${env} account.`, 400);
        }
        if (err instanceof T212Error && err.code === "scope_missing") {
          return again(
            "This key is missing the Account data permission. Enable it in Trading 212.",
            400,
          );
        }
        return again(
          err instanceof T212Error ? err.message : "Could not reach Trading 212. Try again.",
          502,
        );
      }
      saveCredential(cred);
      provider.revokeAll();
      event.set({ "app.auth.credential_replaced": true, "app.t212.env": env });
    } else if (!loadCredential()) {
      result("missing_credentials");
      return again("Enter your Trading 212 API key and secret.", 400);
    }

    result("ok");
    return c.redirect(provider.completeAuthorization(requestId), 302);
  });

  app.all(
    "/mcp",
    bearerAuth({
      verifyToken: async (token, c) => {
        try {
          const info = await provider.verifyAccessToken(token);
          c.set("auth" as never, info as never);
          event.set({ "app.oauth.client_id": info.clientId });
          return true;
        } catch {
          return false;
        }
      },
      noAuthenticationHeader: {
        wwwAuthenticateHeader: `Bearer resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp", publicUrl).href}"`,
      },
      invalidAuthenticationHeader: {
        wwwAuthenticateHeader: `Bearer error="invalid_token", resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp", publicUrl).href}"`,
      },
      invalidTokenMessage: { error: "invalid_token" },
    }),
    async (c) => {
      // Stateless: one server + transport per request.
      const server = createMcpServer(getClient, "http");
      // JSON responses: the request (and its span) stays open until the tool result is ready.
      const transport = new StreamableHTTPTransport({ enableJsonResponse: true });
      await server.connect(transport);
      return transport.handleRequest(c);
    },
  );

  return { app, provider };
}
