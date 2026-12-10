// SPDX-License-Identifier: MIT
// Copyright 2026 Wareed

import type { BetterAuthClientPlugin } from "better-auth/client";

import type { manteq } from "./index.js";

/**
 * Client plugin. Adds typed calls such as `authClient.manteq.checkout({ slug })`,
 * `authClient.manteq.portal()`, `authClient.manteq.state()` and `authClient.manteq.entitlement({ query: { feature } })`.
 */
export const manteqClient = () =>
  ({
    id: "manteq",
    $InferServerPlugin: {} as ReturnType<typeof manteq>,
    pathMethods: { "/manteq/state": "GET", "/manteq/entitlement": "GET" },
  }) satisfies BetterAuthClientPlugin;
