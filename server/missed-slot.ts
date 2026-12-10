import {
  approvalOverridesDatedExpiry,
  datedOccasionPassed,
  resolveDatedDeadline,
  type DatedDeadline,
} from "./dated-post";
import {
  CHICAGO_TZ,
  addUtcDays,
  chicagoTimeOfDay,
  chicagoWallTime,
  earliestRescheduleYmd,
  evaluatePublishIdempotency,
  formatChicagoTimestamp,
  formatChicagoYmd,
  publishOverdueWindowMs,
  slotPastApprovalWindow,
  type PublishGatePost,
} from "./publish-gate";

const OCCUPYING_STATUSES = new Set(["queued", "scheduled", "approved", "published"]);
const RESCHEDULE_STATUSES = new Set(["scheduled", "approved"]);

export type MissedSlotMove<T extends PublishGatePost = PublishGatePost> = {
  id: number;
  dealershipId: number;
  status: string;
  from: string;
  to: string;
  fromChicago: string | null;
  toChicago: string | null;
  post: T;
};

export type MissedSlotExpiration<T extends PublishGatePost = PublishGatePost> = {
  id: number;
  dealershipId: number;
  status: string;
  reason: string;
  occasionDate: string | null;
  post: T;
};

export type MissedSlotFlag<T extends PublishGatePost = PublishGatePost> = {
  id: number;
  dealershipId: number;
  reason: string;
  post: T;
};

export type MissedSlotRescheduleResult<T extends PublishGatePost = PublishGatePost> = {
  posts: T[];
  moves: Array<MissedSlotMove<T>>;
  expirations: Array<MissedSlotExpiration<T>>;
  flags: Array<MissedSlotFlag<T>>;
};

export function postOccupiesChicagoDay(post: PublishGatePost): string | null {
  if (!OCCUPYING_STATUSES.has(post.status)) return null;
  const raw = post.scheduledFor || (post.status === "published" ? post.publishedAt : null);
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  return formatChicagoYmd(date);
}

export function shouldRescheduleMissedPost(
  post: PublishGatePost,
  now = new Date(),
  windowMs = publishOverdueWindowMs(),
): boolean {
  if (post.status === "held" || post.heldAt) return false;
  if (post.status === "rejected" || post.status === "published" || post.status === "expired" || post.status === "draft") {
    return false;
  }
  if (!RESCHEDULE_STATUSES.has(post.status)) return false;
  if (post.publishedAt) return false;
  if (post.status === "approved" && post.approvedAt?.trim() && post.approvedBy?.trim()) {
    const deadline = resolveDatedDeadline(post, now);
    const occasionStillAhead = Boolean(
      deadline.dated && deadline.deadlineAt && now.getTime() < deadline.deadlineAt.getTime(),
    );
    if (!occasionStillAhead) return false;
  }
  if (evaluatePublishIdempotency(post).zernioIds.length > 0) return false;
  if (!post.scheduledFor) return false;
  return slotPastApprovalWindow(post, now, windowMs);
}

export function nextOpenSlot(
  post: PublishGatePost,
  occupiedDays: ReadonlySet<string>,
  now = new Date(),
): Date {
  if (!post.scheduledFor) {
    throw new Error("Post has no scheduled time");
  }
  const original = new Date(post.scheduledFor);
  if (Number.isNaN(original.getTime())) {
    throw new Error("Post has an invalid scheduled time");
  }
  const time = chicagoTimeOfDay(original);
  let day = earliestRescheduleYmd(now);
  while (occupiedDays.has(day)) {
    day = addUtcDays(day, 1);
  }
  return chicagoWallTime(day, time);
}

export function buildMissedSlotReschedulePatch(
  post: PublishGatePost,
  nextSlot: Date,
  now = new Date(),
) {
  const from = post.scheduledFor!;
  const to = nextSlot.toISOString();
  return {
    scheduledFor: to,
    rescheduledFrom: from,
    rescheduledAt: now.toISOString(),
  };
}

export function missedSlotMoveLogDetails(from: string, to: string): string {
  const fromChicago = formatChicagoTimestamp(from);
  const toChicago = formatChicagoTimestamp(to);
  return `Moved missed slot from ${fromChicago ?? from} to ${toChicago ?? to} (${CHICAGO_TZ})`;
}

function canExpireDatedPost(post: PublishGatePost): boolean {
  if (post.isEvergreen === true) return false;
  if (post.status === "held" || post.heldAt) return false;
  if (post.status === "approved" && post.approvedAt?.trim() && post.approvedBy?.trim()) return false;
  if (post.status !== "scheduled" && post.status !== "approved") return false;
  if (post.publishedAt) return false;
  if (evaluatePublishIdempotency(post).zernioIds.length > 0) return false;
  return true;
}

function passedOccasionReason(deadline: DatedDeadline, now: Date): string | null {
  if (!deadline.dated || !deadline.deadlineAt) return null;
  if (now.getTime() < deadline.deadlineAt.getTime()) return null;
  const when = deadline.label || deadline.occasionDate || "dated occasion";
  return `Dated post occasion passed (${when}); not rolled forward`;
}

