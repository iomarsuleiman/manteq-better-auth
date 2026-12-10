// SPDX-License-Identifier: MIT
// Copyright 2026 Wareed

import { APIError } from "better-auth/api";

type RequestOptions = { idempotencyKey?: string };
type Seat = { id: string; assignee: string; released_at: string | null };

/** The part of the @manteq/sdk client seat sync uses. Pass `new Manteq({ apiKey })`. */
export interface ManteqSeatClient {
  customers: { get(idOrReference: string, opts?: RequestOptions): Promise<{ id: string }> };
  subscriptions: {
    list(params: { customer_id?: string; limit?: number }, opts?: RequestOptions): Promise<{ data: Record<string, unknown>[] }>;
    seats(id: string, params?: { assignee?: string }, opts?: RequestOptions): Promise<{ limit: number; available: number; data: Seat[] }>;
    assignSeat(id: string, input: { assignee: string }, opts?: RequestOptions): Promise<unknown>;
    releaseSeat(id: string, seatId: string, opts?: RequestOptions): Promise<unknown>;
  };
}

export type ManteqSeatOptions = {
  client: ManteqSeatClient;
  /** Must match the plugin's `reference` option. Default "org:" + organization id. */
  reference?: (subject: { kind: "organization"; id: string }) => string;
  /** Refuse a new member or an accepted invitation when every seat is taken. Default true. */
  enforceSeatLimit?: boolean;
  /** Called when a seat could not be assigned or released after the membership changed. Default: rethrow. */
  onError?: (error: unknown, change: { organizationId: string; userId: string; action: "add" | "remove" }) => void | Promise<void>;
};

const LIVE = new Set(["active", "trialing", "past_due"]);
const status = (err: unknown) => (err as { status?: number }).status;

/**
 * Keeps Manteq seats in step with Better Auth organization membership. Pass the
 * result to the organization plugin: `organization({ organizationHooks: manteqSeatHooks({ client }) })`.
 * Seats are keyed by the member's user id, never their email.
 */
export function manteqSeatHooks(options: ManteqSeatOptions) {
  const client = options.client;
  const reference = options.reference ?? ((s) => `org:${s.id}`);

  // The organization's live subscriptions that have seats, with each one's seats for the user.
  async function seatSubscriptions(organizationId: string, userId: string) {
    let customer: { id: string };
    try {
      customer = await client.customers.get(reference({ kind: "organization", id: organizationId }));
    } catch (err) {
      if (status(err) === 404) return [];
      throw err;
    }
    const subs = await client.subscriptions.list({ customer_id: customer.id, limit: 100 });
    const out: { id: string; available: number; held: Seat[] }[] = [];
    for (const sub of subs.data) {
      if (!LIVE.has(String(sub.status))) continue;
      const id = String(sub.id);
      const seats = await client.subscriptions.seats(id, { assignee: userId }).catch((err) => {
        if ([400, 404, 409].includes(status(err) ?? 0)) return null;
        throw err;
      });
      if (!seats || !seats.limit) continue;
      // The API stores assignees trimmed and lowercased.
      out.push({ id, available: seats.available, held: seats.data.filter((s) => s.assignee === userId.trim().toLowerCase() && s.released_at === null) });
    }
    return out;
  }

  async function assertSeatFree(organizationId: string, userId: string) {
    if (options.enforceSeatLimit === false) return;
    const subs = await seatSubscriptions(organizationId, userId);
    if (subs.length && !subs.some((s) => s.held.length > 0 || s.available > 0)) {
      throw new APIError("FORBIDDEN", { message: "Every seat on this organization's plan is in use. Add seats or remove a member first." });
    }
  }

  async function sync(organizationId: string, userId: string, action: "add" | "remove") {
    try {
      for (const sub of await seatSubscriptions(organizationId, userId)) {
        if (action === "add" && !sub.held.length) await client.subscriptions.assignSeat(sub.id, { assignee: userId }, { idempotencyKey: `better-auth:seat:${sub.id}:${userId}:add` });
        if (action === "remove") for (const seat of sub.held) await client.subscriptions.releaseSeat(sub.id, seat.id);
      }
    } catch (err) {
      if (!options.onError) throw err;
      await options.onError(err, { organizationId, userId, action });
    }
  }

  return {
    async beforeAddMember({ member }: { member: { userId: string; organizationId: string } }) {
      await assertSeatFree(member.organizationId, member.userId);
    },
    async afterAddMember({ member }: { member: { userId: string; organizationId: string } }) {
      await sync(member.organizationId, member.userId, "add");
    },
    async beforeAcceptInvitation({ user, organization }: { user: { id: string }; organization: { id: string } }) {
      await assertSeatFree(organization.id, user.id);
    },
    async afterAcceptInvitation({ member }: { member: { userId: string; organizationId: string } }) {
      await sync(member.organizationId, member.userId, "add");
    },
    async afterRemoveMember({ member }: { member: { userId: string; organizationId: string } }) {
      await sync(member.organizationId, member.userId, "remove");
    },
  };
}
