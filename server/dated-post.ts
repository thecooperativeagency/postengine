import {
  addUtcDays,
  chicagoDayRange,
  formatChicagoYmd,
} from "./publish-gate";

/**
 * Dated vs evergreen classification for missed-slot handling.
 *
 * Evergreen copy (car photos, food, general facts, general business CTAs)
 * has no deadline. Dated copy is tied to a holiday, an explicit calendar
 * date, or a short relative window ("this weekend only", "ends Saturday").
 *
 * occasion_date is the Chicago calendar day the post is tied to. The post
 * may still run through the end of that day. expires_at, when set, is an
 * additional hard timestamp. The earlier of the two is the deadline.
 * isEvergreen true is a manual override: the post keeps rolling and can be
 * approved even after that deadline.
 *
 * Yearless holidays and dates use the calendar year whose occurrence is
 * closest to the post's scheduled time (or "now" when it has no slot).
 * An explicit year in the copy always wins.
 */

export const PAST_OCCASION_APPROVAL_REASON =
  "Dated post occasion has passed and cannot be approved. Set isEvergreen to true to override.";

export const EXPIRED_OCCASION_APPROVAL_REASON =
  "Post is expired because its occasion passed. Set isEvergreen to true before approving it.";

export const DATED_PUBLISH_BLOCK_REASON =
  "Dated post occasion has passed and will not be published";

export type PostDatingFields = {
  isEvergreen?: boolean | null;
  occasionDate?: string | null;
  expiresAt?: string | null;
  expiredReason?: string | null;
  caption?: string | null;
  captionFacebook?: string | null;
  captionGmb?: string | null;
  captionTiktok?: string | null;
  vehicleInfo?: string | null;
  scheduledFor?: string | null;
  status?: string | null;
  approvedAt?: string | null;
};

export type PostClassification = {
  dated: boolean;
  occasionDate: string | null;
  label: string | null;
  matches: string[];
};

export type DatedDeadline = {
  dated: boolean;
  evergreenOverride: boolean;
  occasionDate: string | null;
  expiresAt: string | null;
  deadlineAt: Date | null;
  label: string | null;
};

type MonthDay = { month: number; day: number };

type Holiday = {
  label: string;
  pattern: RegExp;
  date: (year: number) => MonthDay | null;
};

const WEEKDAY_INDEX: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const MONTH_INDEX: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const MONTH_NAME = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const WEEKDAY_NAME = "sunday|monday|tuesday|wednesday|thursday|friday|saturday";
const NUMERIC_FRACTIONS = new Set(["1/2", "1/3", "1/4", "2/3", "3/4", "1/8", "3/8", "5/8", "7/8"]);

const HANUKKAH_LAST_DAY = [
  "2024-01-02",
  "2025-01-02",
  "2025-12-22",
  "2026-12-12",
  "2028-01-01",
  "2028-12-20",
  "2029-12-09",
  "2030-12-28",
  "2031-12-17",
  "2032-12-06",
  "2033-12-26",
  "2035-01-01",
];

type Hit = { start: number; end: number; ymd: string | null; label: string };

export function postDatingText(post: PostDatingFields): string {
  return [post.vehicleInfo, post.caption, post.captionFacebook, post.captionGmb, post.captionTiktok]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n");
}

export function postDatingAnchor(post: PostDatingFields, now = new Date()): Date {
  if (post.scheduledFor) {
    const scheduled = new Date(post.scheduledFor);
    if (!Number.isNaN(scheduled.getTime())) return scheduled;
  }
  return now;
}

export function classifyPostText(text: string, anchor = new Date()): PostClassification {
  const source = text || "";
  const hits = keepLongestNonOverlapping([
    ...holidayHits(source, anchor),
    ...explicitDateHits(source, anchor),
    ...relativeHits(source, anchor),
  ]);
  if (hits.length === 0) {
    return { dated: false, occasionDate: null, label: null, matches: [] };
  }
  const datedHits = hits.filter((hit) => hit.ymd);
  const occasionDate = datedHits.length > 0
    ? datedHits.map((hit) => hit.ymd as string).sort().at(-1) ?? null
    : null;
  const matches = hits.map((hit) => hit.label);
  return {
    dated: true,
    occasionDate,
    label: unique(matches).join(", "),
    matches,
  };
}

