import { test } from "node:test";
import * as assert from "node:assert/strict";
import Database from "better-sqlite3";

import { posts } from "@shared/schema";
import {
  DATED_PUBLISH_BLOCK_REASON,
  EXPIRED_OCCASION_APPROVAL_REASON,
  PAST_OCCASION_APPROVAL_REASON,
  approvalOverridesDatedExpiry,
  approvePublishStatus,
  classifyPostText,
  pollerSkipsPost,
  readDatedPostFields,
} from "../server/dated-post";
import { applyDatedPostBackfill } from "../server/dated-post-backfill";
import { applyMissedSlotReschedule } from "../server/missed-slot";
import { applyDatedPostColumnMigration, applyPhotoDedupColumnMigration } from "../server/post-column-migration";
import {
  DATED_APPROVAL_OVERRIDE_NOTE,
  evaluateApproveForPublish,
  evaluatePublishGate,
  formatChicagoYmd,
  selectPublishablePosts,
  type PublishGatePost,
} from "../server/publish-gate";

const NOW = new Date("2026-11-12T16:00:00.000Z");
const AFTER_THANKSGIVING = new Date("2026-11-28T16:00:00.000Z");
const PAST_SLOT = "2026-11-01T16:00:00.000Z";
const ANCHOR = new Date("2026-12-02T16:00:00.000Z");

function post(overrides: Partial<PublishGatePost> & Pick<PublishGatePost, "id" | "status" | "dealershipId">): PublishGatePost {
  return {
    vehicleInfo: "2026 BMW X5",
    caption: "The X5 is in.",
    mediaUrls: '["https://example.com/x5.jpg"]',
    platforms: '["instagram","facebook"]',
    postType: "inventory",
    scheduledFor: PAST_SLOT,
    ...overrides,
  };
}

test("classifier separates dated occasions from evergreen copy", () => {
  const dated: Array<[string, string]> = [
    ["Happy Thanksgiving from our family", "2026-11-26"],
    ["Black Friday deals are here", "2026-11-27"],
    ["Christmas morning at the dealership", "2026-12-25"],
    ["Join us July 4th for the cookout", "2026-07-04"],
    ["Sale ends Dec 5", "2026-12-05"],
    ["Open house 12/5", "2026-12-05"],
    ["Customer event on 12/5/2026", "2026-12-05"],
    ["Fourth of July sale", "2026-07-04"],
    ["Labor Day weekend hours", "2026-09-07"],
  ];
  for (const [text, occasionDate] of dated) {
    const result = classifyPostText(text, ANCHOR);
    assert.equal(result.dated, true, text);
    assert.equal(result.occasionDate, occasionDate, text);
  }

  const memorial = classifyPostText("Memorial Day service specials", new Date("2026-05-20T16:00:00.000Z"));
  assert.equal(memorial.dated, true);
  assert.equal(memorial.occasionDate, "2026-05-25");

  const weekend = classifyPostText("This weekend only — come see the new X5", ANCHOR);
  assert.equal(weekend.dated, true);
  assert.equal(weekend.occasionDate, "2026-12-06");

  const endsSaturday = classifyPostText("The sale ends Saturday", new Date("2026-11-13T16:00:00.000Z"));
  assert.equal(endsSaturday.dated, true);
  assert.equal(endsSaturday.occasionDate, "2026-11-14");

  const explicitYear = classifyPostText("July 4, 2024 parade photos", ANCHOR);
  assert.equal(explicitYear.occasionDate, "2024-07-04");

  const evergreen = [
    "Fresh car photos of the 2026 X5. Stop by and say hello.",
    "Lunch specials in the cafe today.",
    "We're open Saturday 9-6 for service.",
    "Call us about your next BMW.",
    "4th generation design, built for the highway.",
    "1/2 off service this month.",
    "Our team is here for you.",
  ];
  for (const text of evergreen) {
    const result = classifyPostText(text, ANCHOR);
    assert.equal(result.dated, false, text);
    assert.equal(result.occasionDate, null, text);
  }
});

test("PATCH accepts occasionDate, expiresAt, and isEvergreen, and rejects bad values", () => {
  const body: Record<string, unknown> = {
    caption: "Keep me",
    occasionDate: "2026-12-25",
    expiresAt: "2026-12-25",
    isEvergreen: true,
  };
  const parsed = readDatedPostFields(body);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.patch.occasionDate, "2026-12-25");
  assert.equal(parsed.patch.isEvergreen, true);
  assert.equal(typeof parsed.patch.expiresAt, "string");
  assert.equal(body.occasionDate, undefined);

  const cleared = readDatedPostFields({ occasionDate: null, expiresAt: "", isEvergreen: false });
  assert.equal(cleared.ok, true);
  if (!cleared.ok) return;
  assert.equal(cleared.patch.occasionDate, null);
  assert.equal(cleared.patch.expiresAt, null);
  assert.equal(cleared.patch.isEvergreen, false);

  const invalid = readDatedPostFields({ occasionDate: "Dec 5" });
  assert.equal(invalid.ok, false);
});

