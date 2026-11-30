import { afterEach, test } from "node:test";
import express from "express";
import type { Server } from "http";
import * as assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

import { clearDashboardAuthState, requireDashboardPassword } from "../server/dashboard-auth";
import { TIKTOK_CREATE_HOLD_REASON } from "../shared/tiktok";
import { buildHoldPatch, type PublishGatePost } from "../server/publish-gate";
import {
  ReviewLinkDisabledError,
  ReviewLinkExpiredError,
  ReviewLinkInvalidError,
  commitApprovalWrites,
  decideWeeklyApprovals,
  mintReviewToken,
  parseBatchApproveBody,
  queueCoverage,
  renderReviewPage,
  verifyReviewToken,
  type ApprovalWrite,
} from "../server/weekly-review";

const NOW = new Date("2026-12-01T18:00:00.000Z");
const FUTURE = "2026-12-03T18:00:00.000Z";
const ORIGINAL_SECRET = process.env.REVIEW_LINK_SECRET;
const ORIGINAL_ACCOUNTS = process.env.ZERNIO_ACCOUNTS_PATH;
const ORIGINAL_TIKTOK = process.env.TIKTOK_PUBLISH_ENABLED;
const ORIGINAL_PIN = process.env.ENGINE_DASHBOARD_PASSWORD;
const ORIGINAL_PINS = process.env.DASHBOARD_PINS_JSON;
const ORIGINAL_CRON = process.env.CRON_SECRET;
const ORIGINAL_IMPORT = process.env.IMPORT_TOKEN;

afterEach(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.REVIEW_LINK_SECRET;
  else process.env.REVIEW_LINK_SECRET = ORIGINAL_SECRET;
  if (ORIGINAL_ACCOUNTS === undefined) delete process.env.ZERNIO_ACCOUNTS_PATH;
  else process.env.ZERNIO_ACCOUNTS_PATH = ORIGINAL_ACCOUNTS;
  if (ORIGINAL_TIKTOK === undefined) delete process.env.TIKTOK_PUBLISH_ENABLED;
  else process.env.TIKTOK_PUBLISH_ENABLED = ORIGINAL_TIKTOK;
  if (ORIGINAL_PIN === undefined) delete process.env.ENGINE_DASHBOARD_PASSWORD;
  else process.env.ENGINE_DASHBOARD_PASSWORD = ORIGINAL_PIN;
  if (ORIGINAL_PINS === undefined) delete process.env.DASHBOARD_PINS_JSON;
  else process.env.DASHBOARD_PINS_JSON = ORIGINAL_PINS;
  if (ORIGINAL_CRON === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL_CRON;
  if (ORIGINAL_IMPORT === undefined) delete process.env.IMPORT_TOKEN;
  else process.env.IMPORT_TOKEN = ORIGINAL_IMPORT;
  clearDashboardAuthState();
});

function listen(app: express.Express): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      resolve({ server, url: `http://127.0.0.1:${address.port}` });
    });
  });
}

function post(overrides: Partial<PublishGatePost> & Pick<PublishGatePost, "id" | "status">): PublishGatePost {
  return {
    dealershipId: 3,
    vehicleInfo: "2026 Audi Q5",
    caption: "The Q5 is in.",
    mediaUrls: '["https://cdn.example.com/q5.jpg"]',
    mediaType: "image",
    platforms: '["instagram","facebook"]',
    postType: "inventory",
    scheduledFor: FUTURE,
    approvedAt: null,
    approvedBy: null,
    heldAt: null,
    heldReason: null,
    statusBeforeHold: null,
    ...overrides,
  };
}

test("mint and verify a review token, and reject tampering and expiry", () => {
  process.env.REVIEW_LINK_SECRET = "test-review-secret";
  const minted = mintReviewToken({ from: "2026-12-01", to: "2026-12-07", store: 3, expiresInDays: 7 }, NOW);
  const payload = verifyReviewToken(minted.token, "test-review-secret", NOW);
  assert.deepEqual(payload, minted.payload);
  assert.equal(payload.store, 3);
  assert.equal(payload.exp, Math.floor(NOW.getTime() / 1000) + 7 * 24 * 60 * 60);

  const [body, sig] = minted.token.split(".");
  assert.throws(() => verifyReviewToken(`${body}.${sig.slice(0, -1)}a`, "test-review-secret", NOW), ReviewLinkInvalidError);
  assert.throws(() => verifyReviewToken(`${body}.short`, "test-review-secret", NOW), ReviewLinkInvalidError);
  assert.throws(() => verifyReviewToken(minted.token, "other-secret", NOW), ReviewLinkInvalidError);

  const later = new Date((payload.exp + 1) * 1000);
  assert.throws(() => verifyReviewToken(minted.token, "test-review-secret", later), ReviewLinkExpiredError);
});