export function resolveDatedDeadline(post: PostDatingFields, now = new Date()): DatedDeadline {
  const storedOccasion = normalizeYmd(post.occasionDate);
  const storedExpires = normalizeIso(post.expiresAt);
  if (post.isEvergreen === true) {
    return {
      dated: false,
      evergreenOverride: true,
      occasionDate: storedOccasion,
      expiresAt: storedExpires,
      deadlineAt: null,
      label: null,
    };
  }
  const classified = classifyPostText(postDatingText(post), postDatingAnchor(post, now));
  const occasionDate = storedOccasion ?? classified.occasionDate;
  const dated = Boolean(storedOccasion || storedExpires || classified.dated);
  const labelParts = [
    storedOccasion ? `occasion ${storedOccasion}` : null,
    storedExpires ? `expires ${storedExpires}` : null,
    !storedOccasion && !storedExpires ? classified.label : null,
  ].filter((part): part is string => Boolean(part));
  return {
    dated,
    evergreenOverride: false,
    occasionDate,
    expiresAt: storedExpires,
    deadlineAt: dated ? earliestDeadline(occasionDate, storedExpires) : null,
    label: labelParts.join("; ") || null,
  };
}

export function datedOccasionPassed(post: PostDatingFields, now = new Date()): boolean {
  const deadline = resolveDatedDeadline(post, now);
  return Boolean(deadline.dated && deadline.deadlineAt && now.getTime() >= deadline.deadlineAt.getTime());
}

/**
 * A human approval recorded at or after the occasion deadline is an explicit
 * decision to send the post anyway. An earlier approval does not.
 */
export function approvalOverridesDatedExpiry(post: PostDatingFields, now = new Date()): boolean {
  const approvedAt = post.approvedAt?.trim();
  if (!approvedAt) return false;
  const approvedMs = Date.parse(approvedAt);
  if (!Number.isFinite(approvedMs)) return false;
  const deadline = resolveDatedDeadline(post, now);
  if (!deadline.dated || !deadline.deadlineAt) return false;
  return approvedMs >= deadline.deadlineAt.getTime();
}

export function pollerSkipsPost(post: PostDatingFields, now = new Date()): boolean {
  if (post.status === "expired") return true;
  if (!datedOccasionPassed(post, now)) return false;
  return !approvalOverridesDatedExpiry(post, now);
}

/** Kept for callers that still want the old refusal. Approve-publish does not use it. */
export function datedApprovalDecision(
  post: PostDatingFields,
  now = new Date(),
): { ok: false; reason: string } | null {
  if (post.isEvergreen === true) return null;
  if (post.status === "expired") {
    const datedExpiry = datedOccasionPassed(post, now)
      || /occasion|dated post/i.test(post.expiredReason || "");
    if (datedExpiry) return { ok: false, reason: EXPIRED_OCCASION_APPROVAL_REASON };
    return null;
  }
  if (datedOccasionPassed(post, now)) {
    return { ok: false, reason: PAST_OCCASION_APPROVAL_REASON };
  }
  return null;
}

export function isDatedApprovalRefusal(reason: string): boolean {
  return reason === PAST_OCCASION_APPROVAL_REASON || reason === EXPIRED_OCCASION_APPROVAL_REASON;
}

export function approvePublishStatus(successfulCount: number, failed: Array<{ error: string }>): number {
  if (failed.length === 0) return 200;
  if (successfulCount === 0 && failed.every((row) => isDatedApprovalRefusal(row.error))) return 400;
  return 207;
}

export type DatedFieldPatch = {
  occasionDate?: string | null;
  expiresAt?: string | null;
  isEvergreen?: boolean | null;
};

