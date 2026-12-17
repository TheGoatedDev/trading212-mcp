import { AsyncLocalStorage } from "node:async_hooks";
import createClient from "openapi-fetch";
import type { components, paths } from "./schema.d.ts";

export type T212Env = "live" | "demo";
export type Schemas = components["schemas"];

export interface T212Credential {
  apiKey: string;
  apiSecret: string;
  env: T212Env;
}

export type T212ErrorCode =
  | "unauthorized"
  | "scope_missing"
  | "not_found"
  | "bad_request"
  | "rate_limited"
  | "timeout"
  | "upstream";

export class T212Error extends Error {
  constructor(
    readonly code: T212ErrorCode,
    readonly status: number,
    message: string,
    readonly resetAt?: Date,
  ) {
    super(message);
    this.name = "T212Error";
  }
}

/** Per-call facts the telemetry layer reads; filled in by the fetch wrapper. */
export interface CallStats {
  endpoint?: string;
  statusCode?: number;
  rateLimitRemaining?: number;
  retryCount: number;
  pageCount: number;
  cacheHit?: boolean;
  callCount?: number;
  durationMs?: number;
}

export interface ClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Longest wait for a rate-limit reset before giving up (ms). */
  maxRetryWaitMs?: number;
}

export const BASE_URLS: Record<T212Env, string> = {
  live: "https://live.trading212.com",
  demo: "https://demo.trading212.com",
};

const TTL = {
  instruments: 60 * 60_000,
  exchanges: 60 * 60_000,
  summary: 5_000,
  positions: 5_000,
} as const;

export const MAX_PAGES = 10;
export const MAX_PAGE_SIZE = 50;

export function basicAuth(apiKey: string, apiSecret: string): string {
  return `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString("base64")}`;
}

function scopeFrom(text: string): string | undefined {
  return /Scope\(\s*([^)]+?)\s*\)/.exec(text)?.[1];
}

// openapi-fetch has already consumed the body, so the parsed error comes in separately.
function toError(res: Response, body: unknown): T212Error {
  const text = typeof body === "string" ? body : body ? JSON.stringify(body) : "";
  const reset = res.headers.get("x-ratelimit-reset");
  switch (res.status) {
    case 401:
      return new T212Error("unauthorized", 401, "Trading 212 rejected the API key or secret.");
    case 403: {
      const scope = scopeFrom(text);
      return new T212Error(
        "scope_missing",
        403,
        scope
          ? `The API key is missing the "${scope}" permission. Enable it on the key in Trading 212 settings.`
          : "The API key lacks the permission for this endpoint. Check the key's permissions in Trading 212 settings.",
      );
    }
    case 404:
      return new T212Error("not_found", 404, "Trading 212 returned 404 (not found).");
    case 400:
      return new T212Error(
        "bad_request",
        400,
        `Trading 212 rejected the request: ${text || "400"}`,
      );
    case 408:
      return new T212Error("timeout", 408, "Trading 212 timed out. Try again.");
    case 429: {
      const resetAt = reset ? new Date(Number(reset) * 1000) : undefined;
      return new T212Error(
        "rate_limited",
        429,
        `Trading 212 rate limit hit.${resetAt ? ` Resets at ${resetAt.toISOString()}.` : ""}`,
        resetAt,
      );
    }
    default:
      return new T212Error("upstream", res.status, `Trading 212 returned ${res.status}.`);
  }
}

