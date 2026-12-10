// SPDX-License-Identifier: MIT
// Copyright 2026 Wareed

import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth";
import * as z from "zod";

import type { ManteqClient, ManteqEvent } from "./types.js";
import { verifyManteqWebhook } from "./webhook.js";

export type { ManteqClient, ManteqEvent } from "./types.js";
export { verifyManteqWebhook } from "./webhook.js";
export { manteqSeatHooks, type ManteqSeatClient, type ManteqSeatOptions } from "./seats.js";

type Subject = { kind: "user" | "organization"; id: string; email: string; name: string | null };

export type ManteqPluginOptions = {
  /** A Manteq SDK client created on the server with your secret API key. */
  client: ManteqClient;
  /** Create the Manteq customer when a user signs up. Default true. Failures never block signup; the customer is created on first use instead. */
  createCustomerOnSignUp?: boolean;
  /** Who pays. "user" bills each person; "organization" bills organizations from the organization plugin. Default "user". */
  billing?: "user" | "organization";
  /** Turns a Better Auth id into the external reference stored on the Manteq customer. Default: the user id, or "org:" + organization id. */
  reference?: (subject: { kind: "user" | "organization"; id: string }) => string;
  /** Email for an organization's customer. Default: the email of the member who starts the first checkout. Manteq customers need distinct emails per mode. */
  organizationEmail?: (organization: { id: string; name: string }, actingUser: { id: string; email: string }) => string | Promise<string>;
  /** Member roles allowed to manage an organization's billing. Default owner and admin. */
  billingRoles?: string[];
  /** Products or prices that checkout may sell, by slug. Requests for anything else are refused. */
  products?: { slug: string; priceId: string }[];
  /** Where checkout returns on success, unless the request names a URL on the auth base URL or a trusted origin. */
  successUrl?: string;
  /** Verified Manteq webhooks at POST /api/auth/manteq/webhooks. */
  webhooks?: {
    /** Signing secret from the Manteq dashboard (whsec_...). */
    secret: string;
    /** Called once per verified delivery. Throw to make Manteq retry. */
    onEvent: (event: ManteqEvent, context: { webhookId: string }) => void | Promise<void>;
    toleranceSeconds?: number;
  };
};

const checkoutBody = z.object({
  slug: z.string().min(1).max(100).optional(),
  priceId: z.string().min(1).max(100).optional(),
  quantity: z.number().int().min(1).max(10_000).optional(),
  couponCode: z.string().min(1).max(64).optional(),
  successUrl: z.string().url().optional(),
  referenceId: z.string().min(1).max(200).optional(),
});

const portalBody = z.object({ returnUrl: z.string().url().optional(), referenceId: z.string().min(1).max(200).optional() });
const usageBody = z.object({
  meter: z.string().min(1).max(64),
  quantity: z.number().min(0),
  eventId: z.string().min(1).max(200),
  referenceId: z.string().min(1).max(200).optional(),
});
const referenceQuery = z.object({ referenceId: z.string().min(1).max(200).optional() });
const entitlementQuery = z.object({ feature: z.string().min(1).max(64), referenceId: z.string().min(1).max(200).optional() });

type EndpointCtx = {
  context: {
    session: { user: { id: string; email: string; name?: string | null }; session: { activeOrganizationId?: string | null } };
    adapter: {
      findOne: <T>(args: { model: string; where: { field: string; value: string }[] }) => Promise<T | null>;
    };
    baseURL: string;
    trustedOrigins: string[];
  };
};

