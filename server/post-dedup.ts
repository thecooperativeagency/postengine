/**
 * Photo duplicate check.
 *
 * A post collides when any of its images matches an image on another post
 * for the same store inside the 21-day window. The match is a SHA-256 of
 * the file bytes when we have one, otherwise a normalized media URL.
 * The vehicle model is not part of this check. Reposting the same model
 * with new photos is allowed.
 *
 * Human publish approval does not stop on this. Automated, not-yet-approved
 * posts are held. An already-approved post is flagged and may still publish.
 */

export const RECENT_DUPLICATE_WINDOW_MS = 21 * 24 * 60 * 60 * 1000;

const ACTIVE_DUPLICATE_STATUSES = new Set(["queued", "scheduled", "approved", "held", "published"]);
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|avi)$/i;
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|heic|heif)$/i;
const TRACKING_PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid", "igshid"];

export interface PhotoDuplicateCandidate {
  id?: number;
  dealershipId: number;
  status: string;
  scheduledFor?: string | null;
  publishedAt?: string | null;
  createdAt?: string | null;
  mediaUrls?: string | string[] | null;
  mediaHashes?: string | Array<string | null> | null;
  mediaType?: string | null;
  approvedAt?: string | null;
  approvedBy?: string | null;
  vehicleInfo?: string | null;
}

export type PhotoDuplicateContext = "approval" | "automated" | "publish";

export type PhotoDuplicateDisposition = {
  action: "allow" | "hold" | "flag";
  reason: string | null;
  duplicateId: number | null;
};

export function hasExplicitPublishApproval(post: {
  status?: string | null;
  approvedAt?: string | null;
  approvedBy?: string | null;
}): boolean {
  return post.status === "approved"
    && Boolean(post.approvedAt?.trim())
    && Boolean(post.approvedBy?.trim());
}

export function normalizeMediaUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    url.hash = "";
    url.hostname = url.hostname.toLowerCase();
    for (const key of TRACKING_PARAMS) url.searchParams.delete(key);
    if ((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80")) {
      url.port = "";
    }
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const search = url.searchParams.toString();
    return `${url.protocol}//${url.host}${path}${search ? `?${search}` : ""}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, "");
  }
}

function parseStringList(value: string | string[] | Array<string | null> | null | undefined): Array<string | null> {
  if (Array.isArray(value)) {
    return value.map((item) => (item == null ? null : String(item)));
  }
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => (item == null ? null : String(item)));
    }
  } catch {
    return [value];
  }
  return [];
}

export function isImageUrl(url: string, mediaType: string | null | undefined): boolean {
  const path = url.split("?")[0].split("#")[0];
  if (VIDEO_EXT.test(path)) return false;
  if (IMAGE_EXT.test(path)) return true;
  const type = (mediaType || "").toLowerCase();
  if (type === "video") return false;
  return true;
}

export type ImageFingerprint = {
  hash: string | null;
  url: string;
};

export function imageFingerprints(post: PhotoDuplicateCandidate): ImageFingerprint[] {
  const urls = parseStringList(post.mediaUrls).map((item) => (item || "").trim());
  const hashes = parseStringList(post.mediaHashes);
  const fingerprints: ImageFingerprint[] = [];
  for (let index = 0; index < urls.length; index += 1) {
    const rawUrl = urls[index];
    if (!rawUrl || !isImageUrl(rawUrl, post.mediaType)) continue;
    const hash = (hashes[index] || "").trim().toLowerCase() || null;
    const url = normalizeMediaUrl(rawUrl);
    if (!hash && !url) continue;
    fingerprints.push({ hash, url });
  }
  return fingerprints;
}

export function photosShareFingerprint(left: ImageFingerprint, right: ImageFingerprint): boolean {
  if (left.hash && right.hash && left.hash === right.hash) return true;
  if (left.url && right.url && left.url === right.url) return true;
  return false;
}

function getAnchorTime(candidate: PhotoDuplicateCandidate) {
  return candidate.publishedAt || candidate.scheduledFor || candidate.createdAt || null;
}

export function findRecentPhotoDuplicate(
  target: PhotoDuplicateCandidate,
  existingPosts: PhotoDuplicateCandidate[],
  nowIso?: string,
): PhotoDuplicateCandidate | null {
  const targetImages = imageFingerprints(target);
  if (targetImages.length === 0) return null;

  const anchorIso = nowIso || getAnchorTime(target);
  const anchorTime = anchorIso ? Date.parse(anchorIso) : Date.now();
  if (!Number.isFinite(anchorTime)) return null;

  for (const existing of existingPosts) {
    if (existing.id != null && existing.id === target.id) continue;
    if (existing.dealershipId !== target.dealershipId) continue;
    if (!ACTIVE_DUPLICATE_STATUSES.has(existing.status)) continue;

    const existingImages = imageFingerprints(existing);
    if (!existingImages.some((image) => targetImages.some((targetImage) => photosShareFingerprint(targetImage, image)))) {
      continue;
    }

    const existingAnchor = getAnchorTime(existing);
    if (!existingAnchor) continue;
    const existingTime = Date.parse(existingAnchor);
    if (!Number.isFinite(existingTime)) continue;
    if (Math.abs(anchorTime - existingTime) <= RECENT_DUPLICATE_WINDOW_MS) {
      return existing;
    }
  }

  return null;
}

export function samePhotoReason(duplicate: { id?: number }): string {
  return `Same photo as post #${duplicate.id}`;
}

export function photoDuplicateDisposition(
  target: PhotoDuplicateCandidate,
  existingPosts: PhotoDuplicateCandidate[],
  context: PhotoDuplicateContext,
  nowIso?: string,
): PhotoDuplicateDisposition {
  const duplicate = findRecentPhotoDuplicate(target, existingPosts, nowIso);
  if (!duplicate || duplicate.id == null) {
    return { action: "allow", reason: null, duplicateId: null };
  }
  const reason = samePhotoReason(duplicate);
  if (context === "approval") {
    return { action: "flag", reason, duplicateId: duplicate.id };
  }
  if (context === "publish" && hasExplicitPublishApproval(target)) {
    return { action: "flag", reason, duplicateId: duplicate.id };
  }
  return { action: "hold", reason, duplicateId: duplicate.id };
}

export type PolicyFlag = {
  message: string;
  at: string;
  relatedPostId?: number;
};

export function parsePolicyFlags(raw: string | null | undefined): PolicyFlag[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is PolicyFlag => {
      return Boolean(item) && typeof item === "object" && typeof (item as PolicyFlag).message === "string";
    });
  } catch {
    return [];
  }
}

export function mergePolicyFlagMessages(
  raw: string | null | undefined,
  messages: Array<string | null | undefined>,
  at: string,
  relatedPostId?: number | null,
): string {
  const existing = parsePolicyFlags(raw);
  for (const message of messages) {
    if (!message) continue;
    if (existing.some((flag) => flag.message === message)) continue;
    existing.push({
      message,
      at,
      ...(relatedPostId != null ? { relatedPostId } : {}),
    });
  }
  return JSON.stringify(existing);
}
