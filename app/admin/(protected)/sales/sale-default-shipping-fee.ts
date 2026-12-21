/**
 * Default shipping fee of the customer master (Customer.defaultShippingFee) in the sale form.
 * It is only a starting value: the admin may change it on the bill, and that never writes back
 * to the customer. Client-safe: no server imports.
 *
 * In a month whose profit was already distributed (`periodLocked`) nothing is filled in: a customer
 * change can be a non-financial edit there, and a new fee would change the bill total.
 */
type ShippingFeeCustomer = { defaultShippingFee: number | null } | null | undefined;

const customerShippingFee = (customer: ShippingFeeCustomer): number => customer?.defaultShippingFee ?? 0;

/** Fee after the customer of the bill was picked, changed or cleared. */
export const shippingFeeForCustomerChange = (input: {
  currentFee: number;
  customer: ShippingFeeCustomer;
  periodLocked: boolean;
}): number => (input.periodLocked ? input.currentFee : customerShippingFee(input.customer));

/**
 * Fee when the form opens. A saved delivery bill keeps its own fee, 0 included. A saved pickup bill
 * has no fee yet, so switching it to delivery starts from the customer's. Marketplace bills are
 * keyed with what the buyer paid on the platform and never take the customer's fee.
 */
export const initialShippingFee = (input: {
  saved: { fulfillmentType: "PICKUP" | "DELIVERY"; shippingFee: number } | undefined;
  customer: ShippingFeeCustomer;
  isMarketplace: boolean;
  periodLocked: boolean;
}): number => {
  if (!input.saved) return 0;
  if (input.saved.fulfillmentType === "DELIVERY" || input.isMarketplace || input.periodLocked) {
    return input.saved.shippingFee;
  }
  return customerShippingFee(input.customer);
};
