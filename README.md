# @manteq/better-auth

A Better Auth plugin that bills your users or organizations with Manteq. It creates a Manteq customer for each user, starts hosted checkout and the customer portal from the signed-in session, checks entitlements on the server, records usage and verifies Manteq webhooks.

Requires Better Auth 1.7 or later and Node 20 or later.

## Install

```sh
npm install @manteq/better-auth @manteq/sdk
```

## Server

```ts
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { Manteq } from "@manteq/sdk";
import { manteq } from "@manteq/better-auth";

export const auth = betterAuth({
  // database, emailAndPassword, ...
  plugins: [
    organization(),
    manteq({
      client: new Manteq({ apiKey: process.env.MANTEQ_API_KEY! }),
      products: [{ slug: "pro", priceId: "price_..." }],
      successUrl: `${process.env.APP_URL}/billing/success`,
      webhooks: {
        secret: process.env.MANTEQ_WEBHOOK_SECRET!,
        onEvent: async (event, { webhookId }) => {
          // Store webhookId with your change in one transaction to apply each delivery once.
        },
      },
    }),
  ],
});
```

Add `https://your-app/api/auth/manteq/webhooks` as a webhook endpoint in the Manteq dashboard.

## Client

```ts
import { createAuthClient } from "better-auth/client";
import { manteqClient } from "@manteq/better-auth/client";

const authClient = createAuthClient({ plugins: [manteqClient()] });

const { data } = await authClient.manteq.checkout({ slug: "pro" });
window.location.href = data!.url;

await authClient.manteq.portal({});
const { data: state } = await authClient.manteq.state();
const { data: access } = await authClient.manteq.entitlement({ query: { feature: "exports" } });
```

## Endpoints

All endpoints except webhooks need a session.

| Endpoint | What it does |
| --- | --- |
| `POST /manteq/checkout` | Hosted checkout for a configured product (`slug`) or price. Optional `quantity`, `couponCode`, `successUrl`, `referenceId` |
| `POST /manteq/portal` | Customer portal session. Optional `returnUrl`, `referenceId` |
| `GET /manteq/state` | The customer, their subscriptions and entitlements |
| `GET /manteq/entitlement?feature=` | Whether the subject has a feature. Fails closed |
| `POST /manteq/usage` | Records a usage event once per `eventId` |
| `POST /manteq/webhooks` | Verifies the Standard Webhooks signature and timestamp, then calls `webhooks.onEvent` |

## Identity

- The customer's external reference is the Better Auth user id, or `org:` and the organization id. Email is never the identity.
- Signup creates the customer. If Manteq is unreachable, signup still succeeds and the customer is created on first use.
- Profile changes update the customer's email and name.
- `backfillManteqCustomers(auth, { client })` creates customers for users who existed before the plugin. It links existing Manteq customers with the same email and is safe to rerun.
- Deleting a user does not delete the Manteq customer, because orders and invoices must be kept. Cancel their subscriptions first if needed.

## Organizations

Set `billing: "organization"` to bill organizations from the organization plugin. Pass `referenceId` (the organization id) or rely on the active organization. Only members whose role is in `billingRoles` (default owner and admin) can start checkout, open the portal or read `state`. Any member can check the organization's features with `entitlement`. Manteq customers need distinct emails per mode, so set `organizationEmail` if the same person also pays as an individual.

### Seats

`manteqSeatHooks` keeps seats on the organization's seat-based subscriptions in step with membership. A member who joins (or accepts an invitation) gets a seat; a member who leaves releases it. When every seat is taken, adding a member is refused with 403 until someone leaves or the plan gains seats.

```ts
import { manteqSeatHooks } from "@manteq/better-auth";

organization({ organizationHooks: manteqSeatHooks({ client: new Manteq({ apiKey: process.env.MANTEQ_API_KEY! }) }) });
```

Seats are keyed by the user id. Pass `enforceSeatLimit: false` to allow members past the limit, and `onError` to log a sync that failed after the membership changed instead of surfacing the error.

## UI

`@manteq/better-auth/ui` connects the Manteq registry components (`npx shadcn add https://manteq.wareed.io/r/manteq-pricing-plans.json` and the others) to this plugin:

```ts
// app/api/manteq/checkout/route.ts and app/api/manteq/portal/route.ts
import { manteqFormRoutes } from "@manteq/better-auth/ui";
const routes = manteqFormRoutes(auth, { signInPath: "/sign-in", portalReturnUrl: "https://app.example/billing" });
export const POST = routes.checkout; // or routes.portal
```

```tsx
// A server component
import { headers } from "next/headers";
import { isEntitled, toSubscriptionSummary } from "@manteq/better-auth/ui";

const h = await headers();
const state = await auth.api.manteqState({ headers: h, query: {} });
<SubscriptionCard subscription={toSubscriptionSummary(state.subscriptions, { planName: (id) => PLANS[id ?? ""] ?? "Plan" })} />
<EntitlementGate feature="exports" allowed={await isEntitled(auth, h, "exports")}>...</EntitlementGate>
```

The pricing plans post `price_id`; signed-out buyers are sent to `signInPath`. `isEntitled` fails closed.

## Security

- Checkout and portal return only to the auth base URL or a trusted origin.
- Checkout sells only the products you configure.
- Grant access from webhooks or `entitlement`, never from the checkout success redirect.
- Usage event ids are scoped to the customer, so one user cannot collide with another's events.
- Manteq outages return 503 so your UI can offer a retry.

## Limitations

- Subscription changes, pausing and cancelling are available through `@manteq/sdk` directly and the customer portal; the plugin does not wrap them.
- The plugin keeps no local copy of billing state. `state` and `entitlement` call Manteq each time; cache on your side if needed.

## License

MIT