export function readDatedPostFields(
  body: Record<string, unknown>,
): { ok: true; patch: DatedFieldPatch } | { ok: false; error: string } {
  const patch: DatedFieldPatch = {};
  if (Object.prototype.hasOwnProperty.call(body, "occasionDate")) {
    const parsed = parseOccasionDate(body.occasionDate);
    if (!parsed.ok) return parsed;
    patch.occasionDate = parsed.value;
    delete body.occasionDate;
  }
  if (Object.prototype.hasOwnProperty.call(body, "expiresAt")) {
    const parsed = parseExpiresAt(body.expiresAt);
    if (!parsed.ok) return parsed;
    patch.expiresAt = parsed.value;
    delete body.expiresAt;
  }
  if (Object.prototype.hasOwnProperty.call(body, "isEvergreen")) {
    const parsed = parseEvergreenFlag(body.isEvergreen);
    if (!parsed.ok) return parsed;
    patch.isEvergreen = parsed.value;
    delete body.isEvergreen;
  }
  return { ok: true, patch };
}

function holidayHits(text: string, anchor: Date): Hit[] {
  const hits: Hit[] = [];
  for (const holiday of HOLIDAYS) {
    const regex = new RegExp(holiday.pattern.source, holiday.pattern.flags.includes("g")
      ? holiday.pattern.flags
      : `${holiday.pattern.flags}g`);
    for (const match of text.matchAll(regex)) {
      const token = match[0];
      if (!token) continue;
      hits.push({
        start: match.index ?? 0,
        end: (match.index ?? 0) + token.length,
        ymd: holiday.label === "Hanukkah" ? closestListedDate(HANUKKAH_LAST_DAY, anchor) : pickHolidayYmd(holiday, anchor),
        label: holiday.label,
      });
    }
  }
  return hits;
}

function explicitDateHits(text: string, anchor: Date): Hit[] {
  const hits: Hit[] = [];
  const monthFirst = new RegExp(
    `\\b(${MONTH_NAME})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(\\d{4}|\\d{2}))?\\b`,
    "gi",
  );
  for (const match of text.matchAll(monthFirst)) {
    const month = MONTH_INDEX[match[1].toLowerCase().replace(".", "")];
    const built = buildExplicitDate(month, Number(match[2]), match[3], anchor);
    if (!built) continue;
    hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, ymd: built, label: built });
  }
  const dayFirst = new RegExp(
    `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+of\\s+(${MONTH_NAME})(?:\\s*,?\\s*(\\d{4}|\\d{2}))?\\b`,
    "gi",
  );
  for (const match of text.matchAll(dayFirst)) {
    const month = MONTH_INDEX[match[2].toLowerCase()];
    const built = buildExplicitDate(month, Number(match[1]), match[3], anchor);
    if (!built) continue;
    hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, ymd: built, label: built });
  }
  const numeric = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/gi;
  for (const match of text.matchAll(numeric)) {
    const fraction = `${Number(match[1])}/${Number(match[2])}`;
    if (!match[3] && NUMERIC_FRACTIONS.has(fraction)) continue;
    const after = text.slice((match.index ?? 0) + match[0].length);
    if (!match[3] && /^\s*(?:off|price|ton)\b/i.test(after)) continue;
    const built = buildExplicitDate(Number(match[1]), Number(match[2]), match[3], anchor);
    if (!built) continue;
    hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, ymd: built, label: built });
  }
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
  for (const match of text.matchAll(iso)) {
    const built = dateInYear(Number(match[1]), Number(match[2]), Number(match[3]));
    if (!built) continue;
    hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, ymd: built, label: built });
  }
  return hits;
}

