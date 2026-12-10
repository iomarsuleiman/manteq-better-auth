// SPDX-License-Identifier: MIT
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";

import { manteq, type ManteqClient } from "../src/index.js";
import { isEntitled, manteqFormRoutes, toSubscriptionSummary } from "../src/ui.js";

// The registry components post plain forms; these handlers turn them into plugin calls.
const checkoutInputs: Record<string, unknown>[] = [];
const client = {
  customers: {
    create: async (input: { external_reference: string; email: string }) => ({ id: "cus_1", object: "customer", email: input.email, name: null, external_reference: input.external_reference, created_at: "", created: true, linked: false }),
    update: async () => { throw Object.assign(new Error("Not found"), { status: 404 }); },
  },
  checkouts: { create: async (input: Record<string, unknown>) => (checkoutInputs.push(input), { id: "chk_1", url: "https://pay.example/chk_1" }) },
  customerPortal: { createSession: async () => ({ url: "https://portal.example/cus_1", expires_at: "" }) },
  subscriptions: { list: async () => ({ data: [] }) },
  entitlements: { check: async (i: { feature: string }) => ({ allowed: i.feature === "exports", limit: null, expires_at: null }), forCustomer: async () => ({ data: [] }) },
  usage: { record: async () => ({}) },
} as unknown as ManteqClient;

function makeAuth() {
  const db: Record<string, Record<string, unknown>[]> = { user: [], session: [], account: [], verification: [] };
  return betterAuth({
    baseURL: "http://localhost:3000",
    secret: "better-auth-secret-for-tests-only-0123456789",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    plugins: [manteq({ client, products: [{ slug: "pro", priceId: "price_pro" }] })],
  });
}

const form = (fields: Record<string, string>, headers = new Headers()) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return new Request("http://localhost:3000/api/manteq/checkout", { method: "POST", body, headers });
};

describe("registry wiring", () => {
  it("redirects a signed-in buyer to checkout and the portal, and a signed-out one to sign in", async () => {
    const auth = makeAuth();
    const routes = manteqFormRoutes(auth, { signInPath: "/login" });
    const out = await routes.checkout(form({ price_id: "price_pro" }));
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("http://localhost:3000/login");

    const res = await auth.api.signUpEmail({ body: { email: "mona@example.com", password: "correct-horse-battery", name: "Mona" }, returnHeaders: true });
    const headers = new Headers({ cookie: res.headers.get("set-cookie")!.split(";")[0] });
    const ok = await routes.checkout(form({ price_id: "price_pro" }, headers));
    expect([ok.status, ok.headers.get("location")]).toEqual([303, "https://pay.example/chk_1"]);
    expect((await routes.checkout(form({ price_id: "price_other" }, headers))).status).toBe(400);
    expect((await routes.checkout(form({ price_id: "price_pro", quantity: "3" }, headers))).status).toBe(303);
    expect(checkoutInputs.at(-1)).toMatchObject({ price_id: "price_pro", quantity: 3 });
    expect((await routes.checkout(form({ price_id: "price_pro", quantity: "-1" }, headers))).status).toBe(400);
    const portal = await routes.portal(form({}, headers));
    expect([portal.status, portal.headers.get("location")]).toEqual([303, "https://portal.example/cus_1"]);

    expect(await isEntitled(auth, headers, "exports")).toBe(true);
    expect(await isEntitled(auth, headers, "reports")).toBe(false);
    expect(await isEntitled(auth, new Headers(), "exports")).toBe(false);
  });

  it("maps API subscriptions to the subscription card, live ones first", () => {
    expect(toSubscriptionSummary([])).toBeNull();
    const summary = toSubscriptionSummary(
      [
        { status: "canceled", amount: 1000, currency: "EGP", price_id: "price_old", current_period_end: "2026-01-01T00:00:00Z" },
        { status: "past_due", amount: 19_900, currency: "EGP", interval: "month", price_id: "price_pro", current_period_end: "2026-03-10T09:00:00Z", cancel_at_period_end: true },
      ],
      { planName: (id) => (id === "price_pro" ? "Pro" : "Other") },
    );
    expect(summary).toEqual({ planName: "Pro", status: "past_due", amountLabel: expect.stringMatching(/^EGP\s199\.00 \/ month$/), periodEnd: "Mar 10, 2026", cancelAtPeriodEnd: true });
  });
});
