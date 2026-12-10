import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { getPublicMediaDir, PUBLIC_MEDIA_ROUTE_PREFIX } from "./public-media";
import { isImageUrl, type PhotoDuplicateCandidate } from "./post-dedup";

export function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256File(filePath: string): string | null {
  try {
    return sha256Buffer(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

/** Local hosted file for a /media/generated URL. Remote URLs return null. */
export function localPathForMediaUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const marker = `${PUBLIC_MEDIA_ROUTE_PREFIX}/`;
    const index = parsed.pathname.indexOf(marker);
    if (index === -1) return null;
    const name = path.basename(decodeURIComponent(parsed.pathname.slice(index + marker.length)));
    if (!name || name === "." || name === ".." || name.includes("/")) return null;
    return path.join(getPublicMediaDir(), name);
  } catch {
    return null;
  }
}

function parseUrlList(value: PhotoDuplicateCandidate["mediaUrls"]): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((item) => String(item ?? "")) : [];
  } catch {
    return [];
  }
}

function parseHashList(value: PhotoDuplicateCandidate["mediaHashes"]): Array<string | null> {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string" && value.trim()
      ? (() => {
        try {
          const parsed = JSON.parse(value);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })()
      : [];
  return raw.map((item) => {
    const hash = item == null ? "" : String(item).trim().toLowerCase();
    return hash || null;
  });
}

/**
 * Fill missing image hashes from local hosted files. Does not write the database.
 * Remote URLs stay null so the caller can fall back to a URL match.
 */
export function fillLocalMediaHashes(post: PhotoDuplicateCandidate): {
  hashes: Array<string | null>;
  changed: boolean;
} {
  const urls = parseUrlList(post.mediaUrls);
  const hashes = parseHashList(post.mediaHashes);
  let changed = hashes.length !== urls.length;
  const next = urls.map((url, index) => {
    const current = hashes[index] ?? null;
    if (!url || !isImageUrl(url, post.mediaType)) return current;
    if (current) return current;
    const localPath = localPathForMediaUrl(url);
    if (!localPath) return null;
    const hashed = sha256File(localPath);
    if (!hashed) return null;
    changed = true;
    return hashed;
  });
  return { hashes: next, changed };
}

export function hydrateMediaHashes<T extends PhotoDuplicateCandidate>(post: T): { post: T; changed: boolean } {
  const filled = fillLocalMediaHashes(post);
  if (!filled.changed) return { post, changed: false };
  return { post: { ...post, mediaHashes: JSON.stringify(filled.hashes) }, changed: true };
}
