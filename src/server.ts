import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { MAX_PAGE_SIZE, MAX_PAGES, type T212Client, T212Error } from "./t212/client.ts";
import { event, withToolEvent } from "./telemetry/event.ts";

export type GetClient = (authInfo?: {
  clientId: string;
  extra?: Record<string, unknown>;
}) => T212Client | Promise<T212Client>;

type Json = Record<string, unknown>;

// src/ and dist/ both sit one level below package.json.
const pkg = createRequire(import.meta.url)("../package.json") as { version: string };

function ok(data: Json): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

const READ = { readOnlyHint: true, openWorldHint: true } as const;

/** Trading 212 answers 404 for an unknown id; turn that into a result the model can act on. */
async function orNotFound(p: Promise<Json>, message: string): Promise<Json> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof T212Error && err.code === "not_found") return { found: false, message };
    throw err;
  }
}

const paging = {
  cursor: z
    .string()
    .optional()
    .describe("Cursor from a previous call's nextCursor, to continue where it stopped."),
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe("Items per page (max 50)."),
  maxPages: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGES)
    .optional()
    .describe(
      "Pages to fetch in this call (default 3, max 10). Each page is 1 of 20 requests/min.",
    ),
};

export function createMcpServer(getClient: GetClient, transport: "stdio" | "http"): McpServer {
  const server = new McpServer({ name: "trading212-mcp", version: pkg.version });

  function tool<Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: Shape,
    run: (client: T212Client, args: z.infer<z.ZodObject<Shape>>) => Promise<Json>,
    annotations: Record<string, boolean> = READ,
  ) {
    server.registerTool(
      name,
      { description, inputSchema, annotations },
      // biome-ignore lint/suspicious/noExplicitAny: SDK callback generics don't line up with a generic Shape
      (async (args: any, extra: any) =>
        withToolEvent(
          { tool: name, transport, clientName: server.server.getClientVersion()?.name },
          async (setStats) => {
            const client = await getClient(extra?.authInfo);
            event.set({ "app.t212.env": client.env });
            try {
              return ok(await client.track(() => run(client, args), setStats));
            } catch (err) {
              if (err instanceof T212Error) {
                event.set({ "app.t212.error_code": err.code, "app.error.code": err.code });
                return { isError: true, content: [{ type: "text", text: err.message }] };
              }
              throw err;
            }
          },
        )) as never,
    );
  }

  tool(
    "get_account_summary",
    "Cash (available, reserved for orders, in pies), invested value, unrealised and realised P&L, and total account value, in the account's primary currency.",
    {},
    async (c) => ({ ...(await c.accountSummary()), environment: c.env }),
  );

  tool(
    "list_positions",
    "All open positions with quantity, average price paid, current price, current value, cost and unrealised P&L.",
    {},
    async (c) => ({ positions: await c.positions() }),
  );

  tool(
    "get_position",
    "One open position by Trading 212 ticker (e.g. AAPL_US_EQ). Use search_instruments to find a ticker.",
    { ticker: z.string().min(1).describe("Trading 212 ticker, e.g. AAPL_US_EQ") },
    async (c, { ticker }) => {
      const positions = await c.positions(ticker).catch((err) => {
        // Trading 212 answers 404, not [], for a ticker with no open position.
        if (err instanceof T212Error && err.code === "not_found") return [];
        throw err;
      });
      const [position] = positions;
      return position
        ? { found: true, position }
        : { found: false, message: `No open position for ${ticker}.` };
    },
  );

  tool("list_pending_orders", "Orders not yet filled, cancelled or expired.", {}, async (c) => ({
    orders: await c.pendingOrders(),
  }));

  tool(
    "get_order",
    "One pending order by id.",
    { id: z.number().int().describe("Order id") },
    async (c, { id }) =>
      orNotFound(
        c.order(id).then((order) => ({ order })),
        `No pending order with id ${id}. Filled and cancelled orders are in get_order_history.`,
      ),
  );

  tool(
    "get_order_history",
    "Filled, cancelled and rejected orders, newest first, with fills, prices and fees. Paginated.",
    { ticker: z.string().optional().describe("Only this ticker"), ...paging },
    async (c, args) => ({ ...(await c.orderHistory(args)) }),
  );

  tool(
    "get_dividends",
    "Paid-out dividends, newest first. Paginated.",
    { ticker: z.string().optional().describe("Only this ticker"), ...paging },
    async (c, args) => ({ ...(await c.dividends(args)) }),
  );

  tool(
    "get_transactions",
    "Cash movements in and out of the account: deposits, withdrawals, fees, transfers. Paginated.",
    {
      time: z.iso
        .datetime({ offset: true })
        .optional()
        .describe("Only transactions from this time (ISO 8601)."),
      ...paging,
    },
    async (c, args) => ({ ...(await c.transactions(args)) }),
  );

  tool(
    "list_exports",
    "CSV reports requested with request_export, with status and, once Finished, a downloadLink. Rate limit: 1 call/min.",
    {},
    async (c) => ({ reports: await c.exports() }),
  );

  tool(
    "request_export",
    "Ask Trading 212 to build a CSV report of account history for a time range. Does not change the account. Returns a reportId; poll list_exports for the download link. Rate limit: 1 call/30s.",
    {
      timeFrom: z.iso.datetime({ offset: true }).describe("Start (ISO 8601)"),
      timeTo: z.iso.datetime({ offset: true }).describe("End (ISO 8601)"),
      includeOrders: z.boolean().default(true),
      includeDividends: z.boolean().default(true),
      includeTransactions: z.boolean().default(true),
      includeInterest: z.boolean().default(true),
    },
    async (c, a) => ({
      ...(await c.requestExport({
        timeFrom: a.timeFrom,
        timeTo: a.timeTo,
        dataIncluded: {
          includeOrders: a.includeOrders,
          includeDividends: a.includeDividends,
          includeTransactions: a.includeTransactions,
          includeInterest: a.includeInterest,
        },
      })),
    }),
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  );

  tool(
    "search_instruments",
    "Find tradable instruments by ticker, name or ISIN (case-insensitive substring). Returns ticker, name, type, currency, ISIN.",
    {
      query: z
        .string()
        .min(1)
        .describe("Ticker, name or ISIN fragment, e.g. 'apple' or 'US0378331005'"),
      limit: z.number().int().min(1).max(100).default(20),
    },
    async (c, { query, limit }) => {
      const q = query.toLowerCase();
      const all = await c.instruments();
      const matches = all.filter((i) =>
        [i.ticker, i.name, i.shortName, i.isin].some((f) => f?.toLowerCase().includes(q)),
      );
      return { total: matches.length, instruments: matches.slice(0, limit) };
    },
  );

  tool(
    "list_exchanges",
    "Exchanges and their working schedules (open/close times).",
    {},
    async (c) => ({ exchanges: await c.exchanges() }),
  );

  tool(
    "list_pies",
    "All pies with cash, progress and result. Deprecated upstream: Trading 212 no longer updates the pies API, though it still works.",
    {},
    async (c) => ({ pies: await c.pies() }),
  );

  tool(
    "get_pie",
    "One pie's settings and instruments. Deprecated upstream: Trading 212 no longer updates the pies API, though it still works.",
    { id: z.number().int().describe("Pie id") },
    async (c, { id }) =>
      orNotFound(
        c.pie(id).then((pie) => ({ ...pie })),
        `No pie with id ${id}. Use list_pies to see pie ids.`,
      ),
  );

  return server;
}
