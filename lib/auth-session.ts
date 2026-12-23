import { cache } from "react";
import type { Session } from "next-auth";

import { auth } from "@/auth";

/**
 * Request-scoped session reader.
 *
 * Every `auth()` call re-runs the jwt() callback in auth.config.ts, which
 * refreshes the session's validity, role and permissions from the DB. A single
 * admin navigation used to pay that round-trip three times (layout, page-level
 * `auth()`, and `requirePermission()`), all returning identical data.
 *
 * React's `cache()` memoizes per request only. Across requests the lookup is
 * memoized for up to 30s per user (lib/auth-revocation-cache.ts), which is how
 * long a revocation or permission change can take to apply.
 */
export const getSession = cache(async (): Promise<Session | null> => auth());
