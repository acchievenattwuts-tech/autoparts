import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

import {
  clearRevocationCache,
  resolveSessionUser,
  REVOCATION_CACHE_TTL_MS,
  type UserAuthState,
} from "@/lib/auth-revocation-cache";

const T0 = 1_000_000;
const userState = (overrides: Partial<UserAuthState> = {}): UserAuthState => ({
  authVersion: 3,
  isActive: true,
  role: "STAFF",
  appRoleId: "role-sales",
  mustChangePassword: false,
  permissions: ["sales.view"],
  permissionFingerprint: "sales",
  ...overrides,
});

let row: UserAuthState | null;
let loads = 0;
let lastPrevious: UserAuthState | null = null;
const load = async (_userId: string, previous: UserAuthState | null): Promise<UserAuthState | null> => {
  loads += 1;
  lastPrevious = previous;
  return row;
};
const resolve = (tokenVersion: unknown, now: number): Promise<UserAuthState | null> =>
  resolveSessionUser({ userId: "u1", tokenVersion, load, now });
/** True when the session is rejected. */
const check = async (tokenVersion: unknown, now: number): Promise<boolean> => (await resolve(tokenVersion, now)) === null;

beforeEach(() => {
  clearRevocationCache();
  row = userState();
  loads = 0;
  lastPrevious = null;
});

test("the TTL is at most 30 seconds", () => {
  assert.ok(REVOCATION_CACHE_TTL_MS <= 30_000);
});

test("a valid session is looked up once per TTL window", async () => {
  assert.equal(await check(3, T0), false);
  assert.equal(await check(3, T0 + REVOCATION_CACHE_TTL_MS - 1), false);
  assert.equal(loads, 1);
  assert.equal(await check(3, T0 + REVOCATION_CACHE_TTL_MS), false);
  assert.equal(loads, 2);
});

test("a disabled user is rejected no later than the TTL", async () => {
  await check(3, T0);
  row = userState({ isActive: false });
  assert.equal(await check(3, T0 + REVOCATION_CACHE_TTL_MS), true);
});

test("a bumped authVersion rejects the old token no later than the TTL", async () => {
  await check(3, T0);
  row = userState({ authVersion: 4 });
  assert.equal(await check(3, T0 + REVOCATION_CACHE_TTL_MS), true);
});

test("a stale cache never rejects a token the database accepts (new token after a password change)", async () => {
  await check(3, T0);
  row = userState({ authVersion: 4 });
  // Fresh login carries version 4 while the cache still says 3: re-read, accept.
  assert.equal(await check(4, T0 + 1), false);
  assert.equal(loads, 2);
});

test("a re-enabled user is accepted immediately, and a rejection is never cached", async () => {
  row = userState({ isActive: false });
  assert.equal(await check(3, T0), true);
  row = userState();
  assert.equal(await check(3, T0 + 1), false);
  assert.equal(loads, 2);
});

test("a deleted user and a token without a version are rejected", async () => {
  row = null;
  assert.equal(await check(3, T0), true);
  row = userState();
  assert.equal(await check(undefined, T0 + 1), true);
});

test("role and permissions come from the row and follow it no later than the TTL", async () => {
  assert.deepEqual(await resolve(3, T0), row);
  const before = row;
  row = userState({ role: "ADMIN", permissions: ["users.view"], permissionFingerprint: "admin" });
  assert.deepEqual(await resolve(3, T0 + REVOCATION_CACHE_TTL_MS - 1), before);
  assert.deepEqual(await resolve(3, T0 + REVOCATION_CACHE_TTL_MS), row);
});

test("an expired entry is handed to the loader so unchanged permissions need not be re-sent", async () => {
  await resolve(3, T0);
  assert.equal(lastPrevious, null);
  await resolve(3, T0 + REVOCATION_CACHE_TTL_MS);
  assert.equal(lastPrevious, row);
});

test("lookup errors propagate so auth.config.ts can fail closed", async () => {
  await assert.rejects(
    resolveSessionUser({ userId: "u2", tokenVersion: 1, now: T0, load: async () => Promise.reject(new Error("DB_DOWN")) }),
    /DB_DOWN/,
  );
});
