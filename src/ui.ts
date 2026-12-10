// SPDX-License-Identifier: MIT
// Copyright 2026 Wareed

// Route handlers and mappers that connect the Manteq UI registry components
// (pricing plans, subscription card, entitlement gate) to this plugin. The
// components post plain forms, so they work without client JavaScript.

type Api = {
  manteqCheckout(input: { body: { slug?: string; priceId?: string; referenceId?: string; quantity?: number }; headers: Headers }): Promise<{ url: string }>;
  manteqPortal(input: { body: { returnUrl?: string; referenceId?: string }; headers: Headers }): Promise<{ url: string }>;
  manteqEntitlement(input: { query: { feature: string; referenceId?: string }; headers: Headers }): Promise<{ allowed: boolean }>;
};

export type ManteqUiOptions = {
  /** Where to send someone who is not signed in. Default "/sign-in". */
  signInPath?: string;
  /** Where the portal returns to. Must be on the auth base URL or a trusted origin. */
  portalReturnUrl?: string;
};

const status = (err: unknown) => {
  const s = (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode;
  return typeof s === "number" ? s : s === "UNAUTHORIZED" ? 401 : s === "FORBIDDEN" ? 403 : s === "BAD_REQUEST" ? 400 : s === "NOT_FOUND" ? 404 : 503;
};

function failure(err: unknown, req: Request, signInPath: string) {
  const code = status(err);
  if (code === 401) return Response.redirect(new URL(signInPath, req.url), 303);
  const message = code === 503 ? "Billing is temporarily unavailable. Try again shortly." : ((err as { message?: string }).message ?? "The request was refused.");
  return new Response(message, { status: code >= 400 && code < 600 ? code : 500, headers: { "content-type": "text/plain; charset=utf-8" } });
}

const field = (form: FormData, name: string) => {
  const v = form.get(name);
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined;
};

/**
 * POST handlers for the registry's default paths. In Next.js:
 * `export const { POST } = { POST: routes.checkout }` in app/api/manteq/checkout/route.ts,
 * and `routes.portal` in app/api/manteq/portal/route.ts.
 */
export function manteqFormRoutes(auth: { api: Api }, options: ManteqUiOptions = {}) {
  const signInPath = options.signInPath ?? "/sign-in";
  return {
    /** Reads `price_id` (or `slug`), optional `reference_id` and optional `quantity` (seats) from the form and redirects to hosted checkout. */
    async checkout(req: Request) {
      try {
        const form = await req.formData();
        const slug = field(form, "slug");
        const priceId = field(form, "price_id");
        const referenceId = field(form, "reference_id");
        const seats = field(form, "quantity");
        const quantity = seats && /^\d{1,5}$/.test(seats) ? Number(seats) : undefined;
        if (seats && !quantity) return new Response("Enter a whole number of seats.", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
        const { url } = await auth.api.manteqCheckout({ body: { ...(slug ? { slug } : { priceId }), ...(referenceId ? { referenceId } : {}), ...(quantity ? { quantity } : {}) }, headers: req.headers });
        return Response.redirect(url, 303);
      } catch (err) {
        return failure(err, req, signInPath);
      }
    },
    /** Redirects to the customer portal for the signed-in user, or the organization in `reference_id`. */
    async portal(req: Request) {
      try {
        const form = await req.formData().catch(() => new FormData());
        const referenceId = field(form, "reference_id");
        const { url } = await auth.api.manteqPortal({ body: { ...(options.portalReturnUrl ? { returnUrl: options.portalReturnUrl } : {}), ...(referenceId ? { referenceId } : {}) }, headers: req.headers });
        return Response.redirect(url, 303);
      } catch (err) {
        return failure(err, req, signInPath);
      }
    },
  };
}

/** For `<EntitlementGate allowed={...}>` in a server component. Fails closed. */
export async function isEntitled(auth: { api: Api }, headers: Headers, feature: string, referenceId?: string) {
  try {
    return (await auth.api.manteqEntitlement({ query: { feature, ...(referenceId ? { referenceId } : {}) }, headers })).allowed === true;
  } catch {
    return false;
  }
}

export type SubscriptionSummary = {
  planName: string;
  status: "trialing" | "active" | "past_due" | "incomplete" | "canceled";
  amountLabel: string;
  periodEnd: string;
  cancelAtPeriodEnd: boolean;
};

const STATUSES = new Set<SubscriptionSummary["status"]>(["trialing", "active", "past_due", "incomplete", "canceled"]);
const LIVE_FIRST = ["active", "trialing", "past_due", "incomplete", "canceled"];

/**
 * Turns `authClient.manteq.state()` (or `auth.api.manteqState`) subscriptions into
 * the `<SubscriptionCard subscription={...}>` prop: the most relevant one, live first.
 */
export function toSubscriptionSummary(
  subscriptions: Record<string, unknown>[],
  options: { planName?: (priceId: string | null) => string; locale?: string } = {},
): SubscriptionSummary | null {
  const known = subscriptions.filter((s) => STATUSES.has(s.status as SubscriptionSummary["status"]));
  const sub = known.sort((a, b) => LIVE_FIRST.indexOf(String(a.status)) - LIVE_FIRST.indexOf(String(b.status)))[0];
  if (!sub) return null;
  const locale = options.locale ?? "en";
  const amount = typeof sub.amount === "number" ? sub.amount : 0;
  const currency = typeof sub.currency === "string" ? sub.currency : "EGP";
  const interval = sub.interval === "year" ? "year" : "month";
  const priceId = typeof sub.price_id === "string" ? sub.price_id : null;
  const end = typeof sub.current_period_end === "string" ? new Date(sub.current_period_end) : null;
  return {
    planName: options.planName?.(priceId) ?? (typeof sub.description === "string" && sub.description ? sub.description : "Subscription"),
    status: sub.status as SubscriptionSummary["status"],
    amountLabel: `${new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount / 100)} / ${interval}`,
    periodEnd: end && !Number.isNaN(end.getTime()) ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(end) : "",
    cancelAtPeriodEnd: sub.cancel_at_period_end === true,
  };
}
