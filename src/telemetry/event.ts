import { AsyncLocalStorage } from "node:async_hooks";
import { type Span, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { CallStats } from "../t212/client.ts";
import type { EventFields } from "./fields.ts";

const tracer = trace.getTracer("trading212-mcp");
const root = new AsyncLocalStorage<Span>();

/** Adds fields to the current unit of work's root span (the wide event), from any depth. */
export const event = {
  set(fields: Partial<EventFields>) {
    const span = root.getStore();
    if (!span) return;
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) span.setAttribute(k, v);
  },
};

/** Marks `span` as the wide event for everything that runs inside `fn`. */
export function asRootEvent<T>(span: Span | undefined, fn: () => T): T {
  return span ? root.run(span, fn) : fn();
}

export interface ToolEventMeta {
  tool: string;
  transport: "stdio" | "http";
  clientName?: string;
}

function statsFields(s: CallStats): Partial<EventFields> {
  return {
    "app.t212.endpoint": s.endpoint,
    "app.t212.status_code": s.statusCode,
    "app.t212.ratelimit_remaining": s.rateLimitRemaining,
    "app.t212.retry_count": s.retryCount,
    "app.t212.page_count": s.pageCount || undefined,
    "app.cache.hit": s.cacheHit,
    "app.http_client.call_count": s.callCount,
    "app.http_client.duration_ms": s.durationMs,
  };
}

/**
 * One MCP tool call. Over HTTP the request span is already the wide event, so fields go there;
 * over stdio the tool call is the unit of work and gets its own root span.
 */
export async function withToolEvent<T>(
  meta: ToolEventMeta,
  fn: (setStats: (s: CallStats) => void) => Promise<T>,
): Promise<T> {
  const fields: Partial<EventFields> = {
    "app.mcp.tool": meta.tool,
    "app.mcp.transport": meta.transport,
    "app.mcp.client_name": meta.clientName,
  };
  const setStats = (s: CallStats) => event.set(statsFields(s));
  const run = async () => {
    event.set(fields);
    const result = await fn(setStats);
    if ((result as { isError?: boolean }).isError) event.set({ "app.mcp.tool_error": true });
    return result;
  };
  if (root.getStore()) return run();
  return tracer.startActiveSpan(`mcp.tool ${meta.tool}`, { kind: SpanKind.SERVER }, (span) =>
    root.run(span, async () => {
      try {
        return await run();
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.setAttribute("error.type", (err as Error).name ?? "Error");
        throw err;
      } finally {
        span.end();
      }
    }),
  );
}
