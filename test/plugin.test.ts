// SPDX-License-Identifier: MIT
import { createHmac } from "node:crypto";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { organization } from "better-auth/plugins/organization";
import { beforeEach, describe, expect, it } from "vitest";

import { backfillManteqCustomers, manteq, type ManteqClient, type ManteqEvent } from "../src/index.js";

// An in-memory stand-in for the Manteq API with the same customer rules:
// one customer per external reference, email unique per account, and linking
// of an existing customer with no reference.
function fakeManteq() {
  const customers = new Map<string, { id: string; object: "customer"; email: string; name: string | null; external_reference: string | null; created_at: string }>();
  const calls: { op: string; input: unknown }[] = [];
  let down = false;
  let seq = 0;
  const guard = () => {
    if (down) throw Object.assign(new Error("fetch failed"), { status: undefined });
  };
  const find = (idOrRef: string) => [...customers.values()].find((c) => c.id === idOrRef || c.external_reference === idOrRef);
  const client: ManteqClient = {
    customers: {
      async create(input) {
        guard();
        calls.push({ op: "customers.create", input });
        const existing = find(input.external_reference);
        if (existing) return { ...existing, created: false, linked: false };
        const byEmail = [...customers.values()].find((c) => c.email === input.email);
        if (byEmail?.external_reference) throw Object.assign(new Error("Email taken"), { status: 409, code: "email_taken" });
        if (byEmail) {
          byEmail.external_reference = input.external_reference;
          return { ...byEmail, created: false, linked: true };
        }
        const c = { id: `cus_${++seq}`, object: "customer" as const, email: input.email, name: input.name ?? null, external_reference: input.external_reference, created_at: "2026-01-01T00:00:00Z" };
        customers.set(c.id, c);
        return { ...c, created: true, linked: false };
      },
      async update(idOrRef, input) {
        guard();
        calls.push({ op: "customers.update", input: { idOrRef, ...input } });
        const c = find(idOrRef);
        if (!c) throw Object.assign(new Error("Not found"), { status: 404 });
        Object.assign(c, input);
        return c;
      },
    },
    checkouts: {
      async create(input) {
        guard();
        calls.push({ op: "checkouts.create", input });
        return { id: `chk_${++seq}`, url: `https://pay.example/chk_${seq}` };
      },
    },
    customerPortal: {
      async createSession(input) {
        guard();
        calls.push({ op: "portal", input });
        return { url: "https://portal.example/x", expires_at: "2026-01-01T01:00:00Z" };
      },
    },
    subscriptions: { async list(params) { guard(); calls.push({ op: "subscriptions.list", input: params }); return { data: [{ id: "sub_1", status: "active" }] }; } },
    entitlements: {
      async check(input) {
        guard();
        calls.push({ op: "entitlements.check", input });
        return { allowed: input.feature === "exports", limit: null, expires_at: null };
      },
      async forCustomer(id) { guard(); return { data: [{ feature: "exports", allowed: true, customer: id }] }; },
    },
    usage: { async record(events, opts) { guard(); calls.push({ op: "usage.record", input: { events, opts } }); return {}; } },
  };
  return { client, customers, calls, setDown: (v: boolean) => { down = v; } };
}

const SECRET = "whsec_" + Buffer.from("better-auth-test-key").toString("base64");

function makeAuth(fake: ReturnType<typeof fakeManteq>, opts: Partial<Parameters<typeof manteq>[0]> = {}, events: ManteqEvent[] = []) {
  const db: Record<string, Record<string, unknown>[]> = { user: [], session: [], account: [], verification: [], organization: [], member: [], invitation: [] };
  return betterAuth({
    baseURL: "http://localhost:3000",
    secret: "better-auth-secret-for-tests-only-0123456789",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    trustedOrigins: ["https://app.example"],
    plugins: [
      organization(),
      manteq({
        client: fake.client,
        products: [{ slug: "pro", priceId: "price_pro" }],
        successUrl: "http://localhost:3000/billing/success",
        webhooks: { secret: SECRET, onEvent: (e) => { events.push(e); } },
        ...opts,
      }),
    ],
  });
}

async function signUp(auth: ReturnType<typeof makeAuth>, email: string, name = "Test User") {
  const res = await auth.api.signUpEmail({ body: { email, password: "correct-horse-battery", name }, returnHeaders: true });
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  return { user: res.response.user, headers: new Headers({ cookie }) };
}

let fake: ReturnType<typeof fakeManteq>;
beforeEach(() => { fake = fakeManteq(); });

