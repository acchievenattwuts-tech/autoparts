import type { SiteConfig } from "@/lib/site-config";

/** Who looks the part up after the customer replies: จูน searches by default; an
 *  unlinked LINE customer is passed to an admin (lib/line-unlinked-customer.ts). */
export type ChatShopInfoPartsHandler = "bot" | "admin";

const PARTS_INVITE_LINES: Record<ChatShopInfoPartsHandler, readonly [string, string]> = {
  bot: [
    "ถ้าต้องการให้จูนช่วยค้นหาอะไหล่แอร์หรือหม้อน้ำรถยนต์ รบกวนแจ้ง 3 อย่างนี้",
    "เดี๋ยวจูนค้นให้ทันทีเลยค่ะ 👇",
  ],
  admin: [
    "ถ้าต้องการสอบถามอะไหล่แอร์หรือหม้อน้ำรถยนต์ รบกวนแจ้ง 3 อย่างนี้",
    "เดี๋ยวจูนส่งเรื่องให้แอดมินเช็กสินค้าและราคาให้ค่ะ 👇",
  ],
};

export function buildChatShopInfoMessage(
  config: SiteConfig,
  partsHandler: ChatShopInfoPartsHandler = "bot",
): string {
  const contacts = [config.shopPhone, config.shopPhoneSecondary].filter(Boolean).join(" / ");
  const lines = [
    `🔧 ${config.shopName || "ศรีวรรณ อะไหล่แอร์"} ยินดีให้บริการค่ะ`,
    config.shopBusinessHours ? `🕐 เปิดบริการ: ${config.shopBusinessHours}` : null,
    contacts ? `📞 โทรสอบถาม: ${contacts}` : null,
    config.shopAddress ? `📍 ที่อยู่: ${config.shopAddress}` : null,
    config.shopGoogleMapUrl ? `🗺️ แผนที่ร้าน: ${config.shopGoogleMapUrl}` : null,
    config.shopHolidayNote ? `📅 หมายเหตุวันหยุด: ${config.shopHolidayNote}` : null,
    config.shopContactNote || null,
    "",
    ...PARTS_INVITE_LINES[partsHandler],
    "1️⃣ ยี่ห้อ / รุ่นรถ (เช่น Toyota Vios 2020)",
    "2️⃣ อะไหล่ที่ต้องการ (เช่น คอมเพรสเซอร์, แผงร้อน, ตู้แอร์, หม้อน้ำ)",
    "3️⃣ รูปอะไหล่เก่า (ถ้ามี จะช่วยให้ระบุรุ่นแม่นขึ้น)",
  ];
  return lines.filter((line): line is string => line !== null).join("\n").trim();
}
