import { test } from "node:test";
import * as assert from "node:assert/strict";

import {
  legacyCaptionBootPatch,
  preserveExactCaptionEdit,
  runLegacyCaptionBootPass,
  sanitizeLegacyCaption,
} from "../server/post-sanitizer";

const CTA = "Click our link in bio to shop our special offers.";
const CTAS = [CTA, "Click to shop our special offers. https://example.com/specials", null];

const EXACT_CAPTION = `The BMW Road Home Sales Event is on.\r\n\n#BMWX5\n\n---\n${CTA}\n`;
const EXACT_FACEBOOK = `  Facebook line\n#keep\n---\n${CTA}`;
const EXACT_GMB = `GMB line\n\n**Twitter:** skip me\n${CTA} `;
const EXACT_TIKTOK = `  TikTok line #hash  \n${CTA}`;

function exactPost(status: "held" | "approved", id: number) {
  return {
    id,
    dealershipId: id,
    status,
    captionExact: true as const,
    caption: EXACT_CAPTION,
    captionFacebook: EXACT_FACEBOOK,
    captionGmb: EXACT_GMB,
    captionTiktok: EXACT_TIKTOK,
    hashtags: "#BMWX5 #keep",
    ctaBlock: CTA,
  };
}

test("the boot sanitizer leaves captionExact posts byte-identical", () => {
  const held = exactPost("held", 11);
  const approved = exactPost("approved", 12);
  assert.notEqual(sanitizeLegacyCaption(held.caption, CTAS), held.caption);
  assert.notEqual(sanitizeLegacyCaption(held.captionFacebook, CTAS), held.captionFacebook);
  assert.notEqual(sanitizeLegacyCaption(held.captionGmb, CTAS), held.captionGmb);
  assert.notEqual(sanitizeLegacyCaption(held.captionTiktok, CTAS), held.captionTiktok);

  assert.equal(legacyCaptionBootPatch(held, CTAS), null);
  assert.equal(legacyCaptionBootPatch({ ...approved, caption_exact: "true", captionExact: undefined }, CTAS), null);

  const after = runLegacyCaptionBootPass([held, approved], () => CTAS);
  assert.equal(after[0], held);
  assert.equal(after[1], approved);
  assert.equal(after[0].caption, EXACT_CAPTION);
  assert.equal(after[0].captionFacebook, EXACT_FACEBOOK);
  assert.equal(after[0].captionGmb, EXACT_GMB);
  assert.equal(after[0].captionTiktok, EXACT_TIKTOK);
  assert.equal(after[0].hashtags, "#BMWX5 #keep");
  assert.equal(after[1].caption, EXACT_CAPTION);
  assert.equal(after[1].captionTiktok, EXACT_TIKTOK);
});

test("the boot sanitizer still rewrites posts that are not captionExact", () => {
  const loose = {
    id: 3,
    dealershipId: 1,
    status: "queued",
    captionExact: false,
    caption: EXACT_CAPTION,
    captionFacebook: EXACT_FACEBOOK,
    captionGmb: EXACT_GMB,
    captionTiktok: EXACT_TIKTOK,
    hashtags: "#BMWX5",
  };
  const [after] = runLegacyCaptionBootPass([loose], () => CTAS);
  assert.equal(after.caption, sanitizeLegacyCaption(EXACT_CAPTION, CTAS));
  assert.equal(after.captionFacebook, sanitizeLegacyCaption(EXACT_FACEBOOK, CTAS));
  assert.equal(after.captionGmb, sanitizeLegacyCaption(EXACT_GMB, CTAS));
  assert.equal(after.captionTiktok, EXACT_TIKTOK);
  assert.equal(after.hashtags, null);
  assert.notEqual(after.caption, EXACT_CAPTION);
});

test("editing a caption on a captionExact post does not sanitize it", () => {
  const existing = exactPost("approved", 21);
  const submitted = {
    caption: EXACT_CAPTION,
    captionFacebook: EXACT_FACEBOOK,
    captionGmb: EXACT_GMB,
    captionTiktok: EXACT_TIKTOK,
    vehicleInfo: "BMW Road Home",
  };
  const saved = preserveExactCaptionEdit(existing, submitted);
  assert.equal(saved.caption, EXACT_CAPTION);
  assert.equal(saved.captionFacebook, EXACT_FACEBOOK);
  assert.equal(saved.captionGmb, EXACT_GMB);
  assert.equal(saved.captionTiktok, EXACT_TIKTOK);
  assert.notEqual(saved.caption, sanitizeLegacyCaption(EXACT_CAPTION, CTAS));
  assert.notEqual(saved.captionFacebook, sanitizeLegacyCaption(EXACT_FACEBOOK, CTAS));
  assert.notEqual(saved.captionGmb, sanitizeLegacyCaption(EXACT_GMB, CTAS));
  assert.notEqual(saved.captionTiktok, sanitizeLegacyCaption(EXACT_TIKTOK, CTAS));

  const edited = {
    ...existing,
    caption: saved.caption,
    captionFacebook: saved.captionFacebook,
    captionGmb: saved.captionGmb,
    captionTiktok: saved.captionTiktok,
  };
  const [afterBoot] = runLegacyCaptionBootPass([edited], () => CTAS);
  assert.equal(afterBoot, edited);
  assert.equal(afterBoot.caption, EXACT_CAPTION);
  assert.equal(afterBoot.captionFacebook, EXACT_FACEBOOK);
  assert.equal(afterBoot.captionGmb, EXACT_GMB);
  assert.equal(afterBoot.captionTiktok, EXACT_TIKTOK);
});
