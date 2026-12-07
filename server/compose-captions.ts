import { resolveTikTokCaption } from "@shared/tiktok";
import { cleanText, isCaptionExact, stripHashtagLines, joinParts } from "./post-sanitizer";

export { isCaptionExact };

export interface ComposedPostContent {
  instagram: string;
  facebook: string;
  googlebusiness: string;
  tiktok: string;
}

function rawCaption(value: unknown, fallback = ""): string {
  if (value == null) return fallback;
  const text = String(value);
  return text.length > 0 ? text : fallback;
}

export function composePostContentFrom(
  post: any,
  dealership?: any,
): ComposedPostContent {
  const caption = rawCaption(post?.caption);

  if (isCaptionExact(post)) {
    return {
      instagram: caption,
      facebook: rawCaption(post?.captionFacebook, caption),
      googlebusiness: rawCaption(post?.captionGmb, caption),
      tiktok: resolveTikTokCaption(post),
    };
  }

  const instagramCaption = stripHashtagLines(post?.caption);
  const facebookCaption = stripHashtagLines(post?.captionFacebook || post?.caption);
  const gmbCaption = stripHashtagLines(post?.captionGmb);

  const instagramCta = cleanText(post?.ctaBlock || dealership?.instagramCta || dealership?.captionTemplate || "");
  const facebookCta = cleanText(dealership?.facebookCta || instagramCta);
  const gmbCta = cleanText(dealership?.gmbCta || instagramCta);
  const facebookLink = cleanText(dealership?.facebookLink || "");
  const gmbLink = cleanText(dealership?.gmbLink || "");

  return {
    instagram: joinParts(instagramCaption, instagramCta),
    facebook: joinParts(facebookCaption, facebookLink, facebookCta),
    googlebusiness: joinParts(gmbCaption, gmbLink, gmbCta),
    // Hashtags stay. There is no TikTok CTA, and the Instagram linkin.bio line is not reused.
    tiktok: resolveTikTokCaption(post),
  };
}
