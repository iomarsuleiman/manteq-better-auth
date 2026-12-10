// SPDX-License-Identifier: MIT
// Copyright 2026 Wareed

// The part of the @manteq/sdk client this plugin uses. Pass `new Manteq({ apiKey })`.

type RequestOptions = { idempotencyKey?: string };

export type ManteqCustomer = { id: string; object: "customer"; email: string; name: string | null; external_reference: string | null; created_at: string };

export type ManteqEvent = { id: string; type: string; created_at?: string; mode?: "test" | "live"; data: Record<string, unknown> };

export interface ManteqClient {
  customers: {
    create(input: { external_reference: string; email: string; name?: string | null }, opts?: RequestOptions): Promise<ManteqCustomer & { created: boolean; linked: boolean }>;
    update(idOrReference: string, input: { email?: string; name?: string | null }, opts?: RequestOptions): Promise<ManteqCustomer>;
  };
  checkouts: {
    create(input: { price_id: string; quantity?: number; coupon_code?: string; customer_email?: string; customer_reference?: string; success_url?: string }, opts?: RequestOptions): Promise<{ id: string; url: string }>;
  };
  customerPortal: {
    createSession(input: { customer_id: string; return_url?: string }, opts?: RequestOptions): Promise<{ url: string; expires_at: string }>;
  };
  subscriptions: {
    list(params: { customer_id?: string; limit?: number }, opts?: RequestOptions): Promise<{ data: Record<string, unknown>[] }>;
  };
  entitlements: {
    check(input: { customer_reference: string; feature: string }, opts?: RequestOptions): Promise<{ allowed: boolean; limit: number | null; expires_at: string | null }>;
    forCustomer(customerIdOrReference: string, opts?: RequestOptions): Promise<{ data: Record<string, unknown>[] }>;
  };
  usage: {
    record(events: { meter: string; event_id: string; customer_id: string; quantity: number }[], opts?: RequestOptions): Promise<unknown>;
  };
}