test("review links stay disabled when the secret is unset and refuse more than 14 days", () => {
  delete process.env.REVIEW_LINK_SECRET;
  assert.throws(() => mintReviewToken({ from: "2026-12-01", to: "2026-12-07" }, NOW), ReviewLinkDisabledError);
  process.env.REVIEW_LINK_SECRET = "test-review-secret";
  assert.throws(() => mintReviewToken({ from: "2026-12-01", to: "2026-12-07", expiresInDays: 15 }, NOW), /14/);
  const max = mintReviewToken({ from: "2026-12-01", to: "2026-12-07", expiresInDays: 14 }, NOW);
  assert.equal(verifyReviewToken(max.token, "test-review-secret", NOW).exp - Math.floor(NOW.getTime() / 1000), 14 * 24 * 60 * 60);
});

test("batch approve releases a TikTok hold, skips past-due and a second approve, and does not publish", () => {
  delete process.env.TIKTOK_PUBLISH_ENABLED;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pe-review-"));
  const accounts = path.join(dir, "accounts.json");
  fs.writeFileSync(accounts, JSON.stringify({
    accounts: { audi_baton_rouge: { tiktok: "acct_tiktok_example" } },
  }));
  process.env.ZERNIO_ACCOUNTS_PATH = accounts;

  const held = {
    ...post({ id: 1, status: "queued", platforms: '["tiktok"]', mediaType: "video", mediaUrls: '["https://cdn.example.com/reel.mp4"]' }),
    captionTiktok: "A short Audi reel.",
  };
  const heldRow = { ...held, ...buildHoldPatch(held, NOW, TIKTOK_CREATE_HOLD_REASON) };
  const past = post({ id: 2, status: "scheduled", scheduledFor: "2026-12-01T16:00:00.000Z" });
  const done = post({
    id: 3,
    status: "approved",
    approvedAt: "2026-11-30T12:00:00.000Z",
    approvedBy: "admin",
    scheduledFor: "2026-12-04T18:00:00.000Z",
  });
  const outside = post({ id: 4, status: "scheduled", dealershipId: 2, scheduledFor: FUTURE });

  const rows = [heldRow, past, done, outside];
  const first = decideWeeklyApprovals({
    requestedIds: [1, 2, 3, 4, 99],
    postsById: new Map(rows.map((row) => [row.id, row])),
    allPosts: rows,
    scope: { from: "2026-12-01", to: "2026-12-07", store: 3 },
    now: NOW,
    approvedBy: "weekly-review",
  });
  assert.deepEqual(first.results.map((row) => row.result), ["approved", "past_due", "already_approved", "error", "not_found"]);
  assert.equal(first.writes.length, 1);
  assert.equal(first.writes[0].patch.status, "approved");
  assert.equal(first.writes[0].patch.heldAt, null);
  assert.equal(first.writes[0].patch.heldReason, null);
  assert.equal(first.writes[0].patch.statusBeforeHold, null);
  assert.equal(heldRow.status, "held");
  assert.equal(past.status, "scheduled");
  assert.equal("publishResults" in first.writes[0].patch, false);

  const approvedRow = { ...heldRow, ...first.writes[0].patch };
  const second = decideWeeklyApprovals({
    requestedIds: [1],
    postsById: new Map([[1, approvedRow]]),
    allPosts: [approvedRow],
    now: NOW,
    approvedBy: "weekly-review",
  });
  assert.deepEqual(second.results, [{ id: 1, result: "already_approved" }]);
  assert.equal(second.writes.length, 0);
});

test("approval writes roll back together when a later update throws", () => {
  const db = new Database(":memory:");
  db.exec("create table posts (id integer primary key, status text, held_at text)");
  db.prepare("insert into posts (id, status, held_at) values (1, 'held', 'x'), (2, 'scheduled', null)").run();
  const writes: ApprovalWrite[] = [1, 2].map((id) => ({
    id,
    dealershipId: 3,
    patch: {
      status: "approved" as const,
      approvedAt: NOW.toISOString(),
      approvedBy: "weekly-review",
      heldAt: null,
      heldReason: null,
      statusBeforeHold: null,
    },
  }));
  assert.throws(() => commitApprovalWrites(writes, {
    transaction: (fn) => db.transaction(fn)(),
    update: (write) => {
      if (write.id === 2) throw new Error("boom");
      db.prepare("update posts set status = ?, held_at = null where id = ?").run(write.patch.status, write.id);
      return { id: write.id };
    },
    log: () => {},
  }));
  const rows = db.prepare("select id, status, held_at from posts order by id").all() as Array<{ id: number; status: string; held_at: string | null }>;
  assert.deepEqual(rows, [
    { id: 1, status: "held", held_at: "x" },
    { id: 2, status: "scheduled", held_at: null },
  ]);
  db.close();
});