export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` to continue; null when there is no more data. */
  nextCursor: string | null;
  pagesFetched: number;
}

export interface PageQuery {
  cursor?: string;
  limit?: number;
  maxPages?: number;
}

export function createT212Client(cred: T212Credential, opts: ClientOptions = {}) {
  const baseFetch = opts.fetch ?? globalThis.fetch;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const maxWait = opts.maxRetryWaitMs ?? 5_000;
  const cache = new Map<string, { until: number; value: unknown }>();
  // Per-tool-call stats; AsyncLocalStorage keeps concurrent HTTP calls from clobbering each other.
  const statsStore = new AsyncLocalStorage<CallStats>();
  const st = (): CallStats => statsStore.getStore() ?? { retryCount: 0, pageCount: 0 };

  // GETs retry once after a short rate-limit reset; POSTs never retry (T212 orders/exports are not idempotent).
  const fetchWithRetry: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    st().endpoint = `${req.method} ${url.pathname}`;
    const started = performance.now();
    const timed = async () => {
      const r = await baseFetch(req.clone());
      st().callCount = (st().callCount ?? 0) + 1;
      return r;
    };
    let res = await timed();
    if (res.status === 429 && req.method === "GET") {
      const reset = Number(res.headers.get("x-ratelimit-reset"));
      const wait = reset ? reset * 1000 - now() : Number.POSITIVE_INFINITY;
      if (wait <= maxWait) {
        await sleep(Math.max(wait, 0) + 50);
        st().retryCount++;
        res = await timed();
      }
    }
    st().durationMs = Math.round((st().durationMs ?? 0) + performance.now() - started);
    st().statusCode = res.status;
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (remaining !== null) st().rateLimitRemaining = Number(remaining);
    return res;
  };

  const api = createClient<paths>({
    baseUrl: BASE_URLS[cred.env],
    headers: { Authorization: basicAuth(cred.apiKey, cred.apiSecret) },
    fetch: fetchWithRetry,
  });

  async function run<T>(
    fn: () => Promise<{ data?: T; error?: unknown; response: Response }>,
  ): Promise<T> {
    const { data, error, response } = await fn();
    if (!response.ok) throw toError(response, error);
    return data as T;
  }

  async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && hit.until > now()) {
      st().cacheHit = true;
      return hit.value as T;
    }
    st().cacheHit = false;
    const value = await fn();
    cache.set(key, { until: now() + ttl, value });
    return value;
  }

  async function paged<T>(
    q: PageQuery,
    fetchPage: (
      query: Record<string, string | number>,
    ) => Promise<{ items?: T[]; nextPagePath?: string | null }>,
    extra: Record<string, string | number | undefined>,
  ): Promise<Page<T>> {
    const maxPages = Math.min(Math.max(q.maxPages ?? 3, 1), MAX_PAGES);
    const limit = Math.min(Math.max(q.limit ?? MAX_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    let query: Record<string, string | number> = { limit };
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) query[k] = v;
    if (q.cursor) query.cursor = q.cursor;
    const items: T[] = [];
    let next: string | null = null;
    let pages = 0;
    while (pages < maxPages) {
      const page = await fetchPage(query);
      pages++;
      st().pageCount = pages;
      items.push(...(page.items ?? []));
      next = page.nextPagePath ?? null;
      if (!next) break;
      // nextPagePath carries every query param for the next page (cursor, limit, filters).
      query = Object.fromEntries(new URL(next, BASE_URLS[cred.env]).searchParams);
    }
    const nextCursor = next ? new URL(next, BASE_URLS[cred.env]).searchParams.get("cursor") : null;
    return { items, nextCursor, pagesFetched: pages };
  }

  /** Runs one tool's worth of T212 calls and reports stats once. */
  async function track<T>(fn: () => Promise<T>, onStats?: (s: CallStats) => void): Promise<T> {
    const stats: CallStats = { retryCount: 0, pageCount: 0 };
    try {
      return await statsStore.run(stats, fn);
    } finally {
      onStats?.(stats);
    }
  }

  return {
    env: cred.env,
    track,

    accountSummary: () =>
      cached("summary", TTL.summary, () => run(() => api.GET("/api/v0/equity/account/summary"))),

    positions: (ticker?: string) =>
      ticker
        ? run(() => api.GET("/api/v0/equity/positions", { params: { query: { ticker } } }))
        : cached("positions", TTL.positions, () => run(() => api.GET("/api/v0/equity/positions"))),

    pendingOrders: () => run(() => api.GET("/api/v0/equity/orders")),

    order: (id: number) =>
      run(() => api.GET("/api/v0/equity/orders/{id}", { params: { path: { id } } })),

    orderHistory: (q: PageQuery & { ticker?: string }) =>
      paged<Schemas["HistoricalOrder"]>(
        q,
        (query) =>
          run(() =>
            api.GET("/api/v0/equity/history/orders", {
              params: { query: query as { cursor?: number; ticker?: string; limit?: number } },
            }),
          ),
        { ticker: q.ticker },
      ),

    dividends: (q: PageQuery & { ticker?: string }) =>
      paged<Schemas["HistoryDividendItem"]>(
        q,
        (query) =>
          run(() =>
            api.GET("/api/v0/equity/history/dividends", {
              params: { query: query as { cursor?: number; ticker?: string; limit?: number } },
            }),
          ),
        { ticker: q.ticker },
      ),

    transactions: (q: PageQuery & { time?: string }) =>
      paged<Schemas["HistoryTransactionItem"]>(
        q,
        (query) =>
          run(() =>
            api.GET("/api/v0/equity/history/transactions", {
              params: { query: query as { cursor?: string; time?: string; limit?: number } },
            }),
          ),
        { time: q.time },
      ),

    exports: () => run(() => api.GET("/api/v0/equity/history/exports")),

    requestExport: (body: Schemas["PublicReportRequest"]) =>
      run(() => api.POST("/api/v0/equity/history/exports", { body })),

    instruments: () =>
      cached("instruments", TTL.instruments, () =>
        run(() => api.GET("/api/v0/equity/metadata/instruments")),
      ),

    exchanges: () =>
      cached("exchanges", TTL.exchanges, () =>
        run(() => api.GET("/api/v0/equity/metadata/exchanges")),
      ),

    pies: () => run(() => api.GET("/api/v0/equity/pies")),

    pie: (id: number) =>
      run(() => api.GET("/api/v0/equity/pies/{id}", { params: { path: { id } } })),
  };
}

export type T212Client = ReturnType<typeof createT212Client>;
