import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { Prisma } from "@/lib/generated/prisma";

// Customer options go to client components and through unstable_cache (JSON), so the Decimal
// shipping fee must leave the loader as a number on both the cached and the live path.

const moduleMocksUnavailable =
  typeof (mock as { module?: unknown }).module !== "function" &&
  "requires --experimental-test-module-mocks";

test("the customer's default shipping fee leaves the loader as a number or null", { skip: moduleMocksUnavailable }, async () => {
  const rows = [
    { id: "a", defaultShippingFee: new Prisma.Decimal("80.50") },
    { id: "b", defaultShippingFee: null },
  ];
  await mock.module("next/cache", {
    namedExports: { revalidateTag: () => undefined, updateTag: () => undefined, unstable_cache: (load: unknown) => load },
  });
  await mock.module("@/lib/db", {
    namedExports: {
      db: { customer: { findMany: async () => rows } },
      withDbRetry: (run: () => Promise<unknown>) => run(),
    },
  });
  await mock.module("@/lib/transaction-product-search", {
    namedExports: { getTransactionProductDetailRowsByIds: async () => [] },
  });

  const { getTransactionCustomers } = await import("@/lib/transaction-options");
  for (const customers of [await getTransactionCustomers(), await getTransactionCustomers(["b"])]) {
    assert.deepEqual(customers.map((customer) => customer.defaultShippingFee), [80.5, null]);
  }
});