test("coverage counts future approved days and the first gap", () => {
  const posts = [
    post({ id: 1, status: "approved", approvedAt: NOW.toISOString(), approvedBy: "admin", scheduledFor: "2026-12-01T20:00:00.000Z" }),
    post({ id: 2, status: "approved", approvedAt: NOW.toISOString(), approvedBy: "admin", scheduledFor: "2026-12-03T18:00:00.000Z" }),
    post({ id: 3, status: "scheduled", scheduledFor: "2026-12-02T18:00:00.000Z" }),
    post({ id: 4, status: "approved", approvedAt: NOW.toISOString(), approvedBy: "admin", scheduledFor: "2026-11-20T18:00:00.000Z", dealershipId: 2 }),
  ];
  const report = queueCoverage(posts, [{ id: 3, name: "Audi Baton Rouge" }, { id: 2, name: "Brian Harris BMW" }], NOW);
  const audi = report.stores.find((store) => store.storeId === 3);
  assert.equal(audi?.approvedFutureCount, 2);
  assert.equal(audi?.daysCovered, 2);
  assert.equal(audi?.firstUncoveredDate, "2026-12-02");
  assert.equal(audi?.nextApprovedAt, "2026-12-01T20:00:00.000Z");
  const bmw = report.stores.find((store) => store.storeId === 2);
  assert.equal(bmw?.approvedFutureCount, 0);
  assert.equal(bmw?.nextApprovedAt, null);
});

test("the review page lists the caption, platforms, and collaborators and escapes html", () => {
  process.env.REVIEW_LINK_SECRET = "test-review-secret";
  const minted = mintReviewToken({ from: "2026-12-01", to: "2026-12-07" }, NOW);
  const html = renderReviewPage({
    payload: minted.payload,
    token: minted.token,
    dealerships: [{ id: 3, name: "Audi Baton Rouge" }],
    posts: [{
      ...post({ id: 8, status: "held", caption: "<script>alert(1)</script>" }),
      igCollaborators: '["audi_partner"]',
      igUserTags: '[{"username":"tagged_user"}]',
      platforms: '["instagram","tiktok"]',
    }],
    summary: { approved: 1, skipped: 1, skippedItems: [{ id: 2, result: "past_due", reason: "Past due. Left in place for the next open slot." }] },
  });
  assert.match(html, /noindex, nofollow/);
  assert.match(html, /Approve all/);
  assert.match(html, /Approved 1\. Skipped 1\./);
  assert.match(html, /IG collaborators: audi_partner/);
  assert.match(html, /tiktok/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, new RegExp(`/api/review/${encodeURIComponent(minted.token)}/approve`));
});

test("the public review approve route skips the PIN and bot routes accept the cron secret or import bearer", async () => {
  process.env.ENGINE_DASHBOARD_PASSWORD = "12345";
  process.env.CRON_SECRET = "cron-test-secret";
  process.env.IMPORT_TOKEN = "import-test-token";
  delete process.env.DASHBOARD_PINS_JSON;
  clearDashboardAuthState();
  const app = express();
  app.use(express.json());
  app.use(requireDashboardPassword);
  app.post("/api/posts/batch-approve", (_req, res) => res.json({ ok: true }));
  app.get("/api/queue/coverage", (_req, res) => res.json({ ok: true }));
  app.post("/api/review/:token/approve", (req, res) => res.json({ ok: true, token: req.params.token }));
  const { server, url } = await listen(app);
  try {
    const open = await fetch(`${url}/api/review/abc.def/approve`, { method: "POST" });
    assert.equal(open.status, 200);
    assert.equal((await open.json()).token, "abc.def");

    const denied = await fetch(`${url}/api/posts/batch-approve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 401);

    const cron = await fetch(`${url}/api/queue/coverage`, { headers: { "X-Cron-Secret": "cron-test-secret" } });
    assert.equal(cron.status, 200);

    const bearer = await fetch(`${url}/api/posts/batch-approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer import-test-token" },
      body: "{}",
    });
    assert.equal(bearer.status, 200);

    const pin = await fetch(`${url}/api/posts/batch-approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Dashboard-Password": "12345" },
      body: "{}",
    });
    assert.equal(pin.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("batch body accepts ids or a date window", () => {
  assert.deepEqual(parseBatchApproveBody({ ids: [4, 5], store: 3 }), { ids: [4, 5], scope: null, store: 3 });
  assert.equal(parseBatchApproveBody({ from: "2026-12-01", to: "2026-12-07" }).scope?.to, "2026-12-07");
  assert.throws(() => parseBatchApproveBody({}), /Provide ids or from and to/);
});