export const manteq = (options: ManteqPluginOptions) => {
  const client = options.client;
  const reference = options.reference ?? ((s) => (s.kind === "organization" ? `org:${s.id}` : s.id));
  const billingRoles = new Set(options.billingRoles ?? ["owner", "admin"]);

  async function ensureCustomer(subject: Subject) {
    const ref = reference(subject);
    return client.customers.create({ external_reference: ref, email: subject.email, name: subject.name }, { idempotencyKey: `better-auth:customer:${ref}:${subject.email}` });
  }

  // Resolves who is paying for this request from the verified session. Any
  // member may check an organization's entitlements; managing its billing
  // needs a billing role.
  async function subjectFor(ctx: EndpointCtx, referenceId: string | undefined, access: "manage" | "member" = "manage"): Promise<Subject> {
    const user = ctx.context.session.user;
    const orgId = options.billing === "organization" ? referenceId ?? ctx.context.session.session.activeOrganizationId ?? undefined : referenceId;
    if (!orgId || orgId === user.id) {
      if (options.billing === "organization") throw new APIError("BAD_REQUEST", { message: "Choose an organization to bill." });
      return { kind: "user", id: user.id, email: user.email, name: user.name ?? null };
    }
    const member = await ctx.context.adapter.findOne<{ role: string }>({
      model: "member",
      where: [{ field: "organizationId", value: orgId }, { field: "userId", value: user.id }],
    });
    const roles = (member?.role ?? "").split(",").map((r) => r.trim());
    if (!member || (access === "manage" && !roles.some((r) => billingRoles.has(r)))) throw new APIError("FORBIDDEN", { message: "You cannot manage billing for this organization." });
    const org = await ctx.context.adapter.findOne<{ id: string; name: string }>({ model: "organization", where: [{ field: "id", value: orgId }] });
    if (!org) throw new APIError("NOT_FOUND", { message: "Organization not found." });
    const email = options.organizationEmail ? await options.organizationEmail(org, user) : user.email;
    return { kind: "organization", id: org.id, email, name: org.name };
  }

  function allowedReturn(ctx: EndpointCtx, url: string | undefined, fallback: string | undefined) {
    if (!url) return fallback;
    const origin = new URL(url).origin;
    const allowed = [new URL(ctx.context.baseURL).origin, ...ctx.context.trustedOrigins];
    if (!allowed.includes(origin)) throw new APIError("BAD_REQUEST", { message: "That return URL is not on a trusted origin." });
    return url;
  }

  // Manteq outages surface as 503 so the UI can show a retry state instead of a broken page.
  async function call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      if (typeof e.status === "number" && e.status >= 400 && e.status < 500) {
        throw new APIError(e.status === 404 ? "NOT_FOUND" : e.status === 409 ? "CONFLICT" : "BAD_REQUEST", { message: e.message ?? "Manteq refused the request.", code: e.code });
      }
      throw new APIError("SERVICE_UNAVAILABLE", { message: "Billing is temporarily unavailable. Try again shortly." });
    }
  }

  return {
    id: "manteq",
    init() {
      if (options.createCustomerOnSignUp === false || options.billing === "organization") return;
      return {
        options: {
          databaseHooks: {
            user: {
              create: {
                async after(user: { id: string; email: string; name?: string | null }) {
                  await ensureCustomer({ kind: "user", id: user.id, email: user.email, name: user.name ?? null }).catch(() => undefined);
                },
              },
              update: {
                async after(user: { id: string; email: string; name?: string | null }) {
                  // Keeps the customer's email and name current. A missing customer is created on first use.
                  await client.customers.update(reference({ kind: "user", id: user.id }), { email: user.email, name: user.name ?? null }).catch(() => undefined);
                },
              },
            },
          },
        },
      };
    },
    endpoints: {
      manteqCheckout: createAuthEndpoint("/manteq/checkout", { method: "POST", body: checkoutBody, use: [sessionMiddleware] }, async (ctx) => {
        const body = ctx.body;
        const priceId = body.slug ? options.products?.find((p) => p.slug === body.slug)?.priceId : body.priceId;
        if (!priceId) throw new APIError("BAD_REQUEST", { message: "Unknown product." });
        if (options.products && !options.products.some((p) => p.priceId === priceId)) throw new APIError("BAD_REQUEST", { message: "This product is not for sale here." });
        const subject = await subjectFor(ctx as unknown as EndpointCtx, body.referenceId);
        const customer = await call(() => ensureCustomer(subject));
        const successUrl = allowedReturn(ctx as unknown as EndpointCtx, body.successUrl, options.successUrl);
        const checkout = await call(() => client.checkouts.create({
          price_id: priceId,
          ...(body.quantity ? { quantity: body.quantity } : {}),
          ...(body.couponCode ? { coupon_code: body.couponCode } : {}),
          customer_email: customer.email,
          customer_reference: customer.external_reference ?? reference(subject),
          ...(successUrl ? { success_url: successUrl } : {}),
        }));
        // Access follows the order.paid and subscription events, never this redirect.
        return ctx.json({ id: checkout.id, url: checkout.url });
      }),

      manteqPortal: createAuthEndpoint("/manteq/portal", { method: "POST", body: portalBody, use: [sessionMiddleware] }, async (ctx) => {
        const subject = await subjectFor(ctx as unknown as EndpointCtx, ctx.body.referenceId);
        const customer = await call(() => ensureCustomer(subject));
        const returnUrl = allowedReturn(ctx as unknown as EndpointCtx, ctx.body.returnUrl, undefined);
        const portal = await call(() => client.customerPortal.createSession({ customer_id: customer.id, ...(returnUrl ? { return_url: returnUrl } : {}) }));
        return ctx.json({ url: portal.url, expiresAt: portal.expires_at });
      }),

      manteqState: createAuthEndpoint("/manteq/state", { method: "GET", query: referenceQuery, use: [sessionMiddleware] }, async (ctx) => {
        const subject = await subjectFor(ctx as unknown as EndpointCtx, ctx.query?.referenceId);
        const customer = await call(() => ensureCustomer(subject));
        const [subscriptions, entitlements] = await Promise.all([
          call(() => client.subscriptions.list({ customer_id: customer.id, limit: 20 })),
          call(() => client.entitlements.forCustomer(customer.id)),
        ]);
        return ctx.json({ customer, subscriptions: subscriptions.data, entitlements: entitlements.data });
      }),

      manteqEntitlement: createAuthEndpoint("/manteq/entitlement", { method: "GET", query: entitlementQuery, use: [sessionMiddleware] }, async (ctx) => {
        const subject = await subjectFor(ctx as unknown as EndpointCtx, ctx.query.referenceId, "member");
        // Fails closed: any error denies access.
        const result = await client.entitlements.check({ customer_reference: reference(subject), feature: ctx.query.feature }).catch(() => null);
        return ctx.json({ feature: ctx.query.feature, allowed: result?.allowed === true, limit: result?.limit ?? null, expiresAt: result?.expires_at ?? null });
      }),

      manteqUsage: createAuthEndpoint("/manteq/usage", { method: "POST", body: usageBody, use: [sessionMiddleware] }, async (ctx) => {
        const subject = await subjectFor(ctx as unknown as EndpointCtx, ctx.body.referenceId);
        const customer = await call(() => ensureCustomer(subject));
        // Scope the caller's event id to the customer so one user cannot collide with another's events.
        const eventId = `${customer.id}:${ctx.body.eventId}`;
        await call(() => client.usage.record([{ meter: ctx.body.meter, event_id: eventId, customer_id: customer.id, quantity: ctx.body.quantity }], { idempotencyKey: `better-auth:usage:${eventId}` }));
        return ctx.json({ recorded: true });
      }),

      manteqWebhook: createAuthEndpoint("/manteq/webhooks", { method: "POST", requireRequest: true, cloneRequest: true, disableBody: true }, async (ctx) => {
        if (!options.webhooks) throw new APIError("NOT_FOUND", { message: "Webhooks are not configured." });
        const raw = await ctx.request.text();
        if (raw.length > 1024 * 1024) throw new APIError("PAYLOAD_TOO_LARGE", { message: "Payload too large." });
        const webhookId = verifyManteqWebhook({ rawBody: raw, headers: ctx.request.headers, secret: options.webhooks.secret, toleranceSeconds: options.webhooks.toleranceSeconds });
        if (!webhookId) throw new APIError("BAD_REQUEST", { message: "Invalid signature." });
        let event: ManteqEvent;
        try {
          event = JSON.parse(raw) as ManteqEvent;
        } catch {
          throw new APIError("BAD_REQUEST", { message: "Invalid JSON." });
        }
        await options.webhooks.onEvent(event, { webhookId });
        return ctx.json({ received: true });
      }),
    },
  } satisfies BetterAuthPlugin;
};

