import { isSessionRevisionInvalid } from "@/lib/auth-session-revocation";

/**
 * Per-user memo of what the database says about a signed-in user: whether the
 * session is still valid (User.authVersion / isActive) and the role and
 * permissions it carries.
 *
 * The jwt() callback in auth.config.ts runs on every auth() call: once in the
 * proxy for an /admin request and again for the page render, plus once per
 * prefetched admin link. Without a memo each of those is a DB round-trip for
 * the same row.
 *
 * Only a "still valid" answer is served from the cache. Whenever the cached row
 * would reject the token (different authVersion, user disabled) the row is read
 * again, so a stale entry can delay a revocation by at most the TTL but can
 * never reject a session that the database currently accepts — e.g. the fresh
 * token issued right after a password change carries the new authVersion and
 * forces a re-read instead of being compared with the old cached one.
 */

/** A disabled user, a bumped authVersion or a role change takes effect within this window. */
export const REVOCATION_CACHE_TTL_MS = 30_000;
const MAX_CACHED_USERS = 1_000;

export type UserAuthState = {
  authVersion: number;
  isActive: boolean;
  role: string;
  appRoleId: string | null;
  mustChangePassword: boolean;
  /** Effective permission keys (resolveUserPermissionKeys). */
  permissions: readonly string[];
  /** Changes whenever the role or a granted key changes; see lib/auth-user-state.ts. */
  permissionFingerprint: string;
};

type CachedUserAuthState = { state: UserAuthState; fetchedAt: number };

const cache = new Map<string, CachedUserAuthState>();

const evictIfFull = (now: number): void => {
  if (cache.size < MAX_CACHED_USERS) return;
  for (const [userId, entry] of cache) {
    if (now - entry.fetchedAt >= REVOCATION_CACHE_TTL_MS) cache.delete(userId);
  }
  if (cache.size >= MAX_CACHED_USERS) cache.clear();
};

const isRejected = (tokenVersion: unknown, state: UserAuthState | null): boolean =>
  isSessionRevisionInvalid({
    tokenVersion,
    currentVersion: state?.authVersion,
    isActive: state?.isActive,
  });

export type ResolveSessionUserInput = {
  userId: string;
  tokenVersion: unknown;
  /** `previous` is the last known state, possibly expired, so unchanged data need not be re-sent. */
  load: (userId: string, previous: UserAuthState | null) => Promise<UserAuthState | null>;
  now?: number;
};

/**
 * The user's current state, or null when the session must be treated as
 * revoked. Errors from `load` propagate so the caller can fail closed.
 */
export async function resolveSessionUser({
  userId,
  tokenVersion,
  load,
  now = Date.now(),
}: ResolveSessionUserInput): Promise<UserAuthState | null> {
  const cached = cache.get(userId);
  if (cached && now - cached.fetchedAt < REVOCATION_CACHE_TTL_MS && !isRejected(tokenVersion, cached.state)) {
    return cached.state;
  }

  const current = await load(userId, cached?.state ?? null);
  if (current) {
    evictIfFull(now);
    cache.set(userId, { state: current, fetchedAt: now });
  } else {
    cache.delete(userId);
  }

  return isRejected(tokenVersion, current) ? null : current;
}

/** Test helper: forget every cached user. */
export function clearRevocationCache(): void {
  cache.clear();
}