describe("identity", () => {
  it("creates one customer at signup keyed by the user id, not the email", async () => {
    const auth = makeAuth(fake);
    const { user } = await signUp(auth, "mona@example.com", "Mona");
    expect([...fake.customers.values()]).toEqual([expect.objectContaining({ email: "mona@example.com", name: "Mona", external_reference: user.id })]);
  });

  it("never blocks signup when Manteq is down, and creates the customer on first use", async () => {
    const auth = makeAuth(fake);
    fake.setDown(true);
    const { headers } = await signUp(auth, "down@example.com");
    expect(fake.customers.size).toBe(0);
    fake.setDown(false);
    await auth.api.manteqCheckout({ headers, body: { slug: "pro" } });
    expect(fake.customers.size).toBe(1);
  });

  it("keeps the customer's email and name in step with profile changes", async () => {
    const auth = makeAuth(fake);
    const { user, headers } = await signUp(auth, "a@example.com", "A");
    await auth.api.updateUser({ headers, body: { name: "Alice" } });
    expect(fake.customers.get("cus_1")).toMatchObject({ name: "Alice", external_reference: user.id });
  });

  it("backfills users who existed before the plugin, linking matching customers", async () => {
    const plain = fakeManteq();
    const auth = makeAuth(plain, { createCustomerOnSignUp: false });
    await signUp(auth, "one@example.com");
    await signUp(auth, "two@example.com");
    plain.customers.set("cus_old", { id: "cus_old", object: "customer", email: "two@example.com", name: null, external_reference: null, created_at: "2025-01-01T00:00:00Z" });
    const first = await backfillManteqCustomers(auth, { client: plain.client, batchSize: 1 });
    expect(first).toMatchObject({ processed: 2, created: 1, linked: 1, failed: [] });
    const again = await backfillManteqCustomers(auth, { client: plain.client });
    expect(again).toMatchObject({ processed: 2, created: 0, linked: 0 });
    expect(plain.customers.size).toBe(2);
  });
});

