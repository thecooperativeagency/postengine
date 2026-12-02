/**
 * Signed weekly review links and the shared batch-approve decision.
 * Approval only sets the publish-gate state (approved + approved_at + approved_by
 * and clears hold fields). The Zernio poller is the only publisher.
 */

import crypto from "crypto";
import { formatIgMentionLine } from "@shared/ig-mentions";
import { safeEqual } from "./auth";
import {
  CHICAGO_TZ,
  addUtcDays,
  buildApprovePublishPatch,
  buildReleaseHoldPatch,
  chicagoDayRange,
  evaluateApproveForPublish,
  formatChicagoTimestamp,
  formatChicagoYmd,
  type PublishGatePost,
} from "./publish-gate";

export const REVIEW_LINK_SECRET_ENV = "REVIEW_LINK_SECRET";
export const DEFAULT_REVIEW_LINK_DAYS = 7;
export const MAX_REVIEW_LINK_DAYS = 14;
export const MAX_REVIEW_RANGE_DAYS = 31;
export const COVERAGE_HORIZON_DAYS = 14;
export const WEEKLY_REVIEW_ACTOR = "weekly-review";

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export class ReviewLinkDisabledError extends Error {
  constructor() {
    super("Weekly review links are disabled. Set REVIEW_LINK_SECRET.");
    this.name = "ReviewLinkDisabledError";
  }
}

export class ReviewLinkInvalidError extends Error {
  constructor() {
    super("Invalid review link");
    this.name = "ReviewLinkInvalidError";
  }
}

export class ReviewLinkExpiredError extends Error {
  constructor() {
    super("Review link expired");
    this.name = "ReviewLinkExpiredError";
  }
}

export type ReviewTokenPayload = {
  from: string;
  to: string;
  store?: number;
  exp: number;
};

export type BatchApproveResult =
  | { id: number; result: "approved" | "already_approved" | "past_due" | "not_found" }
  | { id: number; result: "error"; reason: string };

export type ApprovalWrite = {
  id: number;
  dealershipId: number;
  patch: {
    status: "approved";
    approvedAt: string;
    approvedBy: string;
    heldAt: null;
    heldReason: null;
    statusBeforeHold: null;
  };
};

export type ReviewScope = {
  from: string;
  to: string;
  store?: number;
};

export function reviewLinkSecret(): string | null {
  const value = process.env[REVIEW_LINK_SECRET_ENV]?.trim() || "";
  return value || null;
}

export function assertCalendarYmd(value: string, label: string): void {
  if (!YMD.test(value)) throw new Error(`${label} must be YYYY-MM-DD`);
  const [year, month, day] = value.split("-").map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new Error(`${label} is not a real calendar date`);
  }
}

export function assertReviewRange(from: string, to: string): void {
  assertCalendarYmd(from, "from");
  assertCalendarYmd(to, "to");
  if (from > to) throw new Error("from must be on or before to");
  const span = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
  if (span > MAX_REVIEW_RANGE_DAYS) {
    throw new Error(`date range cannot exceed ${MAX_REVIEW_RANGE_DAYS} days`);
  }
}

function canonicalPayload(payload: ReviewTokenPayload): ReviewTokenPayload {
  const out: ReviewTokenPayload = { from: payload.from, to: payload.to, exp: payload.exp };
  if (payload.store != null) out.store = payload.store;
  return out;
}

