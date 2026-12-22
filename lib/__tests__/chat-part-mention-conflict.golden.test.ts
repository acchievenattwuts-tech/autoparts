import assert from "node:assert/strict";
import test from "node:test";

import { matchAllCategoryAliasRows, matchCategoryAliasRows } from "@/lib/category-alias-resolver";
import {
  assessChatPartMentionConflict,
  buildChatPartConfirmPrompt,
  buildChatPartMentionAskReply,
  chatPartHasCategoryEvidence,
  findUnexplainedPartWords,
  resolveChatPartConfirmationReplay,
} from "@/lib/chat-core/part-mention-conflict";
import { buildChatVehicleConfirmPrompt, resolveChatVehicleConfirmationReplay } from "@/lib/chat-core/vehicle-mention-conflict";
import { CATEGORY_ALIAS_ROWS_2026_12_22, CONDENSER_PANEL_ALIAS_ROWS } from "@/lib/__tests__/fixtures/category-aliases-2026-12-22";

// Incident 2026-12-19 (LINE): "แผงหน้าไททัน" after "คอมแอร์ ไททัน" was answered with the
// compressor, because the guard compares spelling only and dropped the classifier's แผงแอร์.

const BEFORE = CATEGORY_ALIAS_ROWS_2026_12_22;
const AFTER = [...BEFORE, ...CONDENSER_PANEL_ALIAS_ROWS];
const TRITON = ["ไททัน", "Triton", "ไทรทัน"];
const categoriesOf = (text: string) => matchAllCategoryAliasRows(text, AFTER).matches.map((match) => match.categoryName);

test("แผงหน้า alias: the incident message is evidence for แผงแอร์ — and was not before", () => {
  assert.equal(chatPartHasCategoryEvidence("แผงแอร์", "แผงหน้าไททัน", BEFORE), false);
  assert.equal(chatPartHasCategoryEvidence("แผงแอร์", "แผงหน้าไททัน", AFTER), true);
  assert.equal(chatPartHasCategoryEvidence("คอมแอร์", "แผงหน้าไททัน", AFTER), false);
});

test("แผงหน้า alias: fan phrases stay the fan and the dashboard is not a condenser", () => {
  const fan = "มอเตอร์พัดลมหน้าเครื่อง / หน้าแผงแอร์ (Condenser Fan Motor)";
  assert.deepEqual(categoriesOf("พัดลมแผงหน้าไททัน"), [fan]);
  assert.deepEqual(categoriesOf("มอเตอร์พัดลมแผงหน้าไททัน"), [fan]);
  assert.deepEqual(categoriesOf("พัดลมหน้าแผงไททัน"), [fan]);
  assert.deepEqual(categoriesOf("แผงหน้าปัดไททัน"), []);
  assert.equal(matchCategoryAliasRows(["แผงหน้าปัดไททัน"], AFTER)?.kind, "SKIP_CATEGORY");
  assert.deepEqual(categoriesOf("แผงหน้าแอร์ไททัน"), ["คอยล์ร้อน (Condenser)"]);
});

test("unexplained words: only what is left after car, numbers, price and politeness", () => {
  assert.equal(findUnexplainedPartWords("แผงหน้าไททัน", TRITON), "แผงหน้า");
  assert.equal(findUnexplainedPartWords("หน้าคลัสคอมละ", TRITON), "หน้าคลัสคอม");
  for (const text of [
    "ปี2011",
    "ปี 2011 ครับ",
    "ราคาเท่าไหร่ครับ",
    "มีของไหมคะ",
    "ไททันปี2011 มีไหม",
    "Vios gen3 ปี2013ครับ",
    "ใช่ครับ",
  ]) {
    assert.equal(findUnexplainedPartWords(text, TRITON), null, text);
  }
});

const assess = (classifierPartType: string, carriedPartType: string, latestText: string, vehicleWords = TRITON) =>
  assessChatPartMentionConflict({ classifierPartType, carriedPartType, latestText, vehicleWords, rows: BEFORE });

test("conflict: an unknown part word that points to another category is asked about", () => {
  assert.deepEqual(assess("แผงแอร์", "คอมแอร์ (Compressor)", "แผงหน้าไททัน"), {
    mention: "แผงหน้า",
    suggestion: "แผงแอร์",
  });
  assert.deepEqual(assess("หน้าคลัทช์คอมแอร์", "คอมแอร์ (Compressor)", "หน้าคลัสคอมละ"), {
    mention: "หน้าคลัสคอม",
    suggestion: "หน้าคลัทช์คอมแอร์",
  });
});

test("no question when the customer named no part (July แผงแอร์→ตู้แอร์), same category, or unknown category", () => {
  assert.equal(assess("ตู้แอร์", "แผงแอร์", "Commuter ปี2013ครับ", ["Commuter", "คอมมูเตอร์"]), null);
  assert.equal(assess("ตู้แอร์", "แผงแอร์", "ราคาเท่าไหร่ครับ"), null);
  assert.equal(assess("คอยล์ร้อน", "แผงแอร์", "แผงหน้าไททัน"), null, "same category");
  assert.equal(assess("ของแต่งรถ", "แผงแอร์", "แผงหน้าไททัน"), null, "unknown category");
});

test("a carried full category name is not misread through an alias embedded in it", () => {
  const fan = "มอเตอร์พัดลมหน้าเครื่อง / หน้าแผงแอร์ (Condenser Fan Motor)";
  assert.equal(assess("มอเตอร์พัดลม", fan, "แผงหน้าไททัน"), null);
});

test("ใช่ / ไม่ใช่ replays the original question; the car question is not mistaken for the part question", () => {
  const history = [
    { role: "customer" as const, text: "คอมแอร์ ไททัน" },
    { role: "shop" as const, text: "มีคอมแอร์ค่ะ" },
    { role: "customer" as const, text: "แผงหน้าไททัน" },
    { role: "shop" as const, text: buildChatPartConfirmPrompt({ mention: "แผงหน้า", partLabel: "แผงแอร์" }) },
  ];
  assert.deepEqual(resolveChatPartConfirmationReplay({ latestText: "ใช่ครับ", history }), {
    kind: "confirmed",
    mention: "แผงหน้า",
    partLabel: "แผงแอร์",
    replayText: "แผงหน้าไททัน\nแผงแอร์",
  });
  assert.equal(resolveChatPartConfirmationReplay({ latestText: "ไม่ใช่ครับ", history })?.replayText, "แผงหน้าไททัน");
  assert.equal(resolveChatPartConfirmationReplay({ latestText: "ไม่ใช่ครับ หม้อน้ำ", history }), null);
  assert.equal(resolveChatVehicleConfirmationReplay({ latestText: "ใช่ครับ", history }), null);

  const carHistory = [
    history[2],
    { role: "shop" as const, text: buildChatVehicleConfirmPrompt({ mention: "ซี๊ดตี้", vehicleLabel: "Honda City" }) },
  ];
  assert.equal(resolveChatPartConfirmationReplay({ latestText: "ใช่ครับ", history: carHistory }), null);
  assert.match(buildChatPartMentionAskReply("แผงหน้า"), /"แผงหน้า" หมายถึงอะไหล่ตัวไหน/);
});
