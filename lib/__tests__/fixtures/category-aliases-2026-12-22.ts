import type { CategoryAliasResolverRow } from "@/lib/category-alias-resolver";

/**
 * Part of the production CategoryAlias table (compressor, clutch, condenser, evaporator,
 * fan, radiator and valve rows), taken 2026-12-22 before the "แผงหน้า" rows were added.
 */
const CATEGORY_ALIASES: Record<string, Array<[alias: string, priority: number]>> = {
  "คอมแอร์ (Compressor)": [["คอมแอร์", 200], ["คอมเพรสเซอร์", 200]],
  "หน้าครัช (Compressor Clutch)": [
    ["หน้าคลัชคอม", 252], ["ชุดหน้าครัช", 252], ["หน้าครัช", 250], ["หน้าคลัทช์", 250],
    ["คลัทช์คอม", 245], ["คลัชคอมแอร์", 230], ["หน้าคลัชคอมแอร์", 200], ["หน้าคลัช", 200],
  ],
  "คอยล์ร้อน (Condenser)": [["แผงคอยล์ร้อน", 240], ["แผงแอร์", 240], ["คอยล์ร้อน", 240], ["แผงหน้าแอร์", 235], ["แผงร้อน", 230]],
  "คอยล์เย็น (Evaporator)": [["ตู้แอร์", 240], ["คอยล์เย็น", 240], ["คอยเย็น", 240], ["แผงตู้แอร์", 235]],
  "มอเตอร์พัดลมหน้าเครื่อง / หน้าแผงแอร์ (Condenser Fan Motor)": [
    ["มอเตอร์พัดลมหน้าแผง", 225], ["พัดลมหน้าแผง", 220], ["พัดลมหน้าเครื่อง", 220], ["มอเตอร์พัดลม", 210],
  ],
  "หม้อน้ำ (Radiator)": [["แผงหม้อน้ำ", 130], ["หม้อน้ำ", 120]],
  "วาล์ว (Expansion Valve)": [["วาล์วแอร์", 280]],
};

const toRow = (
  categoryName: string,
  alias: string,
  priority: number,
  kind: CategoryAliasResolverRow["kind"] = "MATCH",
): CategoryAliasResolverRow => ({
  alias,
  kind,
  matchMode: "CONTAINS",
  priority,
  isActive: true,
  category: { id: categoryName, name: categoryName, isActive: true },
});

export const CATEGORY_ALIAS_ROWS_2026_12_22: CategoryAliasResolverRow[] = Object.entries(CATEGORY_ALIASES).flatMap(
  ([categoryName, aliases]) => aliases.map(([alias, priority]) => toRow(categoryName, alias, priority)),
);

/** The rows prisma/scripts/fix-20261222-condenser-panel-alias.ts adds. */
export const CONDENSER_PANEL_ALIAS_ROWS: CategoryAliasResolverRow[] = [
  toRow("คอยล์ร้อน (Condenser)", "แผงหน้า", 235),
  toRow("มอเตอร์พัดลมหน้าเครื่อง / หน้าแผงแอร์ (Condenser Fan Motor)", "พัดลมแผงหน้า", 225),
  toRow("มอเตอร์พัดลมหน้าเครื่อง / หน้าแผงแอร์ (Condenser Fan Motor)", "มอเตอร์พัดลมแผงหน้า", 225),
  toRow("อะไหล่อื่นๆ", "แผงหน้าปัด", 280, "SKIP_CATEGORY"),
];
