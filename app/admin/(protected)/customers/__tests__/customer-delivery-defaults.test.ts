import assert from "node:assert/strict";
import test, { before, beforeEach, mock } from "node:test";

// Delivery defaults of the customer master: the default shipping fee, and the map pin that
// createCustomer used to drop without an error (the form sent it, the action never read it).

const moduleMocksUnavailable =
  typeof (mock as { module?: unknown }).module !== "function" &&
  "requires --experimental-test-module-mocks";

type Written = Record<string, unknown>;

const stored = {
  id: "customer-1", code: "C0001", name: "ลูกค้าทดสอบ", phone: null, address: null, shippingAddress: null,
  taxId: null, note: null, creditTerm: null, defaultShippingFee: 50, source: "ADMIN", lineUserId: null,
  lineLinkedAt: null, isActive: true, customerTypeId: null,
};
let writes: Written[] = [];
let audits: Array<{ before?: Written; after?: Written }> = [];

before(async () => {
  if (moduleMocksUnavailable) return;
  const write = async ({ data }: { data: Written }) => {
    writes.push(data);
    return { ...stored, ...data };
  };
  await mock.module("next/cache", { namedExports: { revalidatePath: () => undefined } });
  await mock.module("@/lib/db", {
    namedExports: { db: { customer: { findUnique: async () => ({ ...stored }), update: write, create: write } } },
  });
  await mock.module("@/lib/transaction-options", { namedExports: { invalidateTransactionCustomerOptions: () => undefined } });
  await mock.module("@/lib/entity-code", { namedExports: { generateCustomerCode: async () => "C0099" } });
  await mock.module("@/lib/require-auth", { namedExports: { requirePermission: async () => ({ user: { id: "admin-1" } }) } });
  await mock.module("@/lib/audit-log", {
    namedExports: {
      diffEntity: (beforeValue: Written, afterValue: Written) => ({ before: beforeValue, after: afterValue }),
      getAuditActorFromSession: () => ({ userId: "admin-1" }),
      getRequestContext: async () => ({}),
      safeWriteAuditLog: async (entry: { before?: Written; after?: Written }) => { audits.push(entry); },
    },
  });
});

beforeEach(() => {
  writes = [];
  audits = [];
});

const form = (fields: Record<string, string>): FormData => {
  const formData = new FormData();
  formData.set("name", "ลูกค้าทดสอบ");
  for (const [key, value] of Object.entries(fields)) formData.set(key, value);
  return formData;
};

test("create saves the map pin and the shipping fee", { skip: moduleMocksUnavailable }, async () => {
  const { createCustomer } = await import("../actions");
  const result = await createCustomer(
    form({ defaultLatitude: "13.7563", defaultLongitude: "100.5018", defaultShippingFee: "80.50" }),
  );
  assert.equal(result.success, true);
  assert.equal(writes[0]?.defaultLatitude, 13.7563);
  assert.equal(writes[0]?.defaultLongitude, 100.5018);
  assert.equal(writes[0]?.defaultShippingFee, 80.5);
  assert.equal(audits[0]?.after?.defaultShippingFee, 80.5);
});

test("create without a pin or a fee stores null", { skip: moduleMocksUnavailable }, async () => {
  const { createCustomer } = await import("../actions");
  assert.equal((await createCustomer(form({ defaultShippingFee: "" }))).success, true);
  assert.equal(writes[0]?.defaultLatitude, null);
  assert.equal(writes[0]?.defaultLongitude, null);
  assert.equal(writes[0]?.defaultShippingFee, null);
});

test("update changes, zeroes and clears the fee, and audits the old and new value", { skip: moduleMocksUnavailable }, async () => {
  const { updateCustomer } = await import("../actions");
  for (const [input, expected] of [["120", 120], ["0", 0], ["", null]] as const) {
    assert.deepEqual(await updateCustomer("customer-1", form({ defaultShippingFee: input })), { success: true });
    assert.equal(writes.at(-1)?.defaultShippingFee, expected);
    assert.equal(audits.at(-1)?.before?.defaultShippingFee, 50);
    assert.equal(audits.at(-1)?.after?.defaultShippingFee, expected);
  }
});

test("a negative, non-numeric, 3-decimal or oversized fee is refused before writing", { skip: moduleMocksUnavailable }, async () => {
  const { createCustomer, updateCustomer } = await import("../actions");
  const message = "ค่าจัดส่งต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป และมีทศนิยมไม่เกิน 2 ตำแหน่ง";
  for (const input of ["-1", "abc", "10.555"]) {
    assert.deepEqual(await createCustomer(form({ defaultShippingFee: input })), { error: message });
    assert.deepEqual(await updateCustomer("customer-1", form({ defaultShippingFee: input })), { error: message });
  }
  assert.deepEqual(await updateCustomer("customer-1", form({ defaultShippingFee: "100000000" })), { error: "ค่าจัดส่งสูงเกินไป" });
  assert.deepEqual(writes, []);
});
