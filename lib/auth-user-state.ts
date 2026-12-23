import { resolveUserPermissionKeys } from "@/lib/access-control";
import type { UserAuthState } from "@/lib/auth-revocation-cache";
import { db, withDbRetry } from "@/lib/db";

type UserAuthRow = {
  authVersion: number;
  isActive: boolean;
  role: string;
  appRoleId: string | null;
  mustChangePassword: boolean;
  permissionFingerprint: string;
  /** Null when the fingerprint still equals the caller's previous one. */
  appRolePermissionKeys: string[] | null;
  directPermissionKeys: string[] | null;
};

/**
 * What the database says about a signed-in user right now: validity, role and
 * effective permissions. auth.config.ts puts this on the session in place of
 * the values stored in the cookie.
 *
 * Raw SQL on purpose. Prisma would load the two permission relations with five
 * extra statements on two or more connections, on every lookup. A role holds
 * ~166 keys (~3.3 KB) and an open admin tab repeats this every 30 s, so the key
 * lists are sent only when they differ from `previous`.
 */
export const loadUserAuthState = async (
  userId: string,
  previous: UserAuthState | null,
): Promise<UserAuthState | null> => {
  const knownFingerprint = previous?.permissionFingerprint ?? null;
  const [row] = await withDbRetry(
    () => db.$queryRaw<UserAuthRow[]>`
      SELECT
        u."authVersion",
        u."isActive",
        u."role"::text AS "role",
        u."appRoleId",
        u."mustChangePassword",
        f."permissionFingerprint",
        CASE WHEN f."permissionFingerprint" = ${knownFingerprint}::text THEN NULL ELSE k."appRoleKeys" END
          AS "appRolePermissionKeys",
        CASE WHEN f."permissionFingerprint" = ${knownFingerprint}::text THEN NULL ELSE k."directKeys" END
          AS "directPermissionKeys"
      FROM "User" u
      CROSS JOIN LATERAL (
        SELECT
          ARRAY(
            SELECT p."key" FROM "AppRolePermission" rp
            JOIN "Permission" p ON p."id" = rp."permissionId"
            WHERE rp."appRoleId" = u."appRoleId"
            ORDER BY p."key"
          ) AS "appRoleKeys",
          ARRAY(
            SELECT p."key" FROM "UserPermissionGrant" g
            JOIN "Permission" p ON p."id" = g."permissionId"
            WHERE g."userId" = u."id"
            ORDER BY p."key"
          ) AS "directKeys"
      ) k
      CROSS JOIN LATERAL (
        SELECT md5(concat_ws('|', u."role"::text, array_to_string(k."appRoleKeys", ','), array_to_string(k."directKeys", ',')))
          AS "permissionFingerprint"
      ) f
      WHERE u."id" = ${userId}
    `,
  );
  if (!row) return null;

  const { appRolePermissionKeys, directPermissionKeys, ...state } = row;
  const permissions =
    previous && row.permissionFingerprint === previous.permissionFingerprint
      ? previous.permissions
      : resolveUserPermissionKeys({
          role: row.role,
          appRolePermissionKeys: appRolePermissionKeys ?? [],
          directPermissionKeys: directPermissionKeys ?? [],
        });

  return { ...state, permissions };
};
