import { test, after } from "node:test";
import * as assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import express from "express";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "postengine-bots-"));
process.env.POSTENGINE_DB_PATH = path.join(tempDir, "app.sqlite");
process.env.ENGINE_DASHBOARD_PASSWORD = "24680";
process.env.IMPORT_TOKEN = "import-secret-value";
process.env.NODE_ENV = "test";
delete process.env.PUBLISH_ENABLED;
delete process.env.DASHBOARD_PINS_JSON;
delete process.env.DRIVE_SCAN_ENABLED;

const { storage } = await import("../server/storage.ts");
const { registerRoutes } = await import("../server/routes.ts");
const { requireDashboardPassword } = await import("../server/dashboard-auth.ts");
const { handleAdminImport } = await import("../server/admin-import.ts");
const {
  DEFAULT_BOT_SCOPES,
  hashBotToken,
  redactForLog,
} = await import("../server/bot-tokens.ts");
const { applyBotTokenMigration } = await import("../server/bot-token-migration.ts");
const { DATED_PUBLISH_BLOCK_REASON, PAST_OCCASION_APPROVAL_REASON, pollerSkipsPost } = await import("../server/dated-post.ts");
const { selectPublishablePosts } = await import("../server/publish-gate.ts");

const PIN = "24680";
const POSTY_SCOPES = ["queue:read", "posts:review", "posts:publish", "cadence:write"];
const DAISY_SCOPES = ["queue:read", "drafts:write"];

type ApiResult = { status: number; json: any; text: string };