function relativeHits(text: string, anchor: Date): Hit[] {
  const hits: Hit[] = [];
  const ends = new RegExp(`\\b(?:ends?|ending|through|thru|until|till|til)\\s+(?:on\\s+)?(${WEEKDAY_NAME})\\b`, "gi");
  for (const match of text.matchAll(ends)) {
    const ymd = weekdayOnAnchor(anchor, WEEKDAY_INDEX[match[1].toLowerCase()], true);
    hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, ymd, label: `ends ${match[1].toLowerCase()}` });
  }
  const onlyDay = new RegExp(`\\b(${WEEKDAY_NAME})\\s+only\\b|\\bonly\\s+(?:on\\s+)?(${WEEKDAY_NAME})\\b|\\bthis\\s+(${WEEKDAY_NAME})\\b`, "gi");
  for (const match of text.matchAll(onlyDay)) {
    const name = (match[1] || match[2] || match[3]).toLowerCase();
    const ymd = weekdayOnAnchor(anchor, WEEKDAY_INDEX[name], false);
    hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, ymd, label: name });
  }
  const weekend = /\bthis\s+weekend(?:\s+only)?\b|\bonly\s+this\s+weekend\b/gi;
  for (const match of text.matchAll(weekend)) {
    const ymd = weekdayOnAnchor(anchor, 0, false);
    hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, ymd, label: "this weekend" });
  }
  const today = /\b(?:today|tonight)\s+only\b|\bonly\s+(?:today|tonight)\b/gi;
  for (const match of text.matchAll(today)) {
    const ymd = formatChicagoYmd(anchor);
    hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, ymd, label: "today only" });
  }
  const tomorrow = /\btomorrow\s+only\b|\bonly\s+tomorrow\b/gi;
  for (const match of text.matchAll(tomorrow)) {
    const ymd = addUtcDays(formatChicagoYmd(anchor), 1);
    hits.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, ymd, label: "tomorrow only" });
  }
  return hits;
}

function buildExplicitDate(month: number, day: number, yearRaw: string | undefined, anchor: Date): string | null {
  if (!month || month < 1 || month > 12) return null;
  if (yearRaw && yearRaw.length === 4) return dateInYear(Number(yearRaw), month, day);
  if (yearRaw && yearRaw.length === 2) {
    const value = Number(yearRaw);
    const year = value >= 70 ? 1900 + value : 2000 + value;
    return dateInYear(year, month, day);
  }
  return pickMonthDay(month, day, anchor);
}

function pickHolidayYmd(holiday: Holiday, anchor: Date): string | null {
  const year = Number(formatChicagoYmd(anchor).slice(0, 4));
  const anchorMs = chicagoDayRange(formatChicagoYmd(anchor)).start.getTime();
  let best: { ymd: string; distance: number } | null = null;
  for (const candidateYear of [year - 1, year, year + 1]) {
    const monthDay = holiday.date(candidateYear);
    if (!monthDay) continue;
    const ymd = dateInYear(candidateYear, monthDay.month, monthDay.day);
    if (!ymd) continue;
    const distance = Math.abs(chicagoDayRange(ymd).start.getTime() - anchorMs);
    if (!best || distance < best.distance) best = { ymd, distance };
  }
  return best?.ymd ?? null;
}

function pickMonthDay(month: number, day: number, anchor: Date): string | null {
  const year = Number(formatChicagoYmd(anchor).slice(0, 4));
  const anchorMs = chicagoDayRange(formatChicagoYmd(anchor)).start.getTime();
  let best: { ymd: string; distance: number } | null = null;
  for (const candidateYear of [year - 1, year, year + 1]) {
    const ymd = dateInYear(candidateYear, month, day);
    if (!ymd) continue;
    const distance = Math.abs(chicagoDayRange(ymd).start.getTime() - anchorMs);
    if (!best || distance < best.distance) best = { ymd, distance };
  }
  return best?.ymd ?? null;
}