describe("checkout and portal", () => {
  it("starts checkout for the signed-in user with their reference and refuses unknown products", async () => {
    const auth = makeAuth(fake);
    const { user, headers } = await signUp(auth, "buyer@example.com");
    const res = await auth.api.manteqCheckout({ headers, body: { slug: "pro", couponCode: "SAVE10" } });
    expect(res.url).toMatch(/^https:\/\/pay\.example\//);
    expect(fake.calls.find((c) => c.op === "checkouts.create")?.input).toEqual({
      price_id: "price_pro", coupon_code: "SAVE10", customer_email: "buyer@example.com", customer_reference: user.id, success_url: "http://localhost:3000/billing/success",
    });
    await expect(auth.api.manteqCheckout({ headers, body: { priceId: "price_secret" } })).rejects.toMatchObject({ status: "BAD_REQUEST" });
    await expect(auth.api.manteqCheckout({ headers, body: { slug: "pro", successUrl: "https://evil.example/x" } })).rejects.toMatchObject({ status: "BAD_REQUEST" });
    expect((await auth.api.manteqCheckout({ headers, body: { slug: "pro", successUrl: "https://app.example/done" } })).url).toBeTruthy();
  });

  it("requires a session", async () => {
    const auth = makeAuth(fake);
    await expect(auth.api.manteqCheckout({ headers: new Headers(), body: { slug: "pro" } })).rejects.toMatchObject({ status: "UNAUTHORIZED" });
    await expect(auth.api.manteqPortal({ headers: new Headers(), body: {} })).rejects.toMatchObject({ status: "UNAUTHORIZED" });
  });

  it("opens the portal for the user's own customer only", async () => {
    const auth = makeAuth(fake);
    const { headers } = await signUp(auth, "p@example.com");
    expect(await auth.api.manteqPortal({ headers, body: {} })).toMatchObject({ url: "https://portal.example/x" });
    expect(fake.calls.find((c) => c.op === "portal")?.input).toEqual({ customer_id: "cus_1" });
  });

  it("reports an outage as a retryable 503", async () => {
    const auth = makeAuth(fake);
    const { headers } = await signUp(auth, "o@example.com");
    fake.setDown(true);
    await expect(auth.api.manteqPortal({ headers, body: {} })).rejects.toMatchObject({ status: "SERVICE_UNAVAILABLE" });
  });
});

describe("organizations", () => {
  it("bills an organization only for members with a billing role", async () => {
    const auth = makeAuth(fake, { billing: "organization" });
    const owner = await signUp(auth, "owner@example.com");
    const member = await signUp(auth, "member@example.com");
    const outsider = await signUp(auth, "outsider@example.com");
    const org = await auth.api.createOrganization({ headers: owner.headers, body: { name: "Acme", slug: "acme" } });
    await auth.api.addMember({ body: { organizationId: org!.id, userId: member.user.id, role: "member" } });

    await auth.api.manteqCheckout({ headers: owner.headers, body: { slug: "pro", referenceId: org!.id } });
    expect(fake.calls.find((c) => c.op === "checkouts.create")?.input).toMatchObject({ customer_reference: `org:${org!.id}` });
    expect([...fake.customers.values()]).toEqual([expect.objectContaining({ name: "Acme", external_reference: `org:${org!.id}` })]);

    await expect(auth.api.manteqCheckout({ headers: member.headers, body: { slug: "pro", referenceId: org!.id } })).rejects.toMatchObject({ status: "FORBIDDEN" });
    // Any member can check the organization's features; outsiders cannot.
    expect(await auth.api.manteqEntitlement({ headers: member.headers, query: { feature: "exports", referenceId: org!.id } })).toMatchObject({ allowed: true });
    await expect(auth.api.manteqEntitlement({ headers: outsider.headers, query: { feature: "exports", referenceId: org!.id } })).rejects.toMatchObject({ status: "FORBIDDEN" });
    await expect(auth.api.manteqState({ headers: member.headers, query: { referenceId: org!.id } })).rejects.toMatchObject({ status: "FORBIDDEN" });
    await expect(auth.api.manteqPortal({ headers: outsider.headers, body: { referenceId: org!.id } })).rejects.toMatchObject({ status: "FORBIDDEN" });
    await expect(auth.api.manteqPortal({ headers: outsider.headers, body: {} })).rejects.toMatchObject({ status: "BAD_REQUEST" });
  });
});

describe("entitlements, state and usage", () => {
  it("checks features server-side and fails closed", async () => {
    const auth = makeAuth(fake);
    const { headers } = await signUp(auth, "e@example.com");
    expect(await auth.api.manteqEntitlement({ headers, query: { feature: "exports" } })).toMatchObject({ allowed: true });
    expect(await auth.api.manteqEntitlement({ headers, query: { feature: "api" } })).toMatchObject({ allowed: false });
    fake.setDown(true);
    expect(await auth.api.manteqEntitlement({ headers, query: { feature: "exports" } })).toMatchObject({ allowed: false });
  });

  it("returns the customer's subscriptions and entitlements", async () => {
    const auth = makeAuth(fake);
    const { headers } = await signUp(auth, "s@example.com");
    expect(await auth.api.manteqState({ headers, query: {} })).toMatchObject({ customer: { id: "cus_1" }, subscriptions: [{ id: "sub_1" }], entitlements: [{ feature: "exports" }] });
  });

  it("scopes usage event ids to the customer so retries are deduplicated per customer", async () => {
    const auth = makeAuth(fake);
    const { headers } = await signUp(auth, "u@example.com");
    await auth.api.manteqUsage({ headers, body: { meter: "api_calls", quantity: 3, eventId: "req_1" } });
    expect(fake.calls.find((c) => c.op === "usage.record")?.input).toEqual({
      events: [{ meter: "api_calls", event_id: "cus_1:req_1", customer_id: "cus_1", quantity: 3 }],
      opts: { idempotencyKey: "better-auth:usage:cus_1:req_1" },
    });
  });
});

describe("webhooks", () => {
  function signed(body: string, at = Math.floor(Date.now() / 1000), id = "msg_1") {
    const sig = createHmac("sha256", Buffer.from(SECRET.slice(6), "base64")).update(`${id}.${at}.${body}`).digest("base64");
    return new Request("http://localhost:3000/api/auth/manteq/webhooks", {
      method: "POST",
      headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": `v1,${sig}` },
      body,
    });
  }

  it("delivers verified events and rejects forged, tampered and replayed ones", async () => {
    const events: ManteqEvent[] = [];
    const auth = makeAuth(fake, {}, events);
    const body = JSON.stringify({ id: "evt_1", type: "subscription.active", data: { id: "sub_1" } });
    expect((await auth.handler(signed(body))).status).toBe(200);
    expect(events).toEqual([expect.objectContaining({ type: "subscription.active" })]);

    const tampered = signed(body);
    const forged = new Request(tampered.url, { method: "POST", headers: tampered.headers, body: body.replace("sub_1", "sub_2") });
    expect((await auth.handler(forged)).status).toBe(400);
    expect((await auth.handler(signed(body, Math.floor(Date.now() / 1000) - 3600))).status).toBe(400);
    expect(events).toHaveLength(1);
  });
});
