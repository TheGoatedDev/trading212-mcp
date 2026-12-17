import { describe, expect, it, vi } from "vitest";
import { basicAuth, createT212Client, T212Error } from "./client.ts";

const cred = { apiKey: "KEY", apiSecret: "SECRET", env: "demo" as const };

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    ...init,
  });
}

function fakeFetch(...responses: Response[]) {
  const calls: Request[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(new Request(input, init));
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

describe("T212 client", () => {
  it("sends HTTP Basic auth with key:secret to the env's base URL", async () => {
    const f = fakeFetch(json({ id: 1 }));
    const c = createT212Client(cred, { fetch: f.fetch });
    await c.accountSummary();
    expect(f.calls[0]?.headers.get("authorization")).toBe(
      `Basic ${Buffer.from("KEY:SECRET").toString("base64")}`,
    );
    expect(f.calls[0]?.url).toBe("https://demo.trading212.com/api/v0/equity/account/summary");
    expect(basicAuth("a", "b")).toBe("Basic YTpi");
  });

  it("retries a GET once when the rate limit resets within 5s", async () => {
    const now = 1_000_000_000_000;
    const f = fakeFetch(
      new Response("", { status: 429, headers: { "x-ratelimit-reset": String(now / 1000 + 2) } }),
      json([{ ticker: "AAPL_US_EQ" }], { headers: { "x-ratelimit-remaining": "0" } }),
    );
    const sleep = vi.fn(async () => {});
    const c = createT212Client(cred, { fetch: f.fetch, sleep, now: () => now });
    let stats: unknown;
    const res = await c.track(
      () => c.pendingOrders(),
      (s) => {
        stats = s;
      },
    );
    expect(res).toEqual([{ ticker: "AAPL_US_EQ" }]);
    expect(sleep).toHaveBeenCalledWith(2050);
    expect(stats).toMatchObject({ retryCount: 1, statusCode: 200, rateLimitRemaining: 0 });
  });

  it("returns a rate_limited error with the reset time when the wait is over 5s", async () => {
    const now = 1_000_000_000_000;
    const reset = now / 1000 + 50;
    const f = fakeFetch(
      new Response("", { status: 429, headers: { "x-ratelimit-reset": String(reset) } }),
    );
    const c = createT212Client(cred, { fetch: f.fetch, now: () => now, sleep: async () => {} });
    const err = await c.instruments().catch((e) => e);
    expect(err).toBeInstanceOf(T212Error);
    expect(err.code).toBe("rate_limited");
    expect(err.message).toContain(new Date(reset * 1000).toISOString());
    expect(f.calls).toHaveLength(1);
  });

  it("never retries a POST on 429", async () => {
    const now = 1_000_000_000_000;
    const f = fakeFetch(
      new Response("", { status: 429, headers: { "x-ratelimit-reset": String(now / 1000 + 1) } }),
    );
    const c = createT212Client(cred, { fetch: f.fetch, now: () => now, sleep: async () => {} });
    const err = await c.requestExport({ timeFrom: "2026-01-01T00:00:00Z" }).catch((e) => e);
    expect(err.code).toBe("rate_limited");
    expect(f.calls).toHaveLength(1);
  });

  it("serves cached instruments without a second fetch", async () => {
    const f = fakeFetch(json([{ ticker: "AAPL_US_EQ" }]));
    const c = createT212Client(cred, { fetch: f.fetch });
    await c.instruments();
    let hit: boolean | undefined;
    await c.track(
      () => c.instruments(),
      (s) => {
        hit = s.cacheHit;
      },
    );
    expect(f.calls).toHaveLength(1);
    expect(hit).toBe(true);
  });

  it("maps 403 scope errors to a message naming the scope", async () => {
    const f = fakeFetch(
      new Response("Scope( history:dividends ) missing for API key", { status: 403 }),
    );
    const c = createT212Client(cred, { fetch: f.fetch });
    const err = await c.dividends({}).catch((e) => e);
    expect(err.code).toBe("scope_missing");
    expect(err.message).toContain('"history:dividends"');
  });

  it("maps 401 to unauthorized", async () => {
    const f = fakeFetch(new Response("", { status: 401 }));
    const c = createT212Client(cred, { fetch: f.fetch });
    await expect(c.accountSummary()).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("follows nextPagePath up to maxPages and returns nextCursor", async () => {
    const f = fakeFetch(
      json({
        items: [{ id: 1 }],
        nextPagePath: "/api/v0/equity/history/orders?limit=50&cursor=111&ticker=AAPL_US_EQ",
      }),
      json({
        items: [{ id: 2 }],
        nextPagePath: "/api/v0/equity/history/orders?limit=50&cursor=222&ticker=AAPL_US_EQ",
      }),
    );
    const c = createT212Client(cred, { fetch: f.fetch });
    const page = await c.orderHistory({ ticker: "AAPL_US_EQ", maxPages: 2 });
    expect(page).toEqual({ items: [{ id: 1 }, { id: 2 }], nextCursor: "222", pagesFetched: 2 });
    const second = new URL(f.calls[1]?.url ?? "");
    expect(second.searchParams.get("cursor")).toBe("111");
    expect(second.searchParams.get("ticker")).toBe("AAPL_US_EQ");
  });

  it("stops paging when nextPagePath is null", async () => {
    const f = fakeFetch(json({ items: [{ id: 1 }], nextPagePath: null }));
    const c = createT212Client(cred, { fetch: f.fetch });
    const page = await c.dividends({ maxPages: 5 });
    expect(page).toEqual({ items: [{ id: 1 }], nextCursor: null, pagesFetched: 1 });
  });
});
