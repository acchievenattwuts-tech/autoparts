import {
  matchAllCategoryAliasRows,
  matchCategoryAliasRows,
  type CategoryAliasResolverRow,
} from "@/lib/category-alias-resolver";
import type { ChatReplyHistoryItem } from "@/lib/chat-core/ai-service";
import { normalizeSearchText } from "@/lib/search-normalization";
import { findChatConfirmationReplay, quoteMention } from "@/lib/chat-core/vehicle-mention-conflict";

/**
 * The customer named a NEW part in shop slang and the LINE evidence guard threw the
 * classifier's (correct) reading away, because it compares spelling only (incident
 * 2026-12-19: "แผงหน้าไททัน" right after "คอมแอร์ ไททัน" was read as แผงแอร์, dropped,
 * and answered with the compressor again).
 *
 * This module holds the pure pieces of the fix:
 *  - category evidence: the customer's words and the classifier's part name the same
 *    category in the CategoryAlias table, so the reading stands;
 *  - the conflict check: when it still cannot be grounded, points to another category
 *    than the carried part, AND the message contains words we cannot explain, the turn
 *    asks instead of silently answering for the carried part;
 *  - the จูน-voiced questions, and replaying the original question on a bare ใช่/ไม่ใช่.
 *
 * A message with nothing unexplained in it ("Commuter ปี2013ครับ", "ราคาเท่าไหร่") keeps the
 * carried part without asking: there the classifier's part IS a hallucination
 * (incident 2026-07-25, แผงแอร์ rewritten as ตู้แอร์).
 *
 * Nothing here reads the database; callers pass the cached alias rows in.
 */

export type ChatPartMentionConflict = {
  /** The customer's own words that we could not explain ("แผงหน้า"). */
  mention: string;
  /** What the classifier read them as (null after the customer rejected it). */
  suggestion: string | null;
};

export type ChatPartConfirmation = {
  kind: "confirmed" | "rejected";
  mention: string;
  partLabel: string;
};

/** Below this a leftover is a stray particle or a mis-keyed vowel, not a part name. */
const MIN_UNEXPLAINED_LENGTH = 4;
/** Shorter vehicle spellings ("2", "ซี") would cut pieces out of unrelated words. */
const MIN_VEHICLE_WORD_LENGTH = 3;

/** Words with no part meaning, removed wherever they occur (unlikely inside a part name). */
const FILLER_PHRASES = [
  "เท่าไหร่",
  "เท่าไร",
  "เท่าใด",
  "กี่บาท",
  "ราคา",
  "ส่วนลด",
  "ลดได้",
  "สอบถาม",
  "รบกวน",
  "ต้องการ",
  "อยากได้",
  "ขอบคุณ",
  "สวัสดี",
  "หรือเปล่า",
  "หรือป่าว",
  "หรือยัง",
  "พร้อมส่ง",
  "มีของ",
  "สินค้า",
  "อะไหล่",
  "ตัวนี้",
  "ตัวไหน",
  "รุ่นนี้",
  "รุ่นไหน",
  "คันนี้",
  "ดีเซล",
  "เบนซิน",
  "เกียร์",
  "ออโต้",
  "ธรรมดา",
  "เครื่อง",
  "ครับผม",
  "คร้าบ",
  "ครับ",
  "ค้าบ",
  "คับ",
  "ไหม",
  "มั้ย",
  "มั๊ย",
  "ค่ะ",
].sort((a, b) => b.length - a.length);

/** Short particles, trimmed only at the edges of a leftover so they never split a word. */
const EDGE_PARTICLES = [
  "แล้ว",
  "ส่วน",
  "ของ",
  "รุ่น",
  "โฉม",
  "เจน",
  "ตัว",
  "คัน",
  "ใส่",
  "ใช้",
  "กับ",
  "และ",
  "หรือ",
  "บ้าง",
  "ด้วย",
  "หน่อย",
  "เลย",
  "รถ",
  "ปี",
  "มี",
  "ขอ",
  "หา",
  "เอา",
  "ได้",
  "คะ",
  "ค่า",
  "จ้า",
  "จ้ะ",
  "นะ",
  "ล่ะ",
  "ละ",
  "ๆ",
].sort((a, b) => b.length - a.length);

const THAI_RUN_RE = /[฀-๿]+/gu;
const ENGLISH_SUFFIX_RE = /\s*\([^)]*\)\s*$/;

/** Category a single part word names, or null. A carried part may be the full category
 *  name, which can embed another category's alias ("…หน้าแผงแอร์ (Condenser Fan Motor)"),
 *  so an exact category name wins over the alias matcher. */
function resolvePartCategory(part: string, rows: CategoryAliasResolverRow[]): string | null {
  const key = normalizeSearchText(part);
  const exact = rows.find((row) => row.category?.isActive && normalizeSearchText(row.category.name) === key);
  if (exact?.category) return exact.category.name;
  const match = matchCategoryAliasRows([part], rows);
  return match?.kind === "MATCH" ? match.categoryName : null;
}

/**
 * True when the customer's LATEST message names the same part category as `partType`
 * ("แผงหน้าไททัน" and "แผงแอร์" are both the condenser). Only the latest message
 * counts: an older one usually belongs to the part being replaced.
 */
export function chatPartHasCategoryEvidence(
  partType: string,
  latestText: string | null | undefined,
  rows: CategoryAliasResolverRow[],
): boolean {
  const category = resolvePartCategory(partType, rows);
  if (!category) return false;
  return matchAllCategoryAliasRows(latestText, rows).matches.some((match) => match.categoryName === category);
}