/**
 * Creates Manteq customers for users who signed up before the plugin was added.
 * Safe to run repeatedly: customers are matched by reference, and existing
 * customers with the same email are linked rather than duplicated.
 */
export async function backfillManteqCustomers(
  auth: { $context: Promise<{ adapter: { findMany: <T>(args: { model: string; limit: number; offset: number; sortBy: { field: string; direction: "asc" } }) => Promise<T[]> } }> },
  options: { client: ManteqClient; reference?: (subject: { kind: "user"; id: string }) => string; batchSize?: number },
) {
  const ctx = await auth.$context;
  const reference = options.reference ?? ((s) => s.id);
  const batchSize = Math.max(1, Math.min(500, options.batchSize ?? 100));
  const result = { processed: 0, created: 0, linked: 0, failed: [] as { userId: string; error: string }[] };
  for (let offset = 0; ; offset += batchSize) {
    const users = await ctx.adapter.findMany<{ id: string; email: string; name?: string | null }>({ model: "user", limit: batchSize, offset, sortBy: { field: "createdAt", direction: "asc" } });
    for (const user of users) {
      result.processed += 1;
      try {
        const ref = reference({ kind: "user", id: user.id });
        const res = await options.client.customers.create({ external_reference: ref, email: user.email, name: user.name ?? null }, { idempotencyKey: `better-auth:customer:${ref}:${user.email}` });
        if (res.created) result.created += 1;
        if (res.linked) result.linked += 1;
      } catch (err) {
        result.failed.push({ userId: user.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (users.length < batchSize) return result;
  }
}
