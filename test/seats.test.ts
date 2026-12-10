// SPDX-License-Identifier: MIT
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { organization } from "better-auth/plugins/organization";
import { describe, expect, it } from "vitest";

import { manteq, manteqSeatHooks, type ManteqClient, type ManteqSeatClient, type ManteqSeatOptions } from "../src/index.js";

// A stand-in for the Manteq seat API: one live subscription with `quantity`
// seats for the organization's customer, the same normalization and limits.
function fakeSeats(quantity: number) {
  const seats: { id: string; assignee: string; released_at: string | null }[] = [];
  const state = { customerFor: null as string | null, down: false };
  let seq = 0;
  const guard = () => {
    if (state.down) throw Object.assign(new Error("fetch failed"), { status: undefined });
  };
  const held = () => seats.filter((s) => s.released_at === null);
  const client: ManteqSeatClient = {
    customers: {
      async get(ref) {
        guard();
        if (ref !== state.customerFor) throw Object.assign(new Error("Not found"), { status: 404 });
        return { id: "cus_org" };
      },
    },
    subscriptions: {
      async list() {
        guard();
        return { data: [{ id: "sub_seats", status: "active" }, { id: "sub_flat", status: "active" }, { id: "sub_old", status: "canceled" }] };
      },
      async seats(id) {
        guard();
        if (id === "sub_flat") throw Object.assign(new Error("No seats"), { status: 400 });
        return { limit: quantity, available: quantity - held().length, data: held() };
      },
      async assignSeat(_id, { assignee }) {
        guard();
        if (held().length >= quantity) throw Object.assign(new Error("Seats full"), { status: 409, code: "seats_full" });
        seats.push({ id: `seat_${++seq}`, assignee: assignee.trim().toLowerCase(), released_at: null });
        return {};
      },
      async releaseSeat(_id, seatId) {
        guard();
        seats.find((s) => s.id === seatId)!.released_at = "2026-01-01T00:00:00Z";
        return {};
      },
    },
  };
  return { client, seats, held, state };
}

const noBilling = {} as ManteqClient;

function makeAuth(seatOptions: ManteqSeatOptions) {
  const db: Record<string, Record<string, unknown>[]> = { user: [], session: [], account: [], verification: [], organization: [], member: [], invitation: [] };
  return betterAuth({
    baseURL: "http://localhost:3000",
    secret: "better-auth-secret-for-tests-only-0123456789",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    plugins: [organization({ organizationHooks: manteqSeatHooks(seatOptions) }), manteq({ client: noBilling, createCustomerOnSignUp: false })],
  });
}

async function signUp(auth: ReturnType<typeof makeAuth>, email: string) {
  const res = await auth.api.signUpEmail({ body: { email, password: "correct-horse-battery", name: email }, returnHeaders: true });
  return { user: res.response.user, headers: new Headers({ cookie: res.headers.get("set-cookie")!.split(";")[0] }) };
}

describe("seat sync on membership changes", () => {
  it("assigns a seat when a member joins, refuses members past the limit, and frees the seat on removal", async () => {
    const fake = fakeSeats(2);
    const auth = makeAuth({ client: fake.client });
    const owner = await signUp(auth, "owner@example.com");
    const [a, b, c] = [await signUp(auth, "a@example.com"), await signUp(auth, "b@example.com"), await signUp(auth, "c@example.com")];
    const org = (await auth.api.createOrganization({ headers: owner.headers, body: { name: "Acme", slug: "acme" } }))!;
    fake.state.customerFor = `org:${org.id}`;

    await auth.api.addMember({ body: { organizationId: org.id, userId: a.user.id, role: "member" } });
    await auth.api.addMember({ body: { organizationId: org.id, userId: b.user.id, role: "member" } });
    expect(fake.held().map((s) => s.assignee)).toEqual([a.user.id.toLowerCase(), b.user.id.toLowerCase()]);

    await expect(auth.api.addMember({ body: { organizationId: org.id, userId: c.user.id, role: "member" } })).rejects.toMatchObject({ status: "FORBIDDEN" });
    const members = await auth.api.listMembers({ headers: owner.headers, query: { organizationId: org.id } });
    expect(members.members.map((m) => m.userId)).not.toContain(c.user.id);

    await auth.api.removeMember({ headers: owner.headers, body: { organizationId: org.id, memberIdOrEmail: "a@example.com" } });
    expect(fake.held().map((s) => s.assignee)).toEqual([b.user.id.toLowerCase()]);
    await auth.api.addMember({ body: { organizationId: org.id, userId: c.user.id, role: "member" } });
    expect(fake.held()).toHaveLength(2);
  });

  it("changes nothing for an organization with no Manteq customer", async () => {
    const fake = fakeSeats(1);
    const auth = makeAuth({ client: fake.client });
    const owner = await signUp(auth, "owner@example.com");
    const a = await signUp(auth, "a@example.com");
    const org = (await auth.api.createOrganization({ headers: owner.headers, body: { name: "Acme", slug: "acme" } }))!;
    await auth.api.addMember({ body: { organizationId: org.id, userId: a.user.id, role: "member" } });
    expect(fake.seats).toHaveLength(0);
  });

  it("reports a failed sync through onError without undoing the membership", async () => {
    const fake = fakeSeats(5);
    const errors: { action: string; userId: string }[] = [];
    const auth = makeAuth({ client: fake.client, enforceSeatLimit: false, onError: (_err, change) => { errors.push(change); } });
    const owner = await signUp(auth, "owner@example.com");
    const a = await signUp(auth, "a@example.com");
    const org = (await auth.api.createOrganization({ headers: owner.headers, body: { name: "Acme", slug: "acme" } }))!;
    fake.state.customerFor = `org:${org.id}`;
    fake.state.down = true;
    await auth.api.addMember({ body: { organizationId: org.id, userId: a.user.id, role: "member" } });
    expect(errors).toEqual([{ organizationId: org.id, userId: a.user.id, action: "add" }]);
    fake.state.down = false;
    const members = await auth.api.listMembers({ headers: owner.headers, query: { organizationId: org.id } });
    expect(members.members.map((m) => m.userId)).toContain(a.user.id);
  });
});