function rollCrossesDeadline(deadline: DatedDeadline, nextSlot: Date): string | null {
  if (!deadline.dated) return null;
  const when = deadline.label || deadline.occasionDate || "dated occasion";
  if (!deadline.deadlineAt) {
    return `Dated post (${when}) has no occasion date; not rolled forward`;
  }
  if (nextSlot.getTime() < deadline.deadlineAt.getTime()) return null;
  return `Rolling this dated post to ${formatChicagoYmd(nextSlot)} would pass its occasion (${when})`;
}

export function applyMissedSlotReschedule<T extends PublishGatePost>(
  posts: T[],
  now = new Date(),
  windowMs = publishOverdueWindowMs(),
): MissedSlotRescheduleResult<T> {
  const occupancy = new Map<number, Set<string>>();
  const ensureStore = (dealershipId: number) => {
    let days = occupancy.get(dealershipId);
    if (!days) {
      days = new Set();
      occupancy.set(dealershipId, days);
    }
    return days;
  };

  for (const post of posts) {
    const day = postOccupiesChicagoDay(post);
    if (day) ensureStore(post.dealershipId).add(day);
  }

  const byId = new Map(posts.map((post) => [post.id, post]));
  const moves: Array<MissedSlotMove<T>> = [];
  const expirations: Array<MissedSlotExpiration<T>> = [];
  const flags: Array<MissedSlotFlag<T>> = [];
  const expiredIds = new Set<number>();

  const expire = (post: T, reason: string, deadline: DatedDeadline) => {
    const days = ensureStore(post.dealershipId);
    const currentDay = postOccupiesChicagoDay(post);
    if (currentDay) days.delete(currentDay);
    const occasionDate = post.occasionDate || deadline.occasionDate || null;
    const updated = {
      ...post,
      status: "expired",
      expiredAt: now.toISOString(),
      expiredReason: reason,
      occasionDate,
    };
    byId.set(post.id, updated);
    expiredIds.add(post.id);
    expirations.push({
      id: post.id,
      dealershipId: post.dealershipId,
      status: post.status,
      reason,
      occasionDate,
      post: updated,
    });
  };

  const datedPosts = [...posts].sort((a, b) => String(a.scheduledFor).localeCompare(String(b.scheduledFor)) || a.id - b.id);
  for (const post of datedPosts) {
    if (!canExpireDatedPost(post)) continue;
    const deadline = resolveDatedDeadline(post, now);
    const reason = passedOccasionReason(deadline, now);
    if (!reason) continue;
    expire(post, reason, deadline);
  }

  const candidates = posts
    .filter((post) => !expiredIds.has(post.id) && shouldRescheduleMissedPost(post, now, windowMs))
    .sort((a, b) => String(a.scheduledFor).localeCompare(String(b.scheduledFor)) || a.id - b.id);

  for (const post of candidates) {
    const days = ensureStore(post.dealershipId);
    const currentDay = postOccupiesChicagoDay(post);
    if (currentDay) days.delete(currentDay);
    const nextSlot = nextOpenSlot(post, days, now);
    const deadline = resolveDatedDeadline(post, now);
    const blocked = rollCrossesDeadline(deadline, nextSlot);
    if (blocked) {
      const approved = post.status === "approved" && Boolean(post.approvedAt?.trim()) && Boolean(post.approvedBy?.trim());
      if (approved) {
        if (currentDay) days.add(currentDay);
        continue;
      }
      expire(post, blocked, deadline);
      continue;
    }
    const patch = buildMissedSlotReschedulePatch(post, nextSlot, now);
    const occasionDate = post.occasionDate || deadline.occasionDate || null;
    const updated = { ...post, ...patch, ...(occasionDate && !post.occasionDate ? { occasionDate } : {}) };
    byId.set(post.id, updated);
    days.add(formatChicagoYmd(nextSlot));
    moves.push({
      id: post.id,
      dealershipId: post.dealershipId,
      status: post.status,
      from: patch.rescheduledFrom,
      to: patch.scheduledFor,
      fromChicago: formatChicagoTimestamp(patch.rescheduledFrom),
      toChicago: formatChicagoTimestamp(patch.scheduledFor),
      post: updated,
    });
  }

  for (const post of posts) {
    if (expiredIds.has(post.id)) continue;
    if (post.status !== "approved" || !post.approvedAt?.trim() || !post.approvedBy?.trim()) continue;
    if (post.isEvergreen === true) continue;
    if (!datedOccasionPassed(post, now)) continue;
    if (approvalOverridesDatedExpiry(post, now)) continue;
    const current = byId.get(post.id) ?? post;
    const deadline = resolveDatedDeadline(current, now);
    const reason = passedOccasionReason(deadline, now);
    if (!reason) continue;
    flags.push({
      id: post.id,
      dealershipId: post.dealershipId,
      reason,
      post: current,
    });
  }

  return {
    posts: posts.map((post) => byId.get(post.id) ?? post),
    moves,
    expirations,
    flags,
  };
}
