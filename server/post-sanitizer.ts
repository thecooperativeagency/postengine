export function cleanText(value?: string | null): string {
  return (value || "").trim();
}

export function stripHashtagLines(text?: string | null): string {
  if (!text) return "";
  return text
    .split(/\n+/)
    .filter((part) => !part.trim().startsWith("#"))
    .join("\n\n")
    .trim();
}

export function isCaptionExact(post: { captionExact?: unknown; caption_exact?: unknown } | null | undefined): boolean {
  const value = post?.captionExact ?? post?.caption_exact;
  return value === true || value === 1 || value === "1" || value === "true";
}

const PLATFORM_CAPTION_FIELDS = ["caption", "captionFacebook", "captionGmb", "captionTiktok"] as const;

type PlatformCaptionField = (typeof PLATFORM_CAPTION_FIELDS)[number];

export type LegacyCaptionPost = {
  caption?: string | null;
  captionFacebook?: string | null;
  captionGmb?: string | null;
  captionTiktok?: string | null;
  hashtags?: string | null;
  captionExact?: unknown;
  caption_exact?: unknown;
};

export type LegacyCaptionBootPatch = {
  caption: string;
  captionFacebook: string;
  captionGmb: string;
  hashtags: null;
};

/** Boot-time rewrite. Exact posts are not updated, so every platform caption stays byte-identical. */
export function legacyCaptionBootPatch(
  post: LegacyCaptionPost,
  ctas: Array<string | null | undefined> = [],
): LegacyCaptionBootPatch | null {
  if (isCaptionExact(post)) return null;

  const cleanedCaption = sanitizeLegacyCaption(post.caption, ctas);
  const cleanedFacebook = sanitizeLegacyCaption(post.captionFacebook, ctas);
  const cleanedGmb = sanitizeLegacyCaption(post.captionGmb, ctas);

  const shouldUpdate =
    post.hashtags !== null ||
    cleanedCaption !== (post.caption || "") ||
    cleanedFacebook !== (post.captionFacebook || "") ||
    cleanedGmb !== (post.captionGmb || "");

  if (!shouldUpdate) return null;

  return {
    caption: cleanedCaption,
    captionFacebook: cleanedFacebook,
    captionGmb: cleanedGmb,
    hashtags: null,
  };
}

export function runLegacyCaptionBootPass<T extends LegacyCaptionPost>(
  posts: T[],
  ctasForPost: (post: T) => Array<string | null | undefined> = () => [],
): T[] {
  return posts.map((post) => {
    const patch = legacyCaptionBootPatch(post, ctasForPost(post));
    if (!patch) return post;
    return { ...post, ...patch };
  });
}

/**
 * Caption edits. Exact posts store the submitted platform captions with no sanitizer pass.
 * Other posts are also stored as submitted; this path is not the boot sanitizer.
 */
export function preserveExactCaptionEdit<T extends LegacyCaptionPost>(
  existing: LegacyCaptionPost,
  submitted: T,
): T {
  if (!isCaptionExact(existing) && !isCaptionExact(submitted)) return submitted;
  const next = { ...submitted };
  for (const field of PLATFORM_CAPTION_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(submitted, field)) {
      next[field] = submitted[field] as T[PlatformCaptionField];
    }
  }
  return next;
}

export function sanitizeLegacyCaption(text?: string | null, ctas: Array<string | null | undefined> = []): string {
  if (!text) return "";

  const loweredCtas = ctas
    .map((value) => cleanText(value).toLowerCase())
    .filter(Boolean);

  const lines = String(text)
    .replace(/\r/g, "")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith("#"))
    .filter((line) => line !== "---")
    .filter((line) => !/^\*\*twitter/i.test(line))
    .filter((line) => !loweredCtas.includes(line.toLowerCase()));

  return lines.join("\n\n").trim();
}

export function joinParts(...parts: Array<string | null | undefined>): string {
  return parts.map((part) => cleanText(part)).filter(Boolean).join("\n\n");
}
