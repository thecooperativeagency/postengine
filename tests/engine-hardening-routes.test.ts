import { test } from "node:test";
import * as assert from "node:assert/strict";

import { archivePostSourceOrThrow, bulkApprovePosts, filterPostsForApi } from "../server/routes";
import { createQueuedDrivePost, getOpenCadenceDates, getOpenReplacementSlots, selectDiverseFiles } from "../server/drive-scanner";
import { storage, DuplicateFolderSourceError } from "../server/storage";

test("archivePostSourceOrThrow continues when archive returns false", () => {
  assert.doesNotThrow(() => archivePostSourceOrThrow(
    { id: 12, dealershipId: 3, status: "queued", folderSource: "folder/file" },
    "scheduled",
    () => false,
  ));
});

test("bulkApprovePosts still schedules when Drive archive returns false", () => {
  const posts = new Map<number, { id: number; dealershipId: number; status: string; folderSource: string | null; postType: string; vehicleInfo: string | null }>([
    [1, { id: 1, dealershipId: 10, status: "queued", folderSource: "folder/success", postType: "inventory", vehicleInfo: "Car A" }],
    [2, { id: 2, dealershipId: 10, status: "queued", folderSource: "folder/fail", postType: "inventory", vehicleInfo: "Car B" }],
  ]);
  const updates: number[] = [];
  const logged: number[] = [];

  const result = bulkApprovePosts([1, 2, 999], {
    getPost: (id) => posts.get(id),
    updatePost: (id) => {
      const post = posts.get(id);
      if (!post) return undefined;
      post.status = "scheduled";
      updates.push(id);
      return post;
    },
    logScheduled: (post) => {
      logged.push(post.id);
    },
    archive: (_dealershipId, folderSource) => folderSource !== "folder/fail",
  });

  assert.deepEqual(result.successful.map((post) => post.id), [1, 2]);
  assert.deepEqual(result.failed, [
    { id: 999, error: "Post not found" },
  ]);
  assert.deepEqual(updates, [1, 2]);
  assert.deepEqual(logged, [1, 2]);
  assert.equal(posts.get(1)?.status, "scheduled");
  assert.equal(posts.get(2)?.status, "scheduled");
});

test("bulkApprovePosts schedules a post even when another post uses the same model name", () => {
  const posts = new Map<number, { id: number; dealershipId: number; status: string; folderSource: string | null; postType: string; vehicleInfo: string | null }>([
    [1, { id: 1, dealershipId: 10, status: "queued", folderSource: "folder/dup", postType: "inventory", vehicleInfo: "2026 BMW M4 Competition" }],
  ]);
  const logged: number[] = [];

  const result = bulkApprovePosts([1], {
    getPost: (id) => posts.get(id),
    updatePost: (id, data) => {
      const existing = posts.get(id);
      if (!existing) return undefined;
      const updated = { ...existing, ...data };
      posts.set(id, updated);
      return updated;
    },
    logScheduled: (post) => {
      logged.push(post.id);
    },
    archive: () => true,
  });

  assert.deepEqual(result.failed, []);
  assert.equal(result.successful[0]?.status, "scheduled");
  assert.deepEqual(logged, [1]);
});

test("createQueuedDrivePost skips duplicate folder source errors without aborting", (t) => {
  const mock = t.mock.method(storage, "createPost", () => {
    throw new DuplicateFolderSourceError("folder/file");
  });

  assert.equal(
    createQueuedDrivePost(
      {
        dealershipId: 1,
        status: "queued",
        postType: "inventory",
        vehicleInfo: "Test Vehicle",
        caption: "Caption",
        captionFacebook: "Caption",
        captionGmb: "Caption",
        hashtags: null,
        ctaBlock: null,
        mediaUrls: "[]",
        mediaType: "image",
        platforms: "[\"instagram\"]",
        scheduledFor: null,
        publishedAt: null,
        folderSource: "folder/file",
        notes: null,
      },
      {
        dealershipName: "Test Dealer",
        postType: "New Cars",
        folderSource: "folder/file",
      },
    ),
    false,
  );

  assert.equal(mock.mock.callCount(), 1);
});

test("selectDiverseFiles keeps only one file per shoot cluster", () => {
  const selected = selectDiverseFiles(
    [
      {
        id: "1",
        classification: {
          modelKey: "911",
          lookBucket: "exterior",
          shotType: "exterior",
          shootCluster: "911 carrera s porsche showroom",
        },
      },
      {
        id: "2",
        classification: {
          modelKey: "911",
          lookBucket: "exterior",
          shotType: "exterior",
          shootCluster: "911 carrera s porsche showroom",
        },
      },
      {
        id: "3",
        classification: {
          modelKey: "911",
          lookBucket: "lifestyle",
          shotType: "lifestyle",
          shootCluster: "porsche design watches porschelifestyle",
        },
      },
    ],
    3,
  );

  const clusterCounts = selected.reduce<Record<string, number>>((counts, file) => {
    const key = file.classification?.shootCluster || "unknown";
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});

  assert.equal(selected.length, 2);
  assert.equal(clusterCounts["911 carrera s porsche showroom"], 1);
  assert.equal(clusterCounts["porsche design watches porschelifestyle"], 1);
});