function trimEdgeParticles(run: string): string {
  let rest = run;
  for (;;) {
    const head = EDGE_PARTICLES.find((particle) => rest.startsWith(particle));
    if (head) {
      rest = rest.slice(head.length);
      continue;
    }
    const tail = EDGE_PARTICLES.find((particle) => rest.endsWith(particle));
    if (!tail) return rest;
    rest = rest.slice(0, -tail.length);
  }
}

/**
 * The longest run of Thai text left after removing the car, numbers, politeness and
 * price words — the words we cannot explain. Latin leftovers are ignored: they are
 * nearly always a trim or engine name ("gen3", "commonrail"). Null when nothing is left.
 */
export function findUnexplainedPartWords(
  latestText: string | null | undefined,
  vehicleWords: Array<string | null | undefined>,
): string | null {
  let text = (latestText ?? "").normalize("NFC").toLowerCase();
  const removable = vehicleWords
    .map((word) => word?.normalize("NFC").trim().toLowerCase() ?? "")
    .filter((word) => word.length >= MIN_VEHICLE_WORD_LENGTH)
    .sort((a, b) => b.length - a.length);
  for (const word of [...removable, ...FILLER_PHRASES]) text = text.split(word).join(" ");

  const leftovers = (text.match(THAI_RUN_RE) ?? [])
    .map(trimEdgeParticles)
    .filter((run) => run.length >= MIN_UNEXPLAINED_LENGTH);
  return leftovers.sort((a, b) => b.length - a.length)[0] ?? null;
}

/**
 * Decides whether an ungrounded classifier part must be confirmed with the customer.
 * Fails open (null → the carried part stays, as before) when either part has no known
 * category, both name the same one, or the message has no unexplained words.
 */
export function assessChatPartMentionConflict(input: {
  classifierPartType: string;
  carriedPartType: string;
  latestText: string | null | undefined;
  vehicleWords: Array<string | null | undefined>;
  rows: CategoryAliasResolverRow[];
}): ChatPartMentionConflict | null {
  const classifierCategory = resolvePartCategory(input.classifierPartType, input.rows);
  const carriedCategory = resolvePartCategory(input.carriedPartType, input.rows);
  if (!classifierCategory || !carriedCategory || classifierCategory === carriedCategory) return null;

  const mention = findUnexplainedPartWords(input.latestText, input.vehicleWords);
  if (!mention) return null;
  return { mention, suggestion: input.classifierPartType.replace(ENGLISH_SUFFIX_RE, "").trim() };
}

// ── จูน-voiced messages ──────────────────────────────────────────────────────

const CONFIRM_PROMPT_LEAD = "จูนขอเช็กชนิดอะไหล่ให้ชัวร์ก่อนนะคะ 🙏";
const CONFIRM_PROMPT_RE =
  /จูนขอเช็กชนิดอะไหล่ให้ชัวร์ก่อนนะคะ 🙏 "([^"\n]{1,40})" หมายถึง ([^\n]{1,60}?) ใช่ไหมคะ/u;

/** Asks the customer to confirm the part. The first line is read back from history by
 *  {@link resolveChatPartConfirmationReplay} when the customer answers "ใช่". */
export function buildChatPartConfirmPrompt(input: { mention: string; partLabel: string }): string {
  return [
    `${CONFIRM_PROMPT_LEAD} "${quoteMention(input.mention)}" หมายถึง ${input.partLabel.trim()} ใช่ไหมคะ`,
    'ถ้าใช่ ตอบ "ใช่" ได้เลยค่ะ ถ้าไม่ใช่ รบกวนพิมพ์ชื่ออะไหล่อีกครั้ง หรือส่งรูปอะไหล่เดิมมาได้เลยนะคะ',
  ].join("\n");
}

/** Asked after the customer rejected our reading. Never a hand-off: the AI stays active. */
export function buildChatPartMentionAskReply(mention: string): string {
  return `จูนยังไม่แน่ใจว่า "${quoteMention(mention)}" หมายถึงอะไหล่ตัวไหนค่ะ 🙏 รบกวนพิมพ์ชื่ออะไหล่อีกครั้ง (เช่น คอมแอร์ แผงแอร์ คอยล์เย็น) หรือส่งรูปอะไหล่เดิมมาได้เลยนะคะ`;
}

function parseChatPartConfirmPrompt(
  text: string | null | undefined,
): { mention: string; partLabel: string } | null {
  const match = text?.match(CONFIRM_PROMPT_RE);
  if (!match) return null;
  const mention = match[1].trim();
  const partLabel = match[2].trim();
  return mention && partLabel ? { mention, partLabel } : null;
}

/**
 * Recognises a bare yes/no to {@link buildChatPartConfirmPrompt} and returns the
 * original question to run again — followed by the confirmed part on a yes.
 */
export function resolveChatPartConfirmationReplay(input: {
  latestText: string | null | undefined;
  history: ChatReplyHistoryItem[];
}): (ChatPartConfirmation & { replayText: string }) | null {
  const replay = findChatConfirmationReplay(input, parseChatPartConfirmPrompt);
  if (!replay) return null;
  const { kind, prompt, originalText } = replay;
  return {
    kind,
    mention: prompt.mention,
    partLabel: prompt.partLabel,
    replayText: kind === "confirmed" ? `${originalText}\n${prompt.partLabel}` : originalText,
  };
}
