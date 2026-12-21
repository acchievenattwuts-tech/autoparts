import assert from "node:assert/strict";
import test from "node:test";

import { initialShippingFee, shippingFeeForCustomerChange } from "../sale-default-shipping-fee";

const customer = { defaultShippingFee: 80 };
const open = { customer, isMarketplace: false, periodLocked: false };

test("picking another customer replaces the fee, even one typed by hand", () => {
  assert.equal(shippingFeeForCustomerChange({ currentFee: 0, customer, periodLocked: false }), 80);
  assert.equal(shippingFeeForCustomerChange({ currentFee: 150, customer, periodLocked: false }), 80);
});

test("a customer without a fee, or no customer, gives 0 instead of the previous customer's fee", () => {
  assert.equal(
    shippingFeeForCustomerChange({ currentFee: 80, customer: { defaultShippingFee: null }, periodLocked: false }),
    0,
  );
  assert.equal(shippingFeeForCustomerChange({ currentFee: 80, customer: undefined, periodLocked: false }), 0);
});

test("in a month whose profit was distributed a customer change leaves the fee alone", () => {
  assert.equal(shippingFeeForCustomerChange({ currentFee: 50, customer, periodLocked: true }), 50);
});

test("a new bill starts at 0 until a customer is picked", () => {
  assert.equal(initialShippingFee({ ...open, saved: undefined }), 0);
});

test("a saved delivery bill keeps its own fee, including a deliberate 0", () => {
  assert.equal(initialShippingFee({ ...open, saved: { fulfillmentType: "DELIVERY", shippingFee: 120 } }), 120);
  assert.equal(initialShippingFee({ ...open, saved: { fulfillmentType: "DELIVERY", shippingFee: 0 } }), 0);
});

test("a saved pickup bill is ready with the customer's fee, except marketplace and locked months", () => {
  const saved = { fulfillmentType: "PICKUP", shippingFee: 0 } as const;
  assert.equal(initialShippingFee({ ...open, saved }), 80);
  assert.equal(initialShippingFee({ ...open, saved, isMarketplace: true }), 0);
  assert.equal(initialShippingFee({ ...open, saved, periodLocked: true }), 0);
});