function isPayload(value: unknown): value is ReviewTokenPayload {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  if (typeof row.from !== "string" || typeof row.to !== "string" || typeof row.exp !== "number") return false;
  if (!Number.isFinite(row.exp) || !Number.isInteger(row.exp)) return false;
  if (row.store != null && (typeof row.store !== "number" || !Number.isInteger(row.store) || row.store <= 0)) return false;
  try {
    assertReviewRange(row.from, row.to);
  } catch {
    return false;
  }
  const keys = Object.keys(row);
  const allowed = row.store == null ? ["from", "to", "exp"] : ["from", "to", "store", "exp"];
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

export function signReviewToken(payload: ReviewTokenPayload, secret: string, now = new Date()): string {
  if (!secret) throw new ReviewLinkDisabledError();
  const body = canonicalPayload(payload);
  const nowSec = Math.floor(now.getTime() / 1000);
  const maxExp = nowSec + MAX_REVIEW_LINK_DAYS * 24 * 60 * 60;
  if (body.exp > maxExp) throw new Error("Review link expiry cannot exceed 14 days");
  if (body.exp <= nowSec) throw new Error("Review link expiry must be in the future");
  const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyReviewToken(token: string, secret: string, now = new Date()): ReviewTokenPayload {
  if (!secret) throw new ReviewLinkDisabledError();
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new ReviewLinkInvalidError();
  const expected = crypto.createHmac("sha256", secret).update(parts[0]).digest("base64url");
  if (!safeEqual(expected, parts[1])) throw new ReviewLinkInvalidError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    throw new ReviewLinkInvalidError();
  }
  if (!isPayload(parsed)) throw new ReviewLinkInvalidError();
  if (parsed.exp * 1000 <= now.getTime()) throw new ReviewLinkExpiredError();
  return parsed;
}

export function mintReviewToken(
  input: { from: string; to: string; store?: number; expiresInDays?: number },
  now = new Date(),
): { token: string; payload: ReviewTokenPayload } {
  const secret = reviewLinkSecret();
  if (!secret) throw new ReviewLinkDisabledError();
  const days = input.expiresInDays ?? DEFAULT_REVIEW_LINK_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_REVIEW_LINK_DAYS) {
    throw new Error(`expiresInDays must be an integer from 1 to ${MAX_REVIEW_LINK_DAYS}`);
  }
  assertReviewRange(input.from, input.to);
  if (input.store != null && (!Number.isInteger(input.store) || input.store <= 0)) {
    throw new Error("store must be a dealership id");
  }
  const payload = canonicalPayload({
    from: input.from,
    to: input.to,
    exp: Math.floor(now.getTime() / 1000) + days * 24 * 60 * 60,
    ...(input.store != null ? { store: input.store } : {}),
  });
  return { token: signReviewToken(payload, secret, now), payload };
}

export function reviewLinkUrl(base: string, token: string): string {
  const root = base.replace(/\/$/, "");
  return `${root}/review/${encodeURIComponent(token)}`;
}

export function postInReviewWindow(
  post: { dealershipId: number; scheduledFor?: string | null },
  scope: ReviewScope,
): boolean {
  if (scope.store != null && post.dealershipId !== scope.store) return false;
  if (!post.scheduledFor) return false;
  const when = new Date(post.scheduledFor);
  if (Number.isNaN(when.getTime())) return false;
  const start = chicagoDayRange(scope.from).start;
  const end = chicagoDayRange(scope.to).end;
  return when >= start && when < end;
}

function parseStore(value: unknown): number | undefined {
  if (value == null || value === "") return undefined;
  const store = Number(value);
  if (!Number.isInteger(store) || store <= 0) throw new Error("store must be a dealership id");
  return store;
}

export function parseBatchApproveBody(body: unknown): { ids: number[] | null; scope: ReviewScope | null; store?: number } {
  const row = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const hasIds = Array.isArray(row.ids);
  const hasRange = row.from != null || row.to != null;
  const store = parseStore(row.store);
  if (!hasIds && !hasRange) throw new Error("Provide ids or from and to");
  let ids: number[] | null = null;
  if (hasIds) {
    const raw = row.ids as unknown[];
    if (raw.length === 0) throw new Error("ids must contain at least one post id");
    if (raw.length > 500) throw new Error("ids cannot exceed 500");
    ids = raw.map((id) => Number(id));
    if (ids.some((id) => !Number.isInteger(id) || id <= 0)) throw new Error("ids must be positive integers");
  }
  if (!hasRange) return { ids, scope: null, ...(store != null ? { store } : {}) };
  if (typeof row.from !== "string" || typeof row.to !== "string") {
    throw new Error("from and to must be YYYY-MM-DD");
  }
  assertReviewRange(row.from, row.to);
  return { ids, scope: { from: row.from, to: row.to, ...(store != null ? { store } : {}) } };
}

function fullyApproved(post: PublishGatePost): boolean {
  return post.status === "approved" && Boolean(post.approvedAt?.trim()) && Boolean(post.approvedBy?.trim());
}

/** A held row is judged as if the hold were released in the same action. */
function asIfHoldReleased(post: PublishGatePost): PublishGatePost {
  if (post.status === "held") {
    const released = buildReleaseHoldPatch(post);
    return released ? { ...post, ...released } : post;
  }
  if (post.heldAt) {
    return { ...post, heldAt: null, heldReason: null, statusBeforeHold: null };
  }
  return post;
}