function request(port: number, method: string, requestPath: string, options: { headers?: Record<string, string>; body?: unknown } = {}) {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise<ApiResult>((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: requestPath,
      method,
      headers: {
        ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        ...(options.headers ?? {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode || 0, json, text });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const pinHeaders = { "x-dashboard-password": PIN };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

let server: http.Server;
let port = 0;

test("default scopes match posty and daisy", () => {
  assert.deepEqual(DEFAULT_BOT_SCOPES.posty, POSTY_SCOPES);
  assert.deepEqual(DEFAULT_BOT_SCOPES.daisy, DAISY_SCOPES);
});

test("migration adds bot_tokens, audit_log, and approved_via", () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE posts (id INTEGER PRIMARY KEY, status TEXT NOT NULL);`);
  const added = applyBotTokenMigration(db);
  assert.deepEqual(added, ["posts.approved_via"]);
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name),
  );
  assert.equal(tables.has("bot_tokens"), true);
  assert.equal(tables.has("audit_log"), true);
  assert.deepEqual(applyBotTokenMigration(db), []);
  db.close();
});

test("legacy approved rows with a null approver stay publishable after migration", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY,
      dealership_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      vehicle_info TEXT,
      caption TEXT,
      scheduled_for TEXT,
      approved_at TEXT,
      approved_by TEXT,
      held_at TEXT,
      publish_backoff_until TEXT,
      is_evergreen INTEGER
    );
    CREATE TABLE activity_log (
      id INTEGER PRIMARY KEY,
      post_id INTEGER,
      action TEXT NOT NULL,
      details TEXT,
      created_at TEXT NOT NULL
    );
  `);
  const due = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const keptAt = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  db.prepare(`
    INSERT INTO posts (id, dealership_id, status, vehicle_info, caption, scheduled_for, approved_at, approved_by)
    VALUES
      (1, 1, 'approved', 'Legacy null approver', 'Showroom photo.', ?, NULL, NULL),
      (2, 1, 'approved', 'Already recorded', 'Showroom photo.', ?, ?, 'Lance Faucheux'),
      (3, 1, 'scheduled', 'Not approved', 'Showroom photo.', ?, NULL, NULL)
  `).run(due, due, keptAt, due);
  db.prepare(`
    INSERT INTO activity_log (post_id, action, details, created_at)
    VALUES (1, 'approved', 'Publish approved by Lance Faucheux: Legacy null approver', ?)
  `).run(keptAt);

  const added = applyBotTokenMigration(db);
  assert.deepEqual(added, ["posts.approved_via"]);
  const legacy = db.prepare("SELECT * FROM posts WHERE id = 1").get() as {
    approved_at: string;
    approved_by: string;
    approved_via: string;
    status: string;
  };
  assert.equal(legacy.status, "approved");
  assert.equal(legacy.approved_by, "legacy");
  assert.equal(legacy.approved_via, "legacy");
  assert.ok(legacy.approved_at);
  const recorded = db.prepare("SELECT approved_at, approved_by, approved_via FROM posts WHERE id = 2").get() as {
    approved_at: string;
    approved_by: string;
    approved_via: string | null;
  };
  assert.equal(recorded.approved_by, "Lance Faucheux");
  assert.equal(recorded.approved_at, keptAt);
  assert.equal(recorded.approved_via, null);
  const scheduled = db.prepare("SELECT approved_by, approved_via FROM posts WHERE id = 3").get() as {
    approved_by: string | null;
    approved_via: string | null;
  };
  assert.equal(scheduled.approved_by, null);
  assert.equal(scheduled.approved_via, null);

  const asGatePost = (row: Record<string, unknown>) => ({
    id: Number(row.id),
    dealershipId: Number(row.dealership_id),
    status: String(row.status),
    vehicleInfo: row.vehicle_info as string,
    caption: row.caption as string,
    scheduledFor: row.scheduled_for as string,
    approvedAt: row.approved_at as string | null,
    approvedBy: row.approved_by as string | null,
    approvedVia: row.approved_via as string | null,
    heldAt: null,
    isEvergreen: null,
  });
  const now = new Date();
  const legacyRow = db.prepare("SELECT * FROM posts WHERE id = 1").get() as Record<string, unknown>;
  const keptRow = db.prepare("SELECT * FROM posts WHERE id = 2").get() as Record<string, unknown>;
  const duePosts = selectPublishablePosts(
    [asGatePost(legacyRow), asGatePost(keptRow)],
    now,
  ).filter((post) => !pollerSkipsPost(post, now));
  assert.deepEqual(duePosts.map((post) => post.id).sort(), [1, 2]);

  const stamped = legacy.approved_at;
  applyBotTokenMigration(db);
  const again = db.prepare("SELECT approved_at, approved_by, approved_via FROM posts WHERE id = 1").get() as {
    approved_at: string;
    approved_by: string;
    approved_via: string;
  };
  assert.equal(again.approved_at, stamped);
  assert.equal(again.approved_by, "legacy");
  assert.equal(again.approved_via, "legacy");
  db.close();
});

test("log redaction removes token fields and leaves the rest", () => {
  const redacted = redactForLog({
    ok: true,
    token: "pe_secret",
    bot: { name: "posty", tokenHash: "abc", scopes: ["queue:read"] },
  }) as { ok: boolean; token: string; bot: { name: string; tokenHash: string; scopes: string[] } };
  assert.equal(redacted.ok, true);
  assert.equal(redacted.token, "[redacted]");
  assert.equal(redacted.bot.tokenHash, "[redacted]");
  assert.equal(redacted.bot.name, "posty");
  assert.deepEqual(redacted.bot.scopes, ["queue:read"]);
});

test("bot token auth, scopes, approval, revocation, PIN, and IMPORT_TOKEN", async () => {
  const app = express();
  app.use(express.json());
  app.use(requireDashboardPassword);
  server = http.createServer(app);
  await registerRoutes(server, app);
  app.post("/api/admin/import", (req, res) => {
    void handleAdminImport(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server failed to bind");
  port = address.port;

  const dealer = storage.createDealership({
    name: "Bot Motors",
    brand: "BMW",
    domain: "botmotors.test",
    location: "Test",
  });
  const soon = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const makePost = (vehicleInfo: string, extra: Record<string, unknown> = {}) => storage.createPost({
    dealershipId: dealer.id,
    status: "scheduled",
    postType: "inventory",
    vehicleInfo,
    caption: "Parked in the showroom.",
    scheduledFor: soon,
    platforms: '["instagram"]',
    mediaType: "image",
    mediaUrls: "[]",
    ...extra,
  } as any);

  const reviewPost = makePost("ZZ Bot Review Coupe");
  const barePost = makePost("ZZ Bot Bare Sedan");
  const pinPost = makePost("ZZ Bot Pin Wagon");
  const holdPost = makePost("ZZ Bot Hold Hatch");
  const rejectPost = makePost("ZZ Bot Reject Roadster");
  const datedPost = makePost("ZZ Bot Dated Occasion", {
    occasionDate: "2020-01-15",
    status: "approved",
    approvedAt: new Date().toISOString(),
    approvedBy: "admin",
    approvedVia: "admin",
  });
  storage.createCadenceSetting({
    dealershipId: dealer.id,
    postType: "New Cars",
    daysOfWeek: '["monday"]',
    postsPerDay: 1,
    autoTime: true,
    manualTime: null,
    platforms: '["instagram"]',
    isActive: true,
    reelsConfigured: true,
    reelsEnabled: false,
    reelsPerWeek: 0,
  });
  const cadence = storage.getCadenceSettings(dealer.id)[0];
  assert.ok(cadence);

  const open = await request(port, "GET", "/api/posts");
  assert.equal(open.status, 401);
  const pinList = await request(port, "GET", "/api/posts", { headers: pinHeaders });
  assert.equal(pinList.status, 200);
  assert.equal(Array.isArray(pinList.json), true);
  const badBearer = await request(port, "GET", "/api/posts", { headers: bearer("not-a-token") });
  assert.equal(badBearer.status, 401);

  const createdPosty = await request(port, "POST", "/api/admin/bot-tokens", {
    headers: pinHeaders,
    body: { name: "posty", scopes: POSTY_SCOPES },
  });
  assert.equal(createdPosty.status, 201);
  const postyToken = createdPosty.json.token as string;
  assert.match(postyToken, /^pe_/);
  const createdDaisy = await request(port, "POST", "/api/admin/bot-tokens", {
    headers: pinHeaders,
    body: { name: "daisy", scopes: DAISY_SCOPES },
  });
  assert.equal(createdDaisy.status, 201);
  const daisyToken = createdDaisy.json.token as string;

  const listed = await request(port, "GET", "/api/admin/bot-tokens", { headers: pinHeaders });
  assert.equal(listed.status, 200);
  assert.equal(listed.text.includes(postyToken), false);
  assert.equal(listed.text.includes(daisyToken), false);
  assert.equal(listed.text.toLowerCase().includes("tokenhash"), false);
  assert.deepEqual(
    listed.json.bots.find((bot: { name: string }) => bot.name === "posty").scopes,
    POSTY_SCOPES,
  );

  const postyRead = await request(port, "GET", "/api/posts", { headers: bearer(postyToken) });
  assert.equal(postyRead.status, 200);
  const afterUse = await request(port, "GET", "/api/admin/bot-tokens", { headers: pinHeaders });
  assert.ok(afterUse.json.bots.find((bot: { name: string; lastUsedAt: string | null }) => bot.name === "posty").lastUsedAt);

  const daisyCreate = await request(port, "POST", "/api/posts", {
    headers: bearer(daisyToken),
    body: {
      dealershipId: dealer.id,
      status: "draft",
      postType: "inventory",
      vehicleInfo: "ZZ Daisy Draft",
      caption: "Draft caption.",
    },
  });
  assert.equal(daisyCreate.status, 201);
  const daisyPostId = daisyCreate.json.id as number;
  const postyCreate = await request(port, "POST", "/api/posts", {
    headers: bearer(postyToken),
    body: { dealershipId: dealer.id, postType: "inventory", vehicleInfo: "ZZ Posty Should Fail", caption: "No." },
  });
  assert.equal(postyCreate.status, 403);

  const daisyEdit = await request(port, "PATCH", `/api/posts/${daisyPostId}`, {
    headers: bearer(daisyToken),
    body: { caption: "Updated draft caption." },
  });
  assert.equal(daisyEdit.status, 200);
  const daisySchedule = await request(port, "PATCH", `/api/posts/${daisyPostId}`, {
    headers: bearer(daisyToken),
    body: { scheduledFor: soon },
  });
  assert.equal(daisySchedule.status, 403);
  assert.equal(daisySchedule.json.scope, "posts:review");

  const shifted = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const postySchedule = await request(port, "PATCH", `/api/posts/${reviewPost.id}`, {
    headers: bearer(postyToken),
    body: { scheduledFor: shifted },
  });
  assert.equal(postySchedule.status, 200);
  assert.equal(storage.listAudit(reviewPost.id).some((row) => row.action === "schedule" && row.actor === "posty"), true);

  const postyCaption = await request(port, "PATCH", `/api/posts/${reviewPost.id}`, {
    headers: bearer(postyToken),
    body: { caption: "Posty cannot edit copy." },
  });
  assert.equal(postyCaption.status, 403);
  assert.equal(postyCaption.json.scope, "drafts:write");

  const tooEarly = await request(port, "POST", "/api/posts/approve-publish", {
    headers: bearer(postyToken),
    body: { ids: [reviewPost.id] },
  });
  assert.equal(tooEarly.status, 403);

  const reviewed = await request(port, "POST", `/api/posts/${reviewPost.id}/approve`, { headers: bearer(postyToken) });
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.json.status, "scheduled");
  assert.equal(reviewed.json.approvedBy, "posty");
  assert.equal(reviewed.json.approvedVia, "posty");
  assert.equal(storage.listAudit(reviewPost.id).some((row) => row.action === "approve" && row.actor === "posty"), true);

  const daisyAfterApproval = await request(port, "PATCH", `/api/posts/${reviewPost.id}`, {
    headers: bearer(daisyToken),
    body: { caption: "Should be locked." },
  });
  assert.equal(daisyAfterApproval.status, 403);

  const publishApproved = await request(port, "POST", "/api/posts/approve-publish", {
    headers: bearer(postyToken),
    body: { ids: [reviewPost.id] },
  });
  assert.equal(publishApproved.status, 200);
  assert.equal(publishApproved.json.successful[0].status, "approved");
  assert.equal(publishApproved.json.successful[0].approvedBy, "posty");
  assert.equal(publishApproved.json.successful[0].approvedVia, "posty");

  const postyPublish = await request(port, "POST", `/api/posts/${barePost.id}/publish`, { headers: bearer(postyToken) });
  assert.equal(postyPublish.status, 403);
  const pinPublish = await request(port, "POST", `/api/posts/${barePost.id}/publish`, { headers: pinHeaders });
  assert.equal(pinPublish.status, 403);

  const pinApprove = await request(port, "POST", "/api/posts/approve-publish", {
    headers: pinHeaders,
    body: { ids: [pinPost.id] },
  });
  assert.equal(pinApprove.status, 200);
  assert.equal(pinApprove.json.successful[0].approvedBy, "admin");
  assert.equal(pinApprove.json.successful[0].approvedVia, "admin");
  assert.equal(storage.listAudit(pinPost.id).some((row) => row.action === "approve" && row.actor === "admin"), true);

  storage.updatePost(datedPost.id, {
    status: "approved",
    expiredAt: null,
    expiredReason: null,
    occasionDate: "2020-01-15",
    isEvergreen: false,
    approvedAt: new Date().toISOString(),
    approvedBy: "admin",
    approvedVia: "admin",
    scheduledFor: soon,
  });
  const datedPublish = await request(port, "POST", `/api/posts/${datedPost.id}/publish`, { headers: pinHeaders });
  assert.equal(datedPublish.status, 409);
  assert.equal(datedPublish.json.error, DATED_PUBLISH_BLOCK_REASON);
  const datedApprove = await request(port, "POST", "/api/posts/approve-publish", {
    headers: pinHeaders,
    body: { ids: [datedPost.id] },
  });
  assert.equal(datedApprove.status, 400);
  assert.equal(datedApprove.json.failed[0].error, PAST_OCCASION_APPROVAL_REASON);

  const held = await request(port, "POST", `/api/posts/${holdPost.id}/hold`, {
    headers: bearer(postyToken),
    body: { reason: "bot hold" },
  });
  assert.equal(held.status, 200);
  assert.equal(held.json.status, "held");
  const released = await request(port, "POST", `/api/posts/${holdPost.id}/release-hold`, { headers: bearer(postyToken) });
  assert.equal(released.status, 200);
  const daisyHold = await request(port, "POST", `/api/posts/${holdPost.id}/hold`, { headers: bearer(daisyToken) });
  assert.equal(daisyHold.status, 403);

  const rejected = await request(port, "POST", `/api/posts/${rejectPost.id}/reject`, { headers: bearer(postyToken) });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.json.status, "rejected");
  assert.equal(storage.listAudit(rejectPost.id).some((row) => row.action === "reject" && row.actor === "posty"), true);
  const daisyReject = await request(port, "POST", `/api/posts/${daisyPostId}/reject`, { headers: bearer(daisyToken) });
  assert.equal(daisyReject.status, 403);

  const cadenceWrite = await request(port, "PATCH", `/api/cadence/${cadence.id}`, {
    headers: bearer(postyToken),
    body: { postsPerDay: 2 },
  });
  assert.equal(cadenceWrite.status, 200);
  assert.equal(cadenceWrite.json.postsPerDay, 2);
  const daisyCadence = await request(port, "PATCH", `/api/cadence/${cadence.id}`, {
    headers: bearer(daisyToken),
    body: { postsPerDay: 1 },
  });
  assert.equal(daisyCadence.status, 403);
  const daisyReadCadence = await request(port, "GET", "/api/cadence", { headers: bearer(daisyToken) });
  assert.equal(daisyReadCadence.status, 200);

  const daisyImport = await request(port, "GET", "/api/admin/import/status", { headers: bearer(daisyToken) });
  assert.equal(daisyImport.status, 401);
  const pinImport = await request(port, "GET", "/api/admin/import/status", { headers: pinHeaders });
  assert.equal(pinImport.status, 401);
  const importOk = await request(port, "GET", "/api/admin/import/status", { headers: bearer("import-secret-value") });
  assert.equal(importOk.status, 200);
  assert.ok(importOk.json.postsByStatus);

  const daisyRow = listed.json.bots.find((bot: { name: string }) => bot.name === "daisy");
  const revoked = await request(port, "POST", `/api/admin/bot-tokens/${daisyRow.id}/revoke`, { headers: pinHeaders });
  assert.equal(revoked.status, 200);
  assert.ok(revoked.json.bot.revokedAt);
  const daisyAfterRevoke = await request(port, "GET", "/api/posts", { headers: bearer(daisyToken) });
  assert.equal(daisyAfterRevoke.status, 401);

  const postyRow = listed.json.bots.find((bot: { name: string }) => bot.name === "posty");
  const reissued = await request(port, "POST", `/api/admin/bot-tokens/${postyRow.id}/reissue`, { headers: pinHeaders });
  assert.equal(reissued.status, 200);
  const newPosty = reissued.json.token as string;
  assert.notEqual(newPosty, postyToken);
  const oldPosty = await request(port, "GET", "/api/posts", { headers: bearer(postyToken) });
  assert.equal(oldPosty.status, 401);
  const newPostyRead = await request(port, "GET", `/api/posts/${reviewPost.id}`, { headers: bearer(newPosty) });
  assert.equal(newPostyRead.status, 200);
  const listedAgain = await request(port, "GET", "/api/admin/bot-tokens", { headers: pinHeaders });
  assert.equal(listedAgain.text.includes(newPosty), false);
  assert.equal(listedAgain.text.includes(postyToken), false);

  const botAdmin = await request(port, "GET", "/api/admin/bot-tokens", { headers: bearer(newPosty) });
  assert.equal(botAdmin.status, 403);
  const pause = await request(port, "POST", "/api/engine/pause", { headers: bearer(newPosty) });
  assert.equal(pause.status, 403);

  const dueAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  for (const [label, bodyFor] of [
    ["ids", (id: number) => ({ ids: [id] })],
    ["id", (id: number) => ({ id })],
  ] as const) {
    const created = makePost(`ZZ Posty Dashboard ${label}`, {
      status: "held",
      heldAt: new Date().toISOString(),
      heldReason: "waiting on Posty",
      statusBeforeHold: "scheduled",
    });
    const scheduled = await request(port, "PATCH", `/api/posts/${created.id}`, {
      headers: pinHeaders,
      body: { scheduledFor: dueAt },
    });
    assert.equal(scheduled.status, 200, scheduled.text);
    const released = await request(port, "POST", `/api/posts/${created.id}/release-hold`, { headers: pinHeaders });
    assert.equal(released.status, 200, released.text);
    assert.notEqual(released.json.status, "held");
    const approved = await request(port, "POST", "/api/posts/approve-publish", {
      headers: pinHeaders,
      body: bodyFor(created.id),
    });
    assert.equal(approved.status, 200, approved.text);
    assert.equal(approved.json.successful[0].status, "approved");
    assert.equal(approved.json.successful[0].approvedBy, "admin");
    assert.equal(approved.json.successful[0].approvedVia, "admin");
    assert.ok(approved.json.successful[0].approvedAt);
    const fresh = storage.getPost(created.id);
    assert.ok(fresh);
    const pollerDue = selectPublishablePosts([fresh!], new Date()).filter((post) => !pollerSkipsPost(post));
    assert.equal(pollerDue.length, 1, `${label} sequence was not publishable by the poller`);
  }

  const stored = storage.getBotTokenByName("posty");
  assert.ok(stored);
  assert.equal(stored?.tokenHash, hashBotToken(newPosty));
  assert.equal(JSON.stringify(stored).includes(newPosty), false);
});

test("issue-bot-token writes the secret to a 0600 file and not to stdout", async () => {
  const cliDb = path.join(tempDir, "cli.sqlite");
  const outPath = path.join(tempDir, "posty.token");
  const scopes = POSTY_SCOPES.join(",");
  const run = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(root, "script/issue-bot-token.ts"), ...args], {
      cwd: root,
      env: { ...process.env, POSTENGINE_DB_PATH: cliDb },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });

  const missing = await run([]);
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout.includes("pe_"), false);

  const first = await run(["--name", "posty", "--scopes", scopes, "--out", outPath]);
  assert.equal(first.code, 0, first.stderr);
  const firstToken = fs.readFileSync(outPath, "utf8").trim();
  assert.equal(first.stdout.includes(firstToken), false);
  assert.equal(first.stderr.includes(firstToken), false);
  assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);

  const second = await run(["posty", scopes, outPath]);
  assert.equal(second.code, 0, second.stderr);
  const secondToken = fs.readFileSync(outPath, "utf8").trim();
  assert.notEqual(secondToken, firstToken);
  assert.equal(second.stdout.includes(secondToken), false);
  assert.equal(second.stdout.includes(firstToken), false);
  assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);

  const db = new Database(cliDb);
  const row = db.prepare("SELECT token_hash, scopes, revoked_at FROM bot_tokens WHERE name = ?").get("posty") as {
    token_hash: string;
    scopes: string;
    revoked_at: string | null;
  };
  assert.equal(row.token_hash, hashBotToken(secondToken));
  assert.equal(row.revoked_at, null);
  assert.deepEqual(JSON.parse(row.scopes), POSTY_SCOPES);
  const dumped = JSON.stringify(db.prepare("SELECT * FROM bot_tokens").all());
  assert.equal(dumped.includes(firstToken), false);
  assert.equal(dumped.includes(secondToken), false);
  db.close();
});

after(() => {
  server?.close();
});