test("createQueuedDrivePost allows the same model with different photos and holds a repeated photo", (t) => {
  const recentPublishedAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const photo = "https://cdn.example.com/m4.jpg";
  t.mock.method(storage, "getPosts", () => ([
    {
      id: 216,
      dealershipId: 1,
      status: "published",
      postType: "inventory",
      vehicleInfo: "2026 bmw m4 competition",
      mediaUrls: JSON.stringify([photo]),
      scheduledFor: recentPublishedAt,
      publishedAt: recentPublishedAt,
      createdAt: recentPublishedAt,
    },
  ] as any));
  const created: Array<{ status?: string; vehicleInfo?: string | null; mediaUrls?: string | null }> = [];
  t.mock.method(storage, "createPost", (data: { status?: string; vehicleInfo?: string | null; mediaUrls?: string | null }) => {
    created.push(data);
    return { id: 900, dealershipId: 1, ...data };
  });
  const updates: Array<Record<string, unknown>> = [];
  t.mock.method(storage, "updatePost", (_id: number, data: Record<string, unknown>) => {
    updates.push(data);
    return { id: 900, dealershipId: 1, ...data };
  });
  t.mock.method(storage, "logActivity", () => undefined);

  const base = {
    dealershipId: 1,
    status: "queued" as const,
    postType: "inventory",
    vehicleInfo: "2026 BMW M4 Competition",
    caption: "Caption",
    captionFacebook: "Caption",
    captionGmb: "Caption",
    hashtags: null,
    ctaBlock: null,
    mediaType: "image",
    platforms: "[\"instagram\"]",
    scheduledFor: new Date().toISOString(),
    publishedAt: null,
    folderSource: "folder/file-2",
    notes: null,
  };

  assert.equal(
    createQueuedDrivePost(
      { ...base, mediaUrls: '["https://cdn.example.com/m4-new.jpg"]', folderSource: "folder/new" },
      { dealershipName: "Test Dealer", postType: "New Cars", folderSource: "folder/new" },
    ),
    true,
  );
  assert.equal(updates.length, 0);

  assert.equal(
    createQueuedDrivePost(
      { ...base, mediaUrls: JSON.stringify([photo]), folderSource: "folder/same" },
      { dealershipName: "Test Dealer", postType: "New Cars", folderSource: "folder/same" },
    ),
    true,
  );
  assert.equal(created.length, 2);
  assert.equal(updates[0]?.status, "held");
  assert.match(String(updates[0]?.heldReason), /Same photo as post #216/);
});

test("getOpenReplacementSlots ignores rejected dates that already have an active scheduled post", () => {
  assert.deepEqual(
    getOpenReplacementSlots(
      [
        "2026-05-22T15:00:00.000Z",
        "2026-05-26T15:00:00.000Z",
      ],
      [
        "2026-05-22T15:00:00.000Z",
        "2026-05-26T15:00:00.000Z",
      ],
    ),
    [],
  );
});

test("getOpenReplacementSlots keeps only uncovered rejected slots and de-dupes them", () => {
  assert.deepEqual(
    getOpenReplacementSlots(
      ["2026-05-24T15:00:00.000Z"],
      [
        "2026-05-22T15:00:00.000Z",
        "2026-05-22T15:00:00.000Z",
        "2026-05-24T15:00:00.000Z",
        null,
      ],
    ),
    ["2026-05-22T15:00:00.000Z"],
  );
});

test("getOpenCadenceDates skips dealership dates that are already occupied by another active post", () => {
  assert.deepEqual(
    getOpenCadenceDates(
      ["2026-05-26T15:00:00.000Z"],
      ["2026-05-26T15:00:00.000Z"],
    ),
    [],
  );
});

test("getOpenCadenceDates preserves only unoccupied cadence dates", () => {
  assert.deepEqual(
    getOpenCadenceDates(
      [
        "2026-05-21T15:00:00.000Z",
        "2026-05-26T15:00:00.000Z",
      ],
      ["2026-05-26T15:00:00.000Z"],
    ),
    ["2026-05-21T15:00:00.000Z"],
  );
});

test("filterPostsForApi hides rejected posts by default from the working list", () => {
  const visible = filterPostsForApi(
    [
      { id: 1, status: "queued" },
      { id: 2, status: "published" },
      { id: 3, status: "rejected" },
    ],
    {},
  );

  assert.deepEqual(visible.map((post) => post.id), [1, 2]);
});

test("filterPostsForApi keeps rejected posts when explicitly requested", () => {
  const visible = filterPostsForApi(
    [
      { id: 1, status: "queued" },
      { id: 2, status: "rejected" },
    ],
    { includeRejected: true },
  );

  assert.deepEqual(visible.map((post) => post.id), [1, 2]);
});

test("filterPostsForApi keeps explicit status views intact", () => {
  const visible = filterPostsForApi(
    [
      { id: 2, status: "rejected" },
    ],
    { status: "rejected" },
  );

  assert.deepEqual(visible.map((post) => post.id), [2]);
});
