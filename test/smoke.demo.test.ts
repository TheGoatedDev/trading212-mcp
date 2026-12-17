// Opt-in: runs only with demo credentials set. Never in CI. Catches drift between the spec and the live API.
import { describe, expect, it } from "vitest";
import { createT212Client } from "../src/t212/client.ts";

const key = process.env.T212_DEMO_KEY;
const secret = process.env.T212_DEMO_SECRET;

describe.skipIf(!key || !secret)("demo account smoke", () => {
  const c = createT212Client({ apiKey: key ?? "", apiSecret: secret ?? "", env: "demo" });

  it("reads the account summary", async () => {
    const s = await c.accountSummary();
    expect(typeof s.id).toBe("number");
    expect(s.currency).toMatch(/^[A-Z]{3}$/);
  });

  it("reads positions, pending orders and one history page", async () => {
    expect(Array.isArray(await c.positions())).toBe(true);
    expect(Array.isArray(await c.pendingOrders())).toBe(true);
    const page = await c.orderHistory({ maxPages: 1, limit: 5 });
    expect(Array.isArray(page.items)).toBe(true);
  });
});
