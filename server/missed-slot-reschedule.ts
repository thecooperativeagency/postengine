import { applyMissedSlotReschedule, missedSlotMoveLogDetails } from "./missed-slot";
import { mergePolicyFlagMessages } from "./post-dedup";
import { storage } from "./storage";

/**
 * Move missed evergreen posts to the next open store slot.
 * Dated posts whose occasion has passed, or whose next slot would pass it, expire instead.
 * Held rows are left untouched.
 */
export function runMissedSlotReschedule(now = new Date()) {
  const posts = storage.getPosts();
  const plan = applyMissedSlotReschedule(posts, now);
  const movedIds: number[] = [];
  const expiredIds: number[] = [];
  const moves: Array<{
    id: number;
    dealershipId: number;
    status: string;
    from: string;
    to: string;
    fromChicago: string | null;
    toChicago: string | null;
  }> = [];
  const expirations: Array<{
    id: number;
    dealershipId: number;
    status: string;
    reason: string;
    occasionDate: string | null;
  }> = [];

  for (const expiration of plan.expirations) {
    const current = storage.getPost(expiration.id);
    if (!current) continue;
    if (current.isEvergreen) continue;
    if (current.status === "held" || current.heldAt) continue;
    if (current.status !== "scheduled" && current.status !== "approved") continue;
    if (current.publishedAt) continue;
    const saved = storage.updatePost(expiration.id, {
      status: "expired",
      expiredAt: now.toISOString(),
      expiredReason: expiration.reason,
      ...(current.occasionDate ? {} : expiration.occasionDate ? { occasionDate: expiration.occasionDate } : {}),
    });
    if (!saved) continue;
    storage.logActivity({
      postId: saved.id,
      dealershipId: saved.dealershipId,
      action: "expired",
      details: `${expiration.reason}: ${saved.vehicleInfo || saved.postType || "post"}`,
    });
    expiredIds.push(saved.id);
    expirations.push({
      id: saved.id,
      dealershipId: saved.dealershipId,
      status: current.status,
      reason: expiration.reason,
      occasionDate: saved.occasionDate ?? null,
    });
  }

  for (const move of plan.moves) {
    const current = storage.getPost(move.id);
    if (!current) continue;
    if (current.status === "held" || current.heldAt) continue;
    if (current.status !== "scheduled" && current.status !== "approved") continue;
    if (current.scheduledFor !== move.from) continue;
    const saved = storage.updatePost(move.id, {
      scheduledFor: move.to,
      rescheduledFrom: move.from,
      rescheduledAt: now.toISOString(),
      ...(current.occasionDate || !move.post.occasionDate ? {} : { occasionDate: move.post.occasionDate }),
    });
    if (!saved) continue;
    const details = missedSlotMoveLogDetails(move.from, move.to);
    storage.logActivity({
      postId: saved.id,
      dealershipId: saved.dealershipId,
      action: "rescheduled",
      details: `${details}: ${saved.vehicleInfo || saved.postType || "post"}`,
    });
    movedIds.push(saved.id);
    moves.push({
      id: saved.id,
      dealershipId: saved.dealershipId,
      status: saved.status,
      from: move.from,
      to: saved.scheduledFor || move.to,
      fromChicago: move.fromChicago,
      toChicago: move.toChicago,
    });
  }

  for (const flag of plan.flags) {
    const current = storage.getPost(flag.id);
    if (!current) continue;
    if (current.status !== "approved") continue;
    const policyFlags = mergePolicyFlagMessages(current.policyFlags, [flag.reason], now.toISOString());
    if (policyFlags === (current.policyFlags || "[]")) continue;
    const saved = storage.updatePost(flag.id, { policyFlags });
    if (!saved) continue;
    storage.logActivity({
      postId: saved.id,
      dealershipId: saved.dealershipId,
      action: "flagged",
      details: `${flag.reason}: ${saved.vehicleInfo || saved.postType || "post"}`,
    });
  }

  return { movedIds, moves, expiredIds, expirations };
}

export function startMissedSlotRescheduler() {
  const run = () => {
    try {
      const result = runMissedSlotReschedule();
      if (result.moves.length > 0) {
        const summary = result.moves
          .map((move) => `#${move.id} ${move.fromChicago ?? move.from} -> ${move.toChicago ?? move.to}`)
          .join("; ");
        console.log(
          `[Queue] Rescheduled ${result.moves.length} missed post(s) to the next open store slot: ${summary}`,
        );
      }
      if (result.expirations.length > 0) {
        const summary = result.expirations
          .map((expiration) => `#${expiration.id} ${expiration.reason}`)
          .join("; ");
        console.log(`[Queue] Expired ${result.expirations.length} dated post(s) past their occasion: ${summary}`);
      }
    } catch (error) {
      console.error("[Queue] Missed-slot reschedule failed:", error);
    }
  };
  run();
  const timer = setInterval(run, 60 * 1000);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}