function closestListedDate(dates: string[], anchor: Date): string | null {
  const anchorMs = chicagoDayRange(formatChicagoYmd(anchor)).start.getTime();
  let best: { ymd: string; distance: number } | null = null;
  for (const ymd of dates) {
    if (!normalizeYmd(ymd)) continue;
    const distance = Math.abs(chicagoDayRange(ymd).start.getTime() - anchorMs);
    if (!best || distance < best.distance) best = { ymd, distance };
  }
  return best?.ymd ?? null;
}

function weekdayOnAnchor(anchor: Date, target: number, allowRecent: boolean): string {
  const ymd = formatChicagoYmd(anchor);
  const dow = new Date(`${ymd}T00:00:00.000Z`).getUTCDay();
  let forward = (target - dow + 7) % 7;
  if (allowRecent && forward >= 5) forward -= 7;
  return addUtcDays(ymd, forward);
}

function earliestDeadline(occasionDate: string | null, expiresAt: string | null): Date | null {
  const times: number[] = [];
  if (occasionDate) times.push(chicagoDayRange(addUtcDays(occasionDate, 1)).start.getTime());
  if (expiresAt) {
    const instant = new Date(expiresAt).getTime();
    if (!Number.isNaN(instant)) times.push(instant);
  }
  if (times.length === 0) return null;
  return new Date(Math.min(...times));
}

function keepLongestNonOverlapping(hits: Hit[]): Hit[] {
  const sorted = [...hits].sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const kept: Hit[] = [];
  for (const hit of sorted) {
    const overlaps = kept.some((other) => hit.start < other.end && other.start < hit.end);
    if (overlaps) continue;
    kept.push(hit);
  }
  return kept.sort((a, b) => a.start - b.start);
}

function dateInYear(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function nthWeekday(year: number, month: number, weekday: number, n: number): MonthDay | null {
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((weekday - firstDow + 7) % 7) + (n - 1) * 7;
  if (!dateInYear(year, month, day)) return null;
  return { month, day };
}

function lastWeekday(year: number, month: number, weekday: number): MonthDay {
  const last = new Date(Date.UTC(year, month, 0));
  const day = last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7);
  return { month, day };
}

function easterSunday(year: number): MonthDay {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}

function shiftMonthDay(year: number, monthDay: MonthDay, days: number): MonthDay {
  const shifted = new Date(Date.UTC(year, monthDay.month - 1, monthDay.day + days));
  return { month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function normalizeYmd(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  return dateInYear(Number(trimmed.slice(0, 4)), Number(trimmed.slice(5, 7)), Number(trimmed.slice(8, 10)));
}

function normalizeIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function parseOccasionDate(value: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value == null || value === "") return { ok: true, value: null };
  if (typeof value !== "string" || !normalizeYmd(value)) {
    return { ok: false, error: "occasionDate must be YYYY-MM-DD or null" };
  }
  return { ok: true, value: normalizeYmd(value) };
}

function parseExpiresAt(value: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value == null || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: "expiresAt must be an ISO timestamp, YYYY-MM-DD, or null" };
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    if (!normalizeYmd(value)) return { ok: false, error: "expiresAt must be a real date" };
    return { ok: true, value: chicagoDayRange(addUtcDays(value, 1)).start.toISOString() };
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return { ok: false, error: "expiresAt must be an ISO timestamp, YYYY-MM-DD, or null" };
  return { ok: true, value: parsed.toISOString() };
}

