/**
 * LINE OA replies for a customer who is not linked to a shop customer yet
 * (see isLineCustomerLinked in lib/line-customer-linkage.ts).
 *
 * Owner rule 2026-12-28: the bot does not search products for them — it hands the
 * request to an admin. The wording below was approved by the owner; it never says
 * "ยังไม่ผูกเบอร์" and never promises that จูน will search. LINE only: Messenger
 * keeps answering unlinked customers with products.
 */

/** Sent once when an unlinked customer asks for a product (text or part photo). */
export const LINE_UNLINKED_PRODUCT_HANDOFF_REPLY =
  "รับทราบค่ะ 🙏 จูนขอส่งเรื่องให้แอดมินเช็กสินค้าและราคาให้นะคะ เดี๋ยวแอดมินตอบกลับทางแชทนี้ค่ะ 😊";

/** Greeting for an unlinked customer (text greeting or an opening sticker). It asks
 *  for the car details because the hand-off reply above does not. */
export const LINE_UNLINKED_GREETING_REPLY = [
  "สวัสดีค่ะ 😊 ศรีวรรณอะไหล่แอร์ยินดีให้บริการค่ะ",
  "ต้องการอะไหล่ตัวไหน แจ้งรุ่นรถ ปีรถ หรือส่งรูปอะไหล่เดิมไว้ในแชทนี้ได้เลยนะคะ เดี๋ยวจูนส่งเรื่องให้แอดมินเช็กสินค้าและราคาให้ค่ะ 🙏",
].join("\n");

export const LINE_UNLINKED_PRODUCT_HANDOFF_REASON = "UNLINKED_CUSTOMER_PRODUCT_HANDOFF";
export const LINE_UNLINKED_PRODUCT_HANDOFF_AUDIT_ACTION = "AI_UNLINKED_CUSTOMER_PRODUCT_HANDOFF";
export const LINE_UNLINKED_GREETING_REASON = "UNLINKED_CUSTOMER_GREETING";
/** Audit row for a failed link lookup; the turn is then treated as unlinked. */
export const LINE_CUSTOMER_LINK_CHECK_FAILED_AUDIT_ACTION = "CUSTOMER_LINK_CHECK_FAILED";
