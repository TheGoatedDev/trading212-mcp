// Opt-in: runs only with T212_SMOKE_KEY/SECRET set. Never in CI. GETs only. Catches spec drift.
import { describe, expect, it } from "vitest";
import { createT212Client } from "../src/t212/client.ts";

const key = process.env.T212_SMOKE_KEY;
const secret = process.env.T212_SMOKE_SECRET;
const env = process.env.T212_SMOKE_ENV === "live" ? "live" : "demo";

describe.skipIf(!key || !secret)(`${env} account smoke`, () => {
  const c = createT212Client({ apiKey: key ?? "", apiSecret: secret ?? "", env });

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

  it("reads exchanges and dividends", async () => {
    expect(Array.isArray(await c.exchanges())).toBe(true);
    expect(Array.isArray((await c.dividends({ maxPages: 1, limit: 5 })).items)).toBe(true);
  });
});
