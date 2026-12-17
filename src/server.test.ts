import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "./server.ts";
import { createT212Client } from "./t212/client.ts";

type Route = (url: URL, req: Request) => Response | undefined;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function connect(route: Route) {
  const calls: URL[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    calls.push(url);
    return route(url, req) ?? new Response("no route", { status: 500 });
  }) as typeof globalThis.fetch;
  const t212 = createT212Client({ apiKey: "k", apiSecret: "s", env: "demo" }, { fetch });
  const server = createMcpServer(() => t212, "stdio");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<{
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
      content: { type: string; text: string }[];
    }>;
  return { client, call, calls };
}

const P = "/api/v0/equity";

describe("MCP tools", () => {
  it("lists all 14 read tools", async () => {
    const { client } = await connect(() => undefined);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "get_account_summary",
        "get_dividends",
        "get_order",
        "get_order_history",
        "get_pie",
        "get_position",
        "get_transactions",
        "list_exchanges",
        "list_exports",
        "list_pending_orders",
        "list_pies",
        "list_positions",
        "request_export",
        "search_instruments",
      ].sort(),
    );
    expect(tools.find((t) => t.name === "list_pies")?.description).toMatch(/Deprecated upstream/);
  });

  it("get_account_summary returns structured content with the environment", async () => {
    const { call } = await connect((u) =>
      u.pathname === `${P}/account/summary` ? json({ id: 7, totalValue: 100 }) : undefined,
    );
    const r = await call("get_account_summary");
    expect(r.structuredContent).toEqual({ id: 7, totalValue: 100, environment: "demo" });
    expect(JSON.parse(r.content[0]?.text ?? "")).toEqual(r.structuredContent);
  });

  it("each simple tool hits its endpoint", async () => {
    const cases: [string, Record<string, unknown>, string, unknown, string][] = [
      ["list_positions", {}, `${P}/positions`, [{ quantity: 1 }], "positions"],
      ["list_pending_orders", {}, `${P}/orders`, [{ id: 1 }], "orders"],
      ["get_order", { id: 5 }, `${P}/orders/5`, { id: 5 }, "order"],
      ["list_exports", {}, `${P}/history/exports`, [{ reportId: 1 }], "reports"],
      ["list_exchanges", {}, `${P}/metadata/exchanges`, [{ id: 1 }], "exchanges"],
      ["list_pies", {}, `${P}/pies`, [{ id: 1 }], "pies"],
    ];
    for (const [tool, args, path, body, key] of cases) {
      const { call } = await connect((u) => (u.pathname === path ? json(body) : undefined));
      const r = await call(tool, args);
      expect(r.isError, tool).toBeFalsy();
      expect(r.structuredContent?.[key], tool).toEqual(body);
    }
  });

  it("get_pie returns the pie detail", async () => {
    const { call } = await connect((u) =>
      u.pathname === `${P}/pies/9` ? json({ settings: { id: 9 }, instruments: [] }) : undefined,
    );
    expect((await call("get_pie", { id: 9 })).structuredContent).toEqual({
      settings: { id: 9 },
      instruments: [],
    });
  });

  it("get_position filters by ticker and reports a missing position", async () => {
    const { call, calls } = await connect((u) =>
      u.pathname === `${P}/positions`
        ? json(u.searchParams.get("ticker") === "AAPL_US_EQ" ? [{ quantity: 3 }] : [])
        : undefined,
    );
    expect((await call("get_position", { ticker: "AAPL_US_EQ" })).structuredContent).toEqual({
      found: true,
      position: { quantity: 3 },
    });
    expect(calls[0]?.searchParams.get("ticker")).toBe("AAPL_US_EQ");
    expect((await call("get_position", { ticker: "ZZZZ_US_EQ" })).structuredContent).toEqual({
      found: false,
      message: "No open position for ZZZZ_US_EQ.",
    });
  });

  it("get_position reports a missing position when Trading 212 answers 404", async () => {
    // Live API returns 404 (not []) for a ticker with no open position.
    const { call } = await connect((u) =>
      u.pathname === `${P}/positions` ? new Response("", { status: 404 }) : undefined,
    );
    const r = await call("get_position", { ticker: "ZZZZ_US_EQ" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({
      found: false,
      message: "No open position for ZZZZ_US_EQ.",
    });
  });

  it("get_order and get_pie explain a 404 instead of a bare error", async () => {
    const { call } = await connect(() => new Response("", { status: 404 }));
    expect((await call("get_order", { id: 1 })).structuredContent).toEqual({
      found: false,
      message: "No pending order with id 1. Filled and cancelled orders are in get_order_history.",
    });
    expect((await call("get_pie", { id: 2 })).structuredContent).toEqual({
      found: false,
      message: "No pie with id 2. Use list_pies to see pie ids.",
    });
  });

  it("history tools page with maxPages and return nextCursor", async () => {
    for (const [tool, path] of [
      ["get_order_history", `${P}/history/orders`],
      ["get_dividends", `${P}/history/dividends`],
      ["get_transactions", `${P}/history/transactions`],
    ] as const) {
      const { call } = await connect((u) =>
        u.pathname === path
          ? json({ items: [{ n: 1 }], nextPagePath: `${path}?limit=50&cursor=abc` })
          : undefined,
      );
      const r = await call(tool, { maxPages: 1 });
      expect(r.structuredContent, tool).toEqual({
        items: [{ n: 1 }],
        nextCursor: "abc",
        pagesFetched: 1,
      });
    }
  });

  it("request_export posts the report request", async () => {
    let body: unknown;
    const { call } = await connect((u, req) => {
      if (u.pathname === `${P}/history/exports` && req.method === "POST") {
        void req.json().then((b) => {
          body = b;
        });
        return json({ reportId: 42 });
      }
    });
    const r = await call("request_export", {
      timeFrom: "2026-01-01T00:00:00Z",
      timeTo: "2026-12-01T00:00:00Z",
      includeInterest: false,
    });
    expect(r.structuredContent).toEqual({ reportId: 42 });
    await new Promise((r) => setTimeout(r, 0));
    expect(body).toEqual({
      timeFrom: "2026-01-01T00:00:00Z",
      timeTo: "2026-12-01T00:00:00Z",
      dataIncluded: {
        includeOrders: true,
        includeDividends: true,
        includeTransactions: true,
        includeInterest: false,
      },
    });
  });

  it("search_instruments filters locally and hits upstream once for two calls", async () => {
    const { call, calls } = await connect((u) =>
      u.pathname === `${P}/metadata/instruments`
        ? json([
            { ticker: "AAPL_US_EQ", name: "Apple", isin: "US0378331005" },
            { ticker: "MSFT_US_EQ", name: "Microsoft", isin: "US5949181045" },
          ])
        : undefined,
    );
    const a = await call("search_instruments", { query: "apple" });
    const b = await call("search_instruments", { query: "us5949" });
    expect(a.structuredContent).toEqual({
      total: 1,
      instruments: [{ ticker: "AAPL_US_EQ", name: "Apple", isin: "US0378331005" }],
    });
    expect(
      (b.structuredContent?.instruments as { ticker: string }[] | undefined)?.[0]?.ticker,
    ).toBe("MSFT_US_EQ");
    expect(calls).toHaveLength(1);
  });

  it("turns T212 errors into tool errors, not protocol errors", async () => {
    const { call } = await connect(
      () => new Response("Scope( portfolio ) missing for API key", { status: 403 }),
    );
    const r = await call("list_positions");
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain('"portfolio"');
  });
});
