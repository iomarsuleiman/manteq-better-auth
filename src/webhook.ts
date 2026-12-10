// SPDX-License-Identifier: MIT
// Copyright 2026 Wareed

import { createHmac, timingSafeEqual } from "node:crypto";

// Standard Webhooks verification, identical to @manteq/sdk's verifyWebhook.
// Returns the delivery id when the signature and timestamp are valid.
export function verifyManteqWebhook(input: { rawBody: string; headers: Headers; secret: string; toleranceSeconds?: number; now?: number }): string | null {
  const id = input.headers.get("webhook-id");
  const ts = input.headers.get("webhook-timestamp");
  const sig = input.headers.get("webhook-signature");
  if (!id || !ts || !sig || !/^\d{1,12}$/.test(ts)) return null;
  const now = Math.floor((input.now ?? Date.now()) / 1000);
  if (Math.abs(now - Number(ts)) > (input.toleranceSeconds ?? 300)) return null;
  const key = Buffer.from(input.secret.replace(/^whsec_/, ""), "base64");
  if (!key.length) return null;
  const expected = Buffer.from(createHmac("sha256", key).update(`${id}.${ts}.${input.rawBody}`).digest("base64"));
  const valid = sig.split(" ").slice(0, 20).some((part) => {
    const [version, value] = part.split(",");
    if (version !== "v1" || !value) return false;
    const got = Buffer.from(value);
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  return valid ? id : null;
}