export function decideWeeklyApprovals(args: {
  requestedIds: number[];
  postsById: Map<number, PublishGatePost>;
  allPosts: PublishGatePost[];
  scope?: ReviewScope | null;
  /** Store filter used when ids are sent without a date range. */
  store?: number;
  now?: Date;
  approvedBy: string;
}): { results: BatchApproveResult[]; writes: ApprovalWrite[] } {
  const now = args.now ?? new Date();
  const approvedBy = args.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy is required");
  const approvePatch = buildApprovePublishPatch(approvedBy, now);
  const results: BatchApproveResult[] = [];
  const writes: ApprovalWrite[] = [];
  const seen = new Set<number>();

  for (const id of args.requestedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const post = args.postsById.get(id);
    if (!post) {
      results.push({ id, result: "not_found" });
      continue;
    }
    const outsideRange = args.scope && !postInReviewWindow(post, args.scope);
    const outsideStore = !args.scope && args.store != null && post.dealershipId !== args.store;
    if (outsideRange || outsideStore) {
      results.push({ id, result: "error", reason: "Outside the requested date range or store" });
      continue;
    }
    if (post.status === "published" || post.status === "rejected") {
      results.push({ id, result: "error", reason: `Cannot approve a ${post.status} post` });
      continue;
    }
    if (fullyApproved(post)) {
      results.push({ id, result: "already_approved" });
      continue;
    }
    if (!post.scheduledFor) {
      results.push({ id, result: "error", reason: "Post has no scheduled time" });
      continue;
    }
    const scheduled = new Date(post.scheduledFor);
    if (Number.isNaN(scheduled.getTime())) {
      results.push({ id, result: "error", reason: "Post has an invalid scheduled time" });
      continue;
    }
    if (scheduled.getTime() <= now.getTime()) {
      results.push({ id, result: "past_due" });
      continue;
    }
    const view = asIfHoldReleased(post);
    const siblings = args.allPosts.filter((other) => other.dealershipId === post.dealershipId);
    const decision = evaluateApproveForPublish(view, siblings, now);
    if (!decision.ok) {
      results.push({ id, result: "error", reason: decision.reason });
      continue;
    }
    const patch: ApprovalWrite["patch"] = {
      ...approvePatch,
      heldAt: null,
      heldReason: null,
      statusBeforeHold: null,
    };
    writes.push({ id, dealershipId: post.dealershipId, patch });
    results.push({ id, result: "approved" });
  }

  return { results, writes };
}

export function commitApprovalWrites(
  writes: ApprovalWrite[],
  deps: {
    transaction: <T>(fn: () => T) => T;
    update: (write: ApprovalWrite) => unknown;
    log: (write: ApprovalWrite) => void;
  },
): void {
  if (writes.length === 0) return;
  deps.transaction(() => {
    for (const write of writes) {
      const updated = deps.update(write);
      if (!updated) throw new Error(`Failed to update post ${write.id}`);
      deps.log(write);
    }
  });
}

export function summarizeBatchResults(results: BatchApproveResult[]): {
  approved: number;
  skipped: number;
  skippedItems: Array<{ id: number; result: string; reason: string }>;
} {
  let approved = 0;
  const skippedItems: Array<{ id: number; result: string; reason: string }> = [];
  for (const row of results) {
    switch (row.result) {
      case "approved":
        approved += 1;
        break;
      case "already_approved":
        skippedItems.push({ id: row.id, result: row.result, reason: "Already approved" });
        break;
      case "past_due":
        skippedItems.push({ id: row.id, result: row.result, reason: "Past due. Left in place for the next open slot." });
        break;
      case "not_found":
        skippedItems.push({ id: row.id, result: row.result, reason: "Not found" });
        break;
      case "error":
        skippedItems.push({ id: row.id, result: row.result, reason: row.reason });
        break;
      default: {
        const unreachable: never = row;
        throw new Error(`Unknown approve result ${JSON.stringify(unreachable)}`);
      }
    }
  }
  return { approved, skipped: skippedItems.length, skippedItems };
}

export type CoverageStore = {
  storeId: number;
  store: string;
  approvedFutureCount: number;
  daysCovered: number;
  firstUncoveredDate: string | null;
  nextApprovedAt: string | null;
};

