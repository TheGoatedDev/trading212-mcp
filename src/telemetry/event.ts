import type { CallStats } from "../t212/client.ts";

export interface ToolEventMeta {
  tool: string;
  transport: "stdio" | "http";
  clientName?: string;
}

/** Wraps one MCP tool call. Telemetry lands in slice 4. */
export async function withToolEvent<T>(
  _meta: ToolEventMeta,
  fn: (setStats: (s: CallStats) => void) => Promise<T>,
): Promise<T> {
  return fn(() => {});
}
