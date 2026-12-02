import { classifyPostText, datedOccasionPassed, postDatingAnchor, postDatingText } from "./dated-post";
import { applyMissedSlotReschedule } from "./missed-slot";
import type { PublishGatePost } from "./publish-gate";

/** Statuses the one-off backfill classifies. Scheduled rows are handled live by the rescheduler. */
export const DATED_BACKFILL_STATUSES = ["queued", "held", "approved"] as const;

export type DatedBackfillPost = PublishGatePost & {
  occasionDate?: string | null;
  expiresAt?: string | null;
  isEvergreen?: boolean | null;
  captionFacebook?: string | null;
  captionGmb?: string | null;
  captionTiktok?: string | null;
};

export type DatedBackfillRow = {
  id: number;
  dealershipId: number;
  status: string;
  dated: boolean;
  evergreenOverride: boolean;
  occasionDate: string | null;
  expiresAt: string | null;
  wouldWriteOccasionDate: string | null;
  wouldExpire: boolean;
  reason: string | null;
  preservedManualDate: boolean;
};

export type DatedBackfillResult = {
  dryRun: boolean;
  rows: DatedBackfillRow[];
  wouldExpire: DatedBackfillRow[];
};

const BACKFILL_STATUS_SET = new Set<string>(DATED_BACKFILL_STATUSES);

function storedOccasion(value: string | null | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return null;
  return value.trim();
}

/**
 * Classify queued, held, and approved posts and report which dated rows would expire.
 * Dry-run by default. A second run with the same rows does not propose new writes
 * once occasion_date is already stored. Manual occasion dates are left as they are.
 * This function does not change post status.
 */
export function applyDatedPostBackfill<T extends DatedBackfillPost>(
  posts: T[],
  options: {
    now?: Date;
    dryRun?: boolean;
    persist?: (id: number, patch: { occasionDate: string }) => void;
  } = {},
): DatedBackfillResult {
  const dryRun = options.dryRun !== false;
  const now = options.now ?? new Date();
  const targets = posts.filter((post) => BACKFILL_STATUS_SET.has(post.status));
  const writes = new Map<number, string>();

  const effective = posts.map((post) => {
    if (!BACKFILL_STATUS_SET.has(post.status) || post.isEvergreen === true) return post;
    const existing = storedOccasion(post.occasionDate);
    if (existing) return post;
    const occasionDate = classifyPostText(postDatingText(post), postDatingAnchor(post, now)).occasionDate;
    if (!occasionDate) return post;
    writes.set(post.id, occasionDate);
    return { ...post, occasionDate };
  });

  const simulated = applyMissedSlotReschedule(effective, now);
  const expiredByRescheduler = new Set(simulated.expirations.map((row) => row.id));
  const rows: DatedBackfillRow[] = targets.map((post) => {
    const evergreenOverride = post.isEvergreen === true;
    const manual = storedOccasion(post.occasionDate);
    const proposed = writes.get(post.id) ?? null;
    const effectivePost = effective.find((row) => row.id === post.id) ?? post;
    const classified = classifyPostText(postDatingText(post), postDatingAnchor(post, now));
    const wouldExpire = !evergreenOverride && (
      expiredByRescheduler.has(post.id) || datedOccasionPassed(effectivePost, now)
    );
    const reason = evergreenOverride
      ? "evergreen override"
      : wouldExpire
        ? simulated.expirations.find((row) => row.id === post.id)?.reason
          ?? (datedOccasionPassed(effectivePost, now) ? `Dated post occasion passed (${classified.label || manual || proposed})` : null)
        : classified.label;
    return {
      id: post.id,
      dealershipId: post.dealershipId,
      status: post.status,
      dated: evergreenOverride ? false : Boolean(manual || proposed || classified.dated),
      evergreenOverride,
      occasionDate: manual ?? proposed,
      expiresAt: post.expiresAt ?? null,
      wouldWriteOccasionDate: manual || evergreenOverride ? null : proposed,
      wouldExpire,
      reason,
      preservedManualDate: Boolean(manual && classified.occasionDate && manual !== classified.occasionDate),
    };
  });

  if (!dryRun) {
    if (!options.persist) {
      throw new Error("persist is required when dryRun is false");
    }
    for (const [id, occasionDate] of writes) {
      options.persist(id, { occasionDate });
    }
  }

  return {
    dryRun,
    rows,
    wouldExpire: rows.filter((row) => row.wouldExpire),
  };
}