export function queueCoverage(
  posts: PublishGatePost[],
  dealerships: Array<{ id: number; name: string }>,
  now = new Date(),
): {
  timezone: string;
  generatedAt: string;
  horizonDays: number;
  stores: CoverageStore[];
} {
  const today = formatChicagoYmd(now);
  const days = Array.from({ length: COVERAGE_HORIZON_DAYS }, (_, index) => addUtcDays(today, index));
  const daySet = new Set(days);
  const stores = dealerships.map((store) => {
    const future = posts
      .filter((post) => {
        if (post.dealershipId !== store.id || post.status !== "approved" || !post.scheduledFor) return false;
        const when = new Date(post.scheduledFor);
        return !Number.isNaN(when.getTime()) && when.getTime() > now.getTime();
      })
      .sort((a, b) => String(a.scheduledFor).localeCompare(String(b.scheduledFor)));
    const covered = new Set<string>();
    for (const post of future) {
      const ymd = formatChicagoYmd(new Date(post.scheduledFor!));
      if (daySet.has(ymd)) covered.add(ymd);
    }
    return {
      storeId: store.id,
      store: store.name,
      approvedFutureCount: future.length,
      daysCovered: covered.size,
      firstUncoveredDate: days.find((day) => !covered.has(day)) ?? null,
      nextApprovedAt: future[0]?.scheduledFor ?? null,
    };
  });
  return {
    timezone: CHICAGO_TZ,
    generatedAt: now.toISOString(),
    horizonDays: COVERAGE_HORIZON_DAYS,
    stores,
  };
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function safeMediaUrl(url: string): string | null {
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.href;
  } catch {
    return null;
  }
  return null;
}

function mediaKind(url: string, mediaType: string | null | undefined): "image" | "video" {
  if ((mediaType || "").toLowerCase() === "video") return "video";
  if (/\.(mp4|mov|webm|m4v)(\?|$)/i.test(url)) return "video";
  return "image";
}

export type ReviewPagePost = PublishGatePost & {
  captionTiktok?: string | null;
  igCollaborators?: string | null;
  igUserTags?: string | null;
};

function statusLabel(status: string): string {
  switch (status) {
    case "held":
      return "Held";
    case "draft":
      return "Draft";
    case "approved":
      return "Approved";
    case "scheduled":
      return "Scheduled";
    case "queued":
      return "Queued";
    case "published":
      return "Published";
    case "rejected":
      return "Rejected";
    case "expired":
      return "Expired";
    default:
      return status;
  }
}