test("dated posts expire instead of rolling past their occasion; evergreen posts still move", () => {
  const thanksgiving = post({
    id: 1,
    dealershipId: 2,
    status: "scheduled",
    caption: "Happy Thanksgiving from the service drive",
  });
  const christmas = post({
    id: 2,
    dealershipId: 2,
    status: "approved",
    approvedAt: "2026-11-01T16:00:00.000Z",
    approvedBy: "Lance",
    caption: "Christmas delivery week is here",
  });
  const evergreen = post({
    id: 3,
    dealershipId: 2,
    status: "scheduled",
    caption: "New photos of the X5",
    vehicleInfo: "2026 BMW X5",
  });
  const held = post({
    id: 4,
    dealershipId: 2,
    status: "held",
    heldAt: "2026-11-06T16:00:00.000Z",
    caption: "Thanksgiving leftovers",
  });
  const override = post({
    id: 5,
    dealershipId: 2,
    status: "scheduled",
    caption: "Thanksgiving, but keep it up",
    isEvergreen: true,
  });

  const afterHoliday = applyMissedSlotReschedule([thanksgiving, christmas, evergreen, held, override], AFTER_THANKSGIVING);
  const expired = afterHoliday.expirations.find((row) => row.id === 1);
  assert.ok(expired);
  assert.match(expired.reason, /occasion passed/i);
  assert.equal(expired.occasionDate, "2026-11-26");
  assert.equal(afterHoliday.posts.find((row) => row.id === 1)?.status, "expired");
  assert.equal(afterHoliday.posts.find((row) => row.id === 1)?.scheduledFor, PAST_SLOT);
  assert.equal(afterHoliday.moves.some((row) => row.id === 1), false);

  const movedChristmas = afterHoliday.moves.find((row) => row.id === 2);
  assert.ok(movedChristmas);
  assert.equal(formatChicagoYmd(new Date(movedChristmas.to)) < "2026-12-25", true);
  assert.equal(afterHoliday.posts.find((row) => row.id === 2)?.status, "approved");

  assert.ok(afterHoliday.moves.some((row) => row.id === 3));
  assert.equal(afterHoliday.posts.find((row) => row.id === 3)?.status, "scheduled");
  assert.equal(afterHoliday.posts.find((row) => row.id === 4)?.status, "held");
  assert.equal(afterHoliday.posts.find((row) => row.id === 4)?.scheduledFor, PAST_SLOT);
  assert.ok(afterHoliday.moves.some((row) => row.id === 5));

  const beforeHoliday = applyMissedSlotReschedule([
    post({
      id: 9,
      dealershipId: 4,
      status: "scheduled",
      caption: "See you Thanksgiving",
      scheduledFor: PAST_SLOT,
    }),
  ], new Date("2026-11-25T16:00:00.000Z"));
  assert.equal(beforeHoliday.moves.length, 0);
  assert.equal(beforeHoliday.expirations.length, 1);
  assert.match(beforeHoliday.expirations[0].reason, /would pass its occasion/);

  const second = applyMissedSlotReschedule(afterHoliday.posts, AFTER_THANKSGIVING);
  assert.deepEqual(second.expirations.map((row) => row.id), []);
  assert.equal(second.moves.some((row) => row.id === 1), false);
});

test("a stored expiresAt blocks a roll that would pass it", () => {
  const result = applyMissedSlotReschedule([
    post({
      id: 11,
      dealershipId: 1,
      status: "scheduled",
      caption: "The X5 is in.",
      expiresAt: "2026-11-13T00:00:00.000Z",
    }),
  ], NOW);
  assert.equal(result.moves.length, 0);
  assert.equal(result.posts[0].status, "expired");
  assert.match(result.expirations[0].reason, /would pass its occasion|occasion passed/);
});

