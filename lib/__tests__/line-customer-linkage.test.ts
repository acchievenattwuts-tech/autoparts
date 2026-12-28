import assert from "node:assert/strict";
import test, { before, beforeEach, mock } from "node:test";

// Who counts as "linked to the shop" for the LINE bot (owner decision 2026-12-28):
// a phone linked in LINE, or an admin's manual link on the conversation. The value
// left in LineConversation.customerId after a phone link is removed must not count.

type FakeCustomer = { id: string; name: string; phone: string | null; isActive: boolean };
type FakeConversation = { customerId: string | null; customer: { isActive: boolean } | null };

let phoneLinkedCustomer: FakeCustomer | null = null;
let conversation: FakeConversation | null = null;
let lastManualChange: { after: { customerId: string | null } | null } | null = null;
let auditQueries: unknown[] = [];
let isLineCustomerLinked: typeof import("@/lib/line-customer-linkage").isLineCustomerLinked;

const INPUT = { lineUserId: "line-user-1", conversationId: "conversation-1" };

before(async () => {
  mock.module("@/lib/db", {
    namedExports: {
      db: {
        customer: { findUnique: async () => phoneLinkedCustomer },
        lineConversation: { findUnique: async () => conversation },
        auditLog: {
          findFirst: async (query: unknown) => {
            auditQueries.push(query);
            return lastManualChange;
          },
        },
      },
    },
  });
  ({ isLineCustomerLinked } = await import("@/lib/line-customer-linkage"));
});

beforeEach(() => {
  phoneLinkedCustomer = null;
  conversation = { customerId: null, customer: null };
  lastManualChange = null;
  auditQueries = [];
});

test("a phone linked in LINE counts, whatever the customer type", async () => {
  phoneLinkedCustomer = { id: "customer-1", name: "อู่ทดสอบ", phone: null, isActive: true };

  assert.equal(await isLineCustomerLinked(INPUT), true);
  assert.equal(auditQueries.length, 0, "no audit lookup on the common path");
});

test("no link at all is unlinked, without an audit lookup", async () => {
  assert.equal(await isLineCustomerLinked(INPUT), false);
  assert.equal(auditQueries.length, 0);
});

test("a deactivated customer does not count", async () => {
  phoneLinkedCustomer = { id: "customer-1", name: "อู่ทดสอบ", phone: null, isActive: false };
  conversation = { customerId: "customer-1", customer: { isActive: false } };
  lastManualChange = { after: { customerId: "customer-1" } };

  assert.equal(await isLineCustomerLinked(INPUT), false);
});

test("an admin's manual link counts", async () => {
  conversation = { customerId: "customer-1", customer: { isActive: true } };
  lastManualChange = { after: { customerId: "customer-1" } };

  assert.equal(await isLineCustomerLinked(INPUT), true);
});

test("a value left behind by a removed phone link does not count", async () => {
  conversation = { customerId: "customer-1", customer: { isActive: true } };

  assert.equal(await isLineCustomerLinked(INPUT), false, "never linked by an admin");

  lastManualChange = { after: { customerId: null } };
  assert.equal(await isLineCustomerLinked(INPUT), false, "the admin's last action was an unlink");

  lastManualChange = { after: { customerId: "customer-2" } };
  assert.equal(await isLineCustomerLinked(INPUT), false, "the admin linked someone else");
});
