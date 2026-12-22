/**
 * One-off data fix approved by the owner on 2026-12-22 (LINE incident 2026-12-19).
 *
 * A customer asked for "แผงหน้าไททัน" and was answered with a compressor. At this shop
 * "แผงหน้า" always means the condenser (แผงแอร์), but no CategoryAlias row says so.
 * Adds it, plus the rows that keep it from swallowing longer phrases:
 *  - "พัดลมแผงหน้า" / "มอเตอร์พัดลมแผงหน้า" → the condenser fan motor
 *  - "แผงหน้าปัด" → SKIP_CATEGORY (the dashboard is not a condenser)
 * Mirrors scripts/seed-category-aliases.ts.
 *
 * Creates only missing rows; aborts when one exists with a different meaning. Same
 * AuditLog shape as the admin page. Dry-run by default; writes only with --apply, in one
 * transaction, then rebuilds the search-keyword index. The alias cache in the running app
 * expires within a minute.
 * Run: npx tsx --env-file=.env.local prisma/scripts/fix-20261222-condenser-panel-alias.ts [--apply]
 */
import { db, dbTx } from "../../lib/db";
import { writeAuditLogTx } from "../../lib/audit-log";
import { refreshSearchKeywordIndex } from "../../lib/search-keyword-index";

const APPLY = process.argv.includes("--apply");
const SCRIPT = "fix-20261222-condenser-panel-alias";
const ACTOR = { userName: "System (data fix 2026-12-22)" } as const;
const NOTES = "LINE 2026-12-19: แผงหน้า = แผงแอร์";

const CONDENSER = "คอยล์ร้อน (Condenser)";
const CONDENSER_FAN = "มอเตอร์พัดลมหน้าเครื่อง / หน้าแผงแอร์ (Condenser Fan Motor)";
const OTHER_PARTS = "อะไหล่อื่นๆ";

type NewAlias = { alias: string; kind: "MATCH" | "SKIP_CATEGORY"; priority: number; categoryName: string };

const NEW_ALIASES: NewAlias[] = [
  { alias: "แผงหน้า", kind: "MATCH", priority: 235, categoryName: CONDENSER },
  { alias: "พัดลมแผงหน้า", kind: "MATCH", priority: 225, categoryName: CONDENSER_FAN },
  { alias: "มอเตอร์พัดลมแผงหน้า", kind: "MATCH", priority: 225, categoryName: CONDENSER_FAN },
  { alias: "แผงหน้าปัด", kind: "SKIP_CATEGORY", priority: 280, categoryName: OTHER_PARTS },
];

type PlannedAlias = NewAlias & { categoryId: string };

async function plan(client: Pick<typeof db, "category" | "categoryAlias">): Promise<PlannedAlias[]> {
  const [categories, existing] = await Promise.all([
    client.category.findMany({
      where: { name: { in: [CONDENSER, CONDENSER_FAN, OTHER_PARTS] }, isActive: true },
      select: { id: true, name: true },
    }),
    client.categoryAlias.findMany({
      where: { alias: { in: NEW_ALIASES.map((row) => row.alias) } },
      select: { alias: true, kind: true, isActive: true, categoryId: true },
    }),
  ]);
  const planned: PlannedAlias[] = [];
  for (const row of NEW_ALIASES) {
    const matches = categories.filter((category) => category.name === row.categoryName);
    if (matches.length !== 1) throw new Error(`Expected one active category "${row.categoryName}", found ${matches.length}`);
    const categoryId = matches[0].id;
    const present = existing.filter((other) => other.alias === row.alias);
    const conflict = present.find(
      (other) => other.kind !== row.kind || other.categoryId !== categoryId || !other.isActive,
    );
    if (conflict) throw new Error(`Alias "${row.alias}" already exists with another meaning; aborting`);
    if (present.length === 0) planned.push({ ...row, categoryId });
  }
  return planned;
}

async function main(): Promise<void> {
  const missing = await plan(db);
  console.log(`${APPLY ? "APPLY" : "DRY-RUN"} ${SCRIPT}`);
  for (const row of missing) console.log(`+ ${row.kind} "${row.alias}" (${row.priority}) -> ${row.categoryName}`);
  if (missing.length === 0) {
    console.log("Nothing to add.");
    return;
  }
  if (!APPLY) {
    console.log("Checks passed. Re-run with --apply to write.");
    return;
  }

  const written = await dbTx(async (tx) => {
    // Re-read inside the transaction so a concurrent admin edit is not duplicated.
    const rows = await plan(tx);
    for (const { alias, kind, priority, categoryId, categoryName } of rows) {
      const data = { alias, kind, priority, categoryId, matchMode: "CONTAINS" as const, notes: NOTES };
      const created = await tx.categoryAlias.create({ data, select: { id: true } });
      await writeAuditLogTx(tx, {
        ...ACTOR,
        action: "CREATE",
        entityType: "CategoryAlias",
        entityId: created.id,
        entityRef: alias,
        after: { ...data, categoryName, isActive: true },
        meta: { script: SCRIPT, reason: 'LINE 2026-12-19: "แผงหน้าไททัน" was answered with a compressor' },
      });
    }
    return rows.length;
  });
  console.log(`Added ${written} aliases and wrote ${written} AuditLog rows.`);

  try {
    const rows = await refreshSearchKeywordIndex();
    console.log(`Search-keyword index rebuilt (${rows} rows).`);
  } catch (error) {
    console.warn(
      `Search-keyword rebuild failed (${error instanceof Error ? error.message : String(error)}); the daily cron will rebuild it.`,
    );
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