test("the poller skips expired posts and past-occasion posts", () => {
  const ready = post({
    id: 20,
    dealershipId: 1,
    status: "approved",
    approvedAt: new Date(AFTER_THANKSGIVING.getTime() - 60_000).toISOString(),
    approvedBy: "Lance",
    scheduledFor: new Date(AFTER_THANKSGIVING.getTime() - 60_000).toISOString(),
    caption: "New X5 photos",
  });
  const expired = post({
    ...ready,
    id: 21,
    status: "expired",
    expiredAt: AFTER_THANKSGIVING.toISOString(),
    expiredReason: "Dated post occasion passed",
  });
  const pastOccasion = post({
    ...ready,
    id: 22,
    caption: "Happy Thanksgiving",
    occasionDate: "2026-11-26",
  });
  const evergreenOverride = post({
    ...pastOccasion,
    id: 23,
    isEvergreen: true,
  });

  const approvedBefore = post({
    ...pastOccasion,
    id: 24,
    approvedAt: "2026-11-20T16:00:00.000Z",
  });

  assert.equal(pollerSkipsPost(expired, AFTER_THANKSGIVING), true);
  assert.equal(approvalOverridesDatedExpiry(pastOccasion, AFTER_THANKSGIVING), true);
  assert.equal(pollerSkipsPost(pastOccasion, AFTER_THANKSGIVING), false);
  assert.equal(pollerSkipsPost(approvedBefore, AFTER_THANKSGIVING), true);
  assert.equal(pollerSkipsPost(evergreenOverride, AFTER_THANKSGIVING), false);
  assert.equal(pollerSkipsPost(ready, AFTER_THANKSGIVING), false);
  assert.deepEqual(selectPublishablePosts([ready, expired, pastOccasion, approvedBefore, evergreenOverride], AFTER_THANKSGIVING).map((row) => row.id), [20, 22, 23]);
  assert.equal(evaluatePublishGate(pastOccasion, AFTER_THANKSGIVING).ok, true);
  assert.equal(evaluatePublishGate(approvedBefore, AFTER_THANKSGIVING).reason, DATED_PUBLISH_BLOCK_REASON);
  assert.equal(evaluatePublishGate(expired, AFTER_THANKSGIVING).ok, false);
});

test("approve of a past-occasion post is allowed because the approval is after the date", () => {
  const past = post({
    id: 30,
    dealershipId: 1,
    status: "scheduled",
    caption: "Black Friday ends tonight",
    occasionDate: "2026-11-27",
    scheduledFor: "2026-11-28T15:00:00.000Z",
  });
  const allowed = evaluateApproveForPublish(past, [], AFTER_THANKSGIVING);
  assert.equal(allowed.ok, true);
  assert.ok(allowed.warnings?.includes(DATED_APPROVAL_OVERRIDE_NOTE));

  const expired = post({
    ...past,
    id: 31,
    status: "expired",
    expiredReason: "Dated post occasion passed (Thanksgiving)",
  });
  const expiredDecision = evaluateApproveForPublish(expired, [], AFTER_THANKSGIVING);
  assert.equal(expiredDecision.ok, true);
  assert.ok(expiredDecision.warnings?.some((warning) => /expired|occasion/i.test(warning)));

  const overridden = post({
    ...expired,
    id: 32,
    isEvergreen: true,
    scheduledFor: "2026-11-29T16:00:00.000Z",
  });
  const evergreenDecision = evaluateApproveForPublish(overridden, [], AFTER_THANKSGIVING);
  assert.equal(evergreenDecision.ok, true);
  assert.equal(evergreenDecision.warnings?.includes(DATED_APPROVAL_OVERRIDE_NOTE), false);

  assert.equal(approvePublishStatus(0, [{ error: PAST_OCCASION_APPROVAL_REASON }]), 400);
  assert.equal(approvePublishStatus(0, [{ error: EXPIRED_OCCASION_APPROVAL_REASON }]), 400);
  assert.equal(approvePublishStatus(1, [{ error: PAST_OCCASION_APPROVAL_REASON }]), 207);
  assert.equal(approvePublishStatus(0, [{ error: "Post not found" }]), 207);
});

