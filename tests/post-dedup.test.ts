import { test } from "node:test";
import * as assert from "node:assert/strict";

import {
  findRecentPhotoDuplicate,
  normalizeMediaUrl,
  photoDuplicateDisposition,
  samePhotoReason,
} from "../server/post-dedup";

const NOW = "2026-10-08T15:00:00.000Z";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

test("the same model with different photos is not a duplicate", () => {
  const duplicate = findRecentPhotoDuplicate(
    {
      id: 632,
      dealershipId: 1,
      vehicleInfo: "2026 BMW X3",
      status: "scheduled",
      mediaUrls: '["https://cdn.example.com/x3-new.jpg"]',
      mediaHashes: JSON.stringify([HASH_A]),
      scheduledFor: NOW,
    },
    [
      {
        id: 597,
        dealershipId: 1,
        vehicleInfo: "2026 BMW X3",
        status: "published",
        mediaUrls: '["https://cdn.example.com/x3-old.jpg"]',
        mediaHashes: JSON.stringify([HASH_B]),
        publishedAt: "2026-10-01T15:00:00.000Z",
        scheduledFor: "2026-10-01T15:00:00.000Z",
      },
    ],
    NOW,
  );
  assert.equal(duplicate, null);
});

test("the same photo hash is blocked inside the window and names the post", () => {
  const duplicate = findRecentPhotoDuplicate(
    {
      id: 634,
      dealershipId: 1,
      vehicleInfo: "2026 BMW X3",
      status: "queued",
      mediaUrls: '["https://cdn.example.com/renamed.jpg"]',
      mediaHashes: JSON.stringify([HASH_A]),
      scheduledFor: NOW,
    },
    [
      {
        id: 597,
        dealershipId: 1,
        vehicleInfo: "2026 BMW X1",
        status: "published",
        mediaUrls: '["https://cdn.example.com/original.jpg"]',
        mediaHashes: JSON.stringify([HASH_A]),
        publishedAt: "2026-10-02T15:00:00.000Z",
      },
    ],
    NOW,
  );
  assert.equal(duplicate?.id, 597);
  assert.equal(samePhotoReason(duplicate!), "Same photo as post #597");
});

test("the same photo URL is blocked when no hash is stored", () => {
  const duplicate = findRecentPhotoDuplicate(
    {
      id: 633,
      dealershipId: 2,
      vehicleInfo: "X1",
      status: "scheduled",
      mediaUrls: '["https://Example.com/cars/x1.jpg?utm_source=drive"]',
      scheduledFor: NOW,
    },
    [
      {
        id: 589,
        dealershipId: 2,
        vehicleInfo: "X1",
        status: "published",
        mediaUrls: '["https://example.com/cars/x1.jpg"]',
        publishedAt: "2026-10-04T15:00:00.000Z",
      },
    ],
    NOW,
  );
  assert.equal(duplicate?.id, 589);
  assert.equal(
    normalizeMediaUrl("https://Example.com/cars/x1.jpg?utm_source=drive"),
    normalizeMediaUrl("https://example.com/cars/x1.jpg"),
  );
});

test("a carousel that shares one image is blocked", () => {
  const duplicate = findRecentPhotoDuplicate(
    {
      id: 700,
      dealershipId: 3,
      status: "queued",
      mediaType: "carousel",
      mediaUrls: JSON.stringify([
        "https://cdn.example.com/slide-a.jpg",
        "https://cdn.example.com/shared.jpg",
        "https://cdn.example.com/slide-c.jpg",
      ]),
      scheduledFor: NOW,
    },
    [
      {
        id: 701,
        dealershipId: 3,
        status: "scheduled",
        mediaUrls: '["https://cdn.example.com/shared.jpg"]',
        scheduledFor: "2026-10-06T15:00:00.000Z",
      },
    ],
    NOW,
  );
  assert.equal(duplicate?.id, 701);
});

test("the same photo outside the 21-day window is allowed", () => {
  const duplicate = findRecentPhotoDuplicate(
    {
      id: 800,
      dealershipId: 1,
      status: "queued",
      mediaUrls: '["https://cdn.example.com/old.jpg"]',
      mediaHashes: JSON.stringify([HASH_A]),
      scheduledFor: "2026-11-20T15:00:00.000Z",
    },
    [
      {
        id: 100,
        dealershipId: 1,
        status: "published",
        mediaUrls: '["https://cdn.example.com/old.jpg"]',
        mediaHashes: JSON.stringify([HASH_A]),
        publishedAt: "2026-10-01T15:00:00.000Z",
      },
    ],
    "2026-11-20T15:00:00.000Z",
  );
  assert.equal(duplicate, null);
});

test("another store and a video do not count as the same photo", () => {
  const otherStore = findRecentPhotoDuplicate(
    {
      id: 1,
      dealershipId: 1,
      status: "queued",
      mediaUrls: '["https://cdn.example.com/car.jpg"]',
      scheduledFor: NOW,
    },
    [
      {
        id: 2,
        dealershipId: 9,
        status: "published",
        mediaUrls: '["https://cdn.example.com/car.jpg"]',
        publishedAt: NOW,
      },
    ],
    NOW,
  );
  const video = findRecentPhotoDuplicate(
    {
      id: 3,
      dealershipId: 1,
      status: "queued",
      mediaType: "video",
      mediaUrls: '["https://cdn.example.com/reel.mp4"]',
      scheduledFor: NOW,
    },
    [
      {
        id: 4,
        dealershipId: 1,
        status: "published",
        mediaType: "video",
        mediaUrls: '["https://cdn.example.com/reel.mp4"]',
        publishedAt: NOW,
      },
    ],
    NOW,
  );
  assert.equal(otherStore, null);
  assert.equal(video, null);
});

test("an approved post with a duplicate photo is flagged and an unapproved one is held", () => {
  const sibling = {
    id: 597,
    dealershipId: 1,
    status: "published",
    mediaUrls: '["https://cdn.example.com/car.jpg"]',
    publishedAt: "2026-10-02T15:00:00.000Z",
  };
  const approved = photoDuplicateDisposition(
    {
      id: 632,
      dealershipId: 1,
      status: "approved",
      approvedAt: NOW,
      approvedBy: "Lance",
      mediaUrls: '["https://cdn.example.com/car.jpg"]',
      scheduledFor: NOW,
    },
    [sibling],
    "publish",
    NOW,
  );
  const unapproved = photoDuplicateDisposition(
    {
      id: 633,
      dealershipId: 1,
      status: "queued",
      mediaUrls: '["https://cdn.example.com/car.jpg"]',
      scheduledFor: NOW,
    },
    [sibling],
    "automated",
    NOW,
  );
  const approval = photoDuplicateDisposition(
    {
      id: 634,
      dealershipId: 1,
      status: "scheduled",
      mediaUrls: '["https://cdn.example.com/car.jpg"]',
      scheduledFor: NOW,
    },
    [sibling],
    "approval",
    NOW,
  );
  assert.equal(approved.action, "flag");
  assert.equal(approved.reason, "Same photo as post #597");
  assert.equal(unapproved.action, "hold");
  assert.equal(unapproved.duplicateId, 597);
  assert.equal(approval.action, "flag");
});