export function renderReviewPage(args: {
  payload: ReviewTokenPayload;
  token: string;
  posts: ReviewPagePost[];
  dealerships: Array<{ id: number; name: string }>;
  summary?: { approved: number; skipped: number; skippedItems: Array<{ id: number; result: string; reason: string }> } | null;
}): string {
  const storeName = args.payload.store == null
    ? "All stores"
    : args.dealerships.find((dealer) => dealer.id === args.payload.store)?.name || `Store ${args.payload.store}`;
  const groups = new Map<string, ReviewPagePost[]>();
  const sorted = [...args.posts].sort((a, b) => String(a.scheduledFor).localeCompare(String(b.scheduledFor)) || a.id - b.id);
  for (const post of sorted) {
    const when = post.scheduledFor ? new Date(post.scheduledFor) : null;
    const day = when && !Number.isNaN(when.getTime()) ? formatChicagoYmd(when) : "Unscheduled";
    const list = groups.get(day) || [];
    list.push(post);
    groups.set(day, list);
  }

  const summary = args.summary
    ? `<section class="summary">
        <h2>Approve all</h2>
        <p>Approved ${args.summary.approved}. Skipped ${args.summary.skipped}.</p>
        ${args.summary.skippedItems.length === 0 ? "" : `<ul>${args.summary.skippedItems.map((item) => `<li>#${item.id}: ${esc(item.reason)}</li>`).join("")}</ul>`}
      </section>`
    : "";

  const days = [...groups.entries()].map(([day, posts]) => {
    const cards = posts.map((post) => {
      const dealer = args.dealerships.find((item) => item.id === post.dealershipId)?.name || `Store ${post.dealershipId}`;
      const platforms = parseStringArray(post.platforms);
      const igLine = formatIgMentionLine(post);
      const urls = parseStringArray(post.mediaUrls).map(safeMediaUrl).filter((url): url is string => Boolean(url));
      const first = urls[0] || null;
      const kind = first ? mediaKind(first, post.mediaType) : null;
      const media = !first
        ? `<div class="media empty">No media</div>`
        : kind === "video"
          ? `<video class="media" src="${esc(first)}" muted playsinline preload="metadata" controls></video>`
          : `<img class="media" src="${esc(first)}" alt="">`;
      const extraCaptions = [
        post.captionTiktok && post.captionTiktok !== post.caption ? ["TikTok", post.captionTiktok] : null,
        post.captionFacebook && post.captionFacebook !== post.caption ? ["Facebook", post.captionFacebook] : null,
        post.captionGmb && post.captionGmb !== post.caption ? ["Google", post.captionGmb] : null,
      ].filter((row): row is [string, string] => Boolean(row));
      return `<article class="card">
        ${media}
        <div class="body">
          <div class="meta">
            <span class="status status-${esc(post.status)}">${esc(statusLabel(post.status))}</span>
            <span>${esc(dealer)}</span>
            <span>${esc(formatChicagoTimestamp(post.scheduledFor) || "No time")}</span>
          </div>
          <p class="platforms">${esc(platforms.join(" · ") || "No platforms")}${igLine ? ` · ${esc(igLine)}` : ""}</p>
          <p class="caption">${esc(post.caption || "")}</p>
          ${extraCaptions.map(([label, text]) => `<p class="caption extra"><strong>${esc(label)}</strong><br>${esc(text)}</p>`).join("")}
        </div>
      </article>`;
    }).join("");
    return `<section><h2>${esc(day)}</h2>${cards}</section>`;
  }).join("");

  const action = `/api/review/${encodeURIComponent(args.token)}/approve`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>Weekly review</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: "Segoe UI", Helvetica, Arial, sans-serif; background: #f4f1ea; color: #1c1915; }
    main { max-width: 680px; margin: 0 auto; padding: 20px 16px 48px; }
    h1 { font-size: 1.6rem; margin: 0 0 4px; }
    h2 { font-size: 1rem; margin: 28px 0 10px; }
    .sub { margin: 0 0 16px; color: #5c564c; }
    .card { background: #fff; border-radius: 16px; overflow: hidden; margin: 0 0 14px; box-shadow: 0 1px 2px rgba(0,0,0,.06); }
    .media { display: block; width: 100%; aspect-ratio: 4 / 5; object-fit: cover; background: #e7e1d6; }
    .media.empty { display: grid; place-items: center; color: #6b645b; }
    .body { padding: 14px 14px 16px; }
    .meta { display: flex; flex-wrap: wrap; gap: 8px; font-size: .85rem; color: #5c564c; align-items: center; }
    .status { border-radius: 999px; padding: 2px 8px; background: #efe8dc; color: #1c1915; font-weight: 650; }
    .status-approved { background: #d9f0df; }
    .status-held { background: #fde7c7; }
    .status-draft, .status-queued { background: #e7e7ef; }
    .platforms { font-size: .92rem; margin: 10px 0; }
    .caption { white-space: pre-wrap; margin: 0; line-height: 1.45; }
    .caption.extra { margin-top: 10px; color: #3f3a34; }
    button { width: 100%; margin-top: 8px; border: 0; border-radius: 999px; background: #1f6b4a; color: #fff; font: inherit; font-weight: 700; padding: 14px 16px; }
    .summary { background: #fff; border-radius: 16px; padding: 14px 16px; }
    .summary ul { padding-left: 18px; margin: 8px 0 0; }
    .note { font-size: .85rem; color: #5c564c; }
  </style>
</head>
<body>
  <main>
    <h1>Weekly review</h1>
    <p class="sub">${esc(args.payload.from)} to ${esc(args.payload.to)} · ${esc(storeName)} · Central Time</p>
    ${summary}
    <form method="post" action="${esc(action)}">
      <button type="submit">Approve all</button>
    </form>
    <p class="note">Approve all releases holds and marks eligible posts approved. It does not publish them. A post whose time has already passed is skipped and left for the next open slot.</p>
    ${days || "<p>No posts in this range.</p>"}
  </main>
</body>
</html>`;
}

export function renderReviewMessage(title: string, message: string, statusNote = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${esc(title)}</title>
  <style>
    body { margin: 0; font-family: "Segoe UI", Helvetica, Arial, sans-serif; background: #f4f1ea; color: #1c1915; }
    main { max-width: 680px; margin: 0 auto; padding: 32px 16px; }
  </style>
</head>
<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p>${statusNote ? `<p>${esc(statusNote)}</p>` : ""}</main></body>
</html>`;
}

export const REVIEW_NOINDEX_HEADERS = {
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
} as const;
