import { test } from "node:test";
import * as assert from "node:assert/strict";

import { dashboardStatsFromPosts, selectReviewQueuePosts } from "../server/routes";
import { evaluatePublishGate, isActiveQueuePost } from "../server/publish-gate";

const FUTURE = "2026-12-20T16:00:00.000Z";
const SOONER = "2026-12-18T16:00:00.000Z";

function row(overrides: {
  id: number;
  status: string;
  dealershipId: number;
  scheduledFor?: string | null;
  heldReason?: string | null;
}) {
  return {
    scheduledFor: FUTURE,
    heldReason: null,
    ...overrides,
  };
}

test("review queue includes held posts from every store and keeps rejected out", () => {
  const posts = [
    row({ id: 1, status: "queued", dealershipId: 1, scheduledFor: SOONER }),
    row({ id: 2, status: "scheduled", dealershipId: 2 }),
    row({ id: 3, status: "approved", dealershipId: 3 }),
    row({
      id: 4,
      status: "held",
      dealershipId: 1,
      scheduledFor: FUTURE,
      heldReason: "Pending Lance's own approval",
    }),
    row({
      id: 5,
      status: "held",
      dealershipId: 4,
      scheduledFor: SOONER,
      heldReason: "TikTok post held until approved",
    }),
    row({ id: 6, status: "rejected", dealershipId: 1 }),
    row({ id: 7, status: "draft", dealershipId: 2 }),
    row({ id: 8, status: "published", dealershipId: 3 }),
    row({ id: 9, status: "expired", dealershipId: 4 }),
  ];

  const queue = selectReviewQueuePosts(posts);
  assert.deepEqual(queue.map((post) => post.id), [5, 4, 1, 2, 3]);
  assert.equal(queue.filter((post) => post.status === "rejected").length, 0);
  assert.equal(queue.filter((post) => post.status === "held").length, 2);
  assert.ok(queue.some((post) => post.heldReason === "Pending Lance's own approval"));
  assert.ok(queue.some((post) => post.dealershipId === 4 && post.status === "held"));

  const oneStore = selectReviewQueuePosts(posts, 1);
  assert.deepEqual(oneStore.map((post) => post.id), [4, 1]);
});

test("held posts stay out of the publish gate and out of the active publish queue set", () => {
  const held = {
    id: 4,
    dealershipId: 1,
    status: "held",
    heldAt: "2026-12-01T16:00:00.000Z",
    heldReason: "Pending Lance's own approval",
    scheduledFor: SOONER,
    vehicleInfo: "2026 BMW X5",
    caption: "Held copy",
    mediaUrls: '["https://example.com/x5.jpg"]',
    platforms: '["instagram"]',
    postType: "inventory",
  };
  assert.equal(isActiveQueuePost(held), false);
  const decision = evaluatePublishGate(held, new Date("2026-12-18T17:00:00.000Z"));
  assert.equal(decision.ok, false);
  assert.match(decision.reason, /hold/i);
  assert.equal(held.status, "held");
});

test("dashboard stats count held posts separately from drafts and published", () => {
  const stats = dashboardStatsFromPosts([
    { status: "draft" },
    { status: "queued" },
    { status: "scheduled" },
    { status: "published" },
    { status: "held" },
    { status: "held" },
    { status: "rejected" },
  ]);
  assert.equal(stats.held, 2);
  assert.equal(stats.draft, 1);
  assert.equal(stats.queued, 1);
  assert.equal(stats.scheduled, 1);
  assert.equal(stats.published, 1);
  assert.equal(stats.total, 7);
});