function parseEvergreenFlag(value: unknown): { ok: true; value: boolean | null } | { ok: false; error: string } {
  if (value == null || value === "") return { ok: true, value: null };
  if (value === true || value === 1 || value === "true") return { ok: true, value: true };
  if (value === false || value === 0 || value === "false") return { ok: true, value: false };
  return { ok: false, error: "isEvergreen must be true, false, or null" };
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

const HOLIDAYS: Holiday[] = [
  { label: "New Year's Eve", pattern: /\bnew year(?:'s|s)?\s+eve\b/i, date: () => ({ month: 12, day: 31 }) },
  { label: "New Year's Day", pattern: /\bnew year(?:'s|s)?\s+day\b|\bhappy new year\b|\bnew year\b/i, date: () => ({ month: 1, day: 1 }) },
  { label: "MLK Day", pattern: /\bmlk\b|\bmartin luther king(?:\s+jr\.?)?(?:\s+day)?\b/i, date: (year) => nthWeekday(year, 1, 1, 3) },
  { label: "Valentine's Day", pattern: /\bvalentine(?:'s|s)?(?:\s+day)?\b/i, date: () => ({ month: 2, day: 14 }) },
  { label: "Presidents Day", pattern: /\bpresident(?:'s|s)?\s+day\b/i, date: (year) => nthWeekday(year, 2, 1, 3) },
  { label: "St. Patrick's Day", pattern: /\bst\.?\s*patrick(?:'s|s)?(?:\s+day)?\b|\bsaint patrick(?:'s|s)?(?:\s+day)?\b/i, date: () => ({ month: 3, day: 17 }) },
  { label: "Easter", pattern: /\beaster\b/i, date: (year) => easterSunday(year) },
  { label: "Mother's Day", pattern: /\bmother(?:'s|s)?\s+day\b/i, date: (year) => nthWeekday(year, 5, 0, 2) },
  { label: "Memorial Day", pattern: /\bmemorial day\b/i, date: (year) => lastWeekday(year, 5, 1) },
  { label: "Father's Day", pattern: /\bfather(?:'s|s)?\s+day\b/i, date: (year) => nthWeekday(year, 6, 0, 3) },
  { label: "Juneteenth", pattern: /\bjuneteenth\b/i, date: () => ({ month: 6, day: 19 }) },
  { label: "Independence Day", pattern: /\bindependence day\b|\bfourth of july\b|\b4th of july\b|\bjuly fourth\b|\bjuly 4(?:th)?\b/i, date: () => ({ month: 7, day: 4 }) },
  { label: "Labor Day", pattern: /\blabor day\b/i, date: (year) => nthWeekday(year, 9, 1, 1) },
  { label: "Halloween", pattern: /\bhalloween\b/i, date: () => ({ month: 10, day: 31 }) },
  { label: "Veterans Day", pattern: /\bveteran(?:'s|s)?\s+day\b/i, date: () => ({ month: 11, day: 11 }) },
  { label: "Thanksgiving", pattern: /\bthanksgiving\b|\bturkey day\b/i, date: (year) => nthWeekday(year, 11, 4, 4) },
  {
    label: "Black Friday",
    pattern: /\bblack friday\b/i,
    date: (year) => {
      const thanksgiving = nthWeekday(year, 11, 4, 4);
      return thanksgiving ? shiftMonthDay(year, thanksgiving, 1) : null;
    },
  },
  {
    label: "Small Business Saturday",
    pattern: /\bsmall business saturday\b/i,
    date: (year) => {
      const thanksgiving = nthWeekday(year, 11, 4, 4);
      return thanksgiving ? shiftMonthDay(year, thanksgiving, 2) : null;
    },
  },
  {
    label: "Cyber Monday",
    pattern: /\bcyber monday\b/i,
    date: (year) => {
      const thanksgiving = nthWeekday(year, 11, 4, 4);
      return thanksgiving ? shiftMonthDay(year, thanksgiving, 4) : null;
    },
  },
  { label: "Christmas Eve", pattern: /\bchristmas eve\b|\bxmas eve\b/i, date: () => ({ month: 12, day: 24 }) },
  { label: "Christmas", pattern: /\bchristmas\b|\bxmas\b/i, date: () => ({ month: 12, day: 25 }) },
  { label: "Boxing Day", pattern: /\bboxing day\b/i, date: () => ({ month: 12, day: 26 }) },
  { label: "Hanukkah", pattern: /\bhanukkah\b|\bchanukah\b/i, date: () => null },
  { label: "holidays", pattern: /\bholidays\b|\bholiday (?:sale|event|weekend|specials?|party|parties)\b/i, date: () => ({ month: 1, day: 1 }) },
];
