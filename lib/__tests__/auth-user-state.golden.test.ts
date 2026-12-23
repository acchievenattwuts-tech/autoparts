import assert from "node:assert/strict";
import test, { after, before, mock } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";

import type { UserAuthState } from "@/lib/auth-revocation-cache";
import { PrismaClient } from "@/lib/generated/prisma";

/**
 * loadUserAuthState() reads role and permissions with one raw statement on every
 * admin request. This golden test runs it with the real Prisma client against an
 * in-process Postgres (PGlite) and requires the same permission keys as
 * getUserPermissionKeys(), the Prisma query that follows the login rules.
 */

const moduleMocksUnavailable =
  typeof (mock as { module?: unknown }).module !== "function" &&
  "requires --experimental-test-module-mocks";

// PGlite serves one socket at a time: close idle pool connections at once so
// the adapter's next connection is not queued behind the pg default 10 s idle.
const createQueryLoggingClient = (serverConn: string) =>
  new PrismaClient({
    adapter: new PrismaPg({
      connectionString: `postgresql://postgres:postgres@${serverConn}/postgres`,
      max: 1,
      idleTimeoutMillis: 1,
    }),
    log: [{ emit: "event", level: "query" }],
  });

let pg: PGlite;
let server: PGLiteSocketServer;
let client: ReturnType<typeof createQueryLoggingClient>;
let queryCount = 0;
let loadUserAuthState: typeof import("@/lib/auth-user-state").loadUserAuthState;
let getUserPermissionKeys: typeof import("@/lib/access-control").getUserPermissionKeys;

const USER_IDS = ["owner", "owner-knowledge", "sales", "sales-direct", "no-role"];

before(async () => {
  if (moduleMocksUnavailable) return;
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "Role" AS ENUM ('ADMIN', 'STAFF');
    CREATE TABLE "User" (
      "id" TEXT PRIMARY KEY,
      "role" "Role" NOT NULL DEFAULT 'STAFF',
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "authVersion" INTEGER NOT NULL DEFAULT 0,
      "appRoleId" TEXT,
      "mustChangePassword" BOOLEAN NOT NULL DEFAULT false
    );
    CREATE TABLE "AppRole" ("id" TEXT PRIMARY KEY);
    CREATE TABLE "Permission" ("id" TEXT PRIMARY KEY, "key" TEXT NOT NULL UNIQUE);
    CREATE TABLE "AppRolePermission" ("appRoleId" TEXT NOT NULL, "permissionId" TEXT NOT NULL, PRIMARY KEY ("appRoleId", "permissionId"));
    CREATE TABLE "UserPermissionGrant" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "permissionId" TEXT NOT NULL);

    INSERT INTO "AppRole" VALUES ('role-sales');
    INSERT INTO "Permission" VALUES
      ('p1', 'sales.view'), ('p2', 'workboard.view'), ('p3', 'knowledge.view'), ('p4', 'audit_log.view'), ('p5', 'retired.key');
    INSERT INTO "AppRolePermission" VALUES ('role-sales', 'p1'), ('role-sales', 'p2'), ('role-sales', 'p5');
    INSERT INTO "User" ("id", "role", "authVersion", "appRoleId", "mustChangePassword") VALUES
      ('owner', 'ADMIN', 7, NULL, false),
      ('owner-knowledge', 'ADMIN', 0, 'role-sales', false),
      ('sales', 'STAFF', 2, 'role-sales', true),
      ('sales-direct', 'STAFF', 0, 'role-sales', false),
      ('no-role', 'STAFF', 0, NULL, false);
    INSERT INTO "UserPermissionGrant" VALUES
      ('g1', 'owner-knowledge', 'p3'), ('g2', 'sales-direct', 'p3'), ('g3', 'sales-direct', 'p1');
  `);
  server = new PGLiteSocketServer({ db: pg, port: 0, host: "127.0.0.1" });
  await server.start();
  client = createQueryLoggingClient(server.getServerConn());
  client.$on("query", () => {
    queryCount += 1;
  });
  await mock.module("@/lib/db", {
    namedExports: {
      db: client,
      withDbRetry: async <T>(operation: () => Promise<T>): Promise<T> => operation(),
      isTransientDbError: () => false,
      dbTx: () => {
        throw new Error("not used");
      },
    },
  });
  ({ loadUserAuthState } = await import("@/lib/auth-user-state"));
  ({ getUserPermissionKeys } = await import("@/lib/access-control"));
});

after(async () => {
  if (moduleMocksUnavailable) return;
  await client.$disconnect();
  await server.stop();
  await pg.close();
});

const loadExisting = async (userId: string, previous: UserAuthState | null = null): Promise<UserAuthState> => {
  const state = await loadUserAuthState(userId, previous);
  assert.ok(state, userId);
  return state;
};

test("permissions match getUserPermissionKeys() for every kind of user, in one statement", { skip: moduleMocksUnavailable }, async () => {
  for (const userId of USER_IDS) {
    queryCount = 0;
    const { permissions } = await loadExisting(userId);
    assert.equal(queryCount, 1, userId);
    assert.deepEqual([...permissions].sort(), (await getUserPermissionKeys(userId)).sort(), userId);
  }
  assert.deepEqual([...(await loadExisting("sales-direct")).permissions].sort(), ["knowledge.view", "sales.view", "workboard.view"]);
  assert.ok((await loadExisting("owner")).permissions.includes("audit_log.view"));
  assert.ok(!(await loadExisting("owner")).permissions.includes("knowledge.view"));
});

test("the scalar columns are returned as they are stored", { skip: moduleMocksUnavailable }, async () => {
  const { authVersion, isActive, role, appRoleId, mustChangePassword } = await loadExisting("sales");
  assert.deepEqual(
    { authVersion, isActive, role, appRoleId, mustChangePassword },
    { authVersion: 2, isActive: true, role: "STAFF", appRoleId: "role-sales", mustChangePassword: true },
  );
  assert.equal(await loadUserAuthState("missing", null), null);
});

test("unchanged permissions are reused; a role, app-role or grant change is always picked up", { skip: moduleMocksUnavailable }, async () => {
  const first = await loadExisting("sales");
  const unchanged = await loadExisting("sales", first);
  assert.equal(unchanged.permissions, first.permissions, "the key lists were not sent again");
  assert.deepEqual(unchanged, first);

  await pg.exec(`INSERT INTO "UserPermissionGrant" VALUES ('g4', 'sales', 'p4')`);
  const granted = await loadExisting("sales", unchanged);
  assert.ok(granted.permissions.includes("audit_log.view"));

  await pg.exec(`DELETE FROM "AppRolePermission" WHERE "appRoleId" = 'role-sales' AND "permissionId" = 'p1'`);
  const reduced = await loadExisting("sales", granted);
  assert.ok(!reduced.permissions.includes("sales.view"));

  await pg.exec(`UPDATE "User" SET "role" = 'ADMIN' WHERE "id" = 'sales'`);
  const promoted = await loadExisting("sales", reduced);
  assert.equal(promoted.role, "ADMIN");
  assert.ok(promoted.permissions.includes("sales.view"));
});