test("backfill is idempotent, dry-run by default, and reports rows it would expire", () => {
  const rows = [
    post({ id: 40, dealershipId: 1, status: "queued", caption: "Fresh Q5 photos", scheduledFor: null }),
    post({ id: 41, dealershipId: 1, status: "approved", caption: "Thanksgiving dinner drive", approvedAt: PAST_SLOT, approvedBy: "Lance" }),
    post({ id: 42, dealershipId: 1, status: "held", caption: "Christmas Eve pickup", heldAt: PAST_SLOT, scheduledFor: "2026-12-24T16:00:00.000Z" }),
    post({ id: 43, dealershipId: 1, status: "approved", caption: "Thanksgiving again", isEvergreen: true, approvedAt: PAST_SLOT, approvedBy: "Lance" }),
    post({ id: 44, dealershipId: 1, status: "queued", caption: "Shop small on Thanksgiving", occasionDate: "2026-12-01", scheduledFor: null }),
    post({ id: 45, dealershipId: 1, status: "draft", caption: "Thanksgiving draft" }),
  ];
  const first = applyDatedPostBackfill(rows, { now: AFTER_THANKSGIVING, dryRun: true });
  const second = applyDatedPostBackfill(rows, { now: AFTER_THANKSGIVING, dryRun: true });
  assert.equal(first.dryRun, true);
  assert.deepEqual(first, second);
  assert.equal(first.rows.some((row) => row.id === 45), false);
  assert.equal(first.rows.find((row) => row.id === 40)?.dated, false);
  assert.equal(first.rows.find((row) => row.id === 40)?.wouldExpire, false);
  const thanksgiving = first.rows.find((row) => row.id === 41);
  assert.equal(thanksgiving?.dated, true);
  assert.equal(thanksgiving?.occasionDate, "2026-11-26");
  assert.equal(thanksgiving?.wouldWriteOccasionDate, "2026-11-26");
  assert.equal(thanksgiving?.wouldExpire, true);
  const christmas = first.rows.find((row) => row.id === 42);
  assert.equal(christmas?.dated, true);
  assert.equal(christmas?.wouldExpire, false);
  assert.equal(first.rows.find((row) => row.id === 43)?.wouldExpire, false);
  assert.equal(first.rows.find((row) => row.id === 43)?.wouldWriteOccasionDate, null);
  const manual = first.rows.find((row) => row.id === 44);
  assert.equal(manual?.occasionDate, "2026-12-01");
  assert.equal(manual?.wouldWriteOccasionDate, null);
  assert.equal(manual?.preservedManualDate, true);

  const writes: Array<{ id: number; occasionDate: string }> = [];
  const applied = applyDatedPostBackfill(rows, {
    now: AFTER_THANKSGIVING,
    dryRun: false,
    persist: (id, patch) => writes.push({ id, ...patch }),
  });
  assert.equal(applied.dryRun, false);
  assert.deepEqual(writes.map((row) => row.id).sort((a, b) => a - b), [41, 42]);
  const stored = rows.map((row) => row.id === 41 || row.id === 42 ? { ...row, occasionDate: writes.find((item) => item.id === row.id)?.occasionDate ?? null } : row);
  const again = applyDatedPostBackfill(stored, {
    now: AFTER_THANKSGIVING,
    dryRun: false,
    persist: () => {
      throw new Error("second apply should not write");
    },
  });
  assert.equal(again.rows.find((row) => row.id === 41)?.wouldWriteOccasionDate, null);
  assert.equal(again.wouldExpire.some((row) => row.id === 41), true);
});

test("dated-post migration adds nullable columns without rewriting existing rows", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      status TEXT NOT NULL,
      caption TEXT,
      vehicle_info TEXT
    );
  `);
  sqlite.prepare("INSERT INTO posts (status, caption, vehicle_info) VALUES (?, ?, ?)").run("queued", "Happy Thanksgiving", "X5");
  const added = applyDatedPostColumnMigration(sqlite);
  assert.deepEqual(added, ["occasion_date", "expires_at", "is_evergreen"]);
  const again = applyDatedPostColumnMigration(sqlite);
  assert.deepEqual(again, []);
  const row = sqlite.prepare("SELECT status, caption, vehicle_info, occasion_date, expires_at, is_evergreen FROM posts").get() as {
    status: string;
    caption: string;
    vehicle_info: string;
    occasion_date: string | null;
    expires_at: string | null;
    is_evergreen: number | null;
  };
  assert.equal(row.status, "queued");
  assert.equal(row.caption, "Happy Thanksgiving");
  assert.equal(row.vehicle_info, "X5");
  assert.equal(row.occasion_date, null);
  assert.equal(row.expires_at, null);
  assert.equal(row.is_evergreen, null);
  sqlite.close();
});

test("photo dedup migration adds nullable columns and leaves existing rows alone", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(`CREATE TABLE posts (id INTEGER PRIMARY KEY, status TEXT NOT NULL, media_urls TEXT);`);
  sqlite.prepare("INSERT INTO posts (status, media_urls) VALUES (?, ?)").run("queued", '["https://cdn.example.com/a.jpg"]');
  const added = applyPhotoDedupColumnMigration(sqlite);
  assert.deepEqual(added, ["media_hashes", "policy_flags"]);
  assert.deepEqual(applyPhotoDedupColumnMigration(sqlite), []);
  const row = sqlite.prepare("SELECT status, media_urls, media_hashes, policy_flags FROM posts").get() as {
    status: string;
    media_urls: string;
    media_hashes: string | null;
    policy_flags: string | null;
  };
  assert.equal(row.status, "queued");
  assert.equal(row.media_urls, '["https://cdn.example.com/a.jpg"]');
  assert.equal(row.media_hashes, null);
  assert.equal(row.policy_flags, null);
  sqlite.close();
});

test("post schema exposes occasionDate, expiresAt, and isEvergreen", () => {
  assert.equal(posts.occasionDate.name, "occasion_date");
  assert.equal(posts.expiresAt.name, "expires_at");
  assert.equal(posts.isEvergreen.name, "is_evergreen");
  assert.equal(posts.expiredReason.name, "expired_reason");
  assert.equal(posts.mediaHashes.name, "media_hashes");
  assert.equal(posts.policyFlags.name, "policy_flags");
});
