import type { Express } from "express";
import { spawn } from "child_process";
import fs from "fs";
import type { Server } from "http";
import path from "path";
import { storage, withWriteTransaction } from "./storage";
import {
  insertPostSchema,
  insertDealershipSchema,
  insertCadenceSchema,
  REEL_INVENTORY_FLOOR_WEEKS,
} from "@shared/schema";
import { z } from "zod";
import { scanDriveFolders, archiveFile, loadFolders, listFolder, isVideoMedia, driveConfigured } from "./drive-scanner";
import { driveScanEnabled, publishEnabled } from "./publish-switch";
import {
  buildApprovePublishPatch,
  buildDuePreview,
  buildHoldPatch,
  buildReleaseHoldPatch,
  buildRestoreExpiredPatch,
  evaluateApproveForPublish,
  evaluatePublishGate,
  evaluatePublishIdempotency,
  formatChicagoYmd,
  isActiveQueuePost,
  listPublishBlockReasons,
  shouldHoldPost,
  type HoldScope,
  type PublishGatePost,
} from "./publish-gate";
import { runMissedSlotReschedule } from "./missed-slot-reschedule";
import {
  approvePublishStatus,
  classifyPostText,
  datedOccasionPassed,
  postDatingAnchor,
  postDatingText,
  readDatedPostFields,
} from "./dated-post";
import {
  NOV6_2026_APPROVE_NONCE,
  NOV6_2026_READY_POST_IDS,
  validateNov6PublishApproval,
} from "./nov6-2026-publish-allowlist";
import { handleImportStatus } from "./admin-import";
import { generateCaption, generateCaptionsForPlatforms, normalizeCaptionPlatforms } from "./caption-writer";
import { publishPost, validateTikTokWithZernio, getTikTokCreatorInfo } from "./zernio-publisher";
import { accountIdFor, zernioMappingStatus } from "./zernio-accounts";
import { readHoldRequest, holdPatchIfRequested } from "./post-hold";
import { normalizeTikTokForStorage, tiktokWriteErrors } from "./tiktok-posts";
import { isTikTokCreateHold } from "@shared/tiktok";
import { sendApprovalRequest, sendWeeklySummary } from "./telegram-notify";
import { composePostContent } from "./post-composer";
import {
  checkDashboardPin,
  dashboardCanSeeDealership,
  isDashboardProtectionEnabled,
} from "./dashboard-auth";
import { findRecentVehicleDuplicate, recentVehicleBlockReason } from "./post-dedup";
import { hostUploadedMedia, inferPostMediaType } from "./media-upload";
import { SPECIALS_SOURCES, syncTalkingPointsFromSpecials } from "./specials-talking-sync";
import { IgFieldError, normalizeIgFieldsForStorage, presentIgFields } from "@shared/ig-mentions";
import {
  ReviewLinkDisabledError,
  ReviewLinkExpiredError,
  ReviewLinkInvalidError,
  REVIEW_NOINDEX_HEADERS,
  WEEKLY_REVIEW_ACTOR,
  commitApprovalWrites,
  decideWeeklyApprovals,
  mintReviewToken,
  parseBatchApproveBody,
  postInReviewWindow,
  queueCoverage,
  renderReviewMessage,
  renderReviewPage,
  reviewLinkSecret,
  reviewLinkUrl,
  summarizeBatchResults,
  verifyReviewToken,
  type ReviewScope,
} from "./weekly-review";

const ARCHIVE_REQUIRED_STATUSES = new Set(["scheduled", "approved", "published"]);
const PUBLISH_GATE_PATCH_FIELDS = new Set([
  "approvedAt",
  "approvedBy",
  "heldAt",
  "heldReason",
  "statusBeforeHold",
  "expiredAt",
  "expiredReason",
  "scheduleExpiryExempt",
  "rescheduledFrom",
  "rescheduledAt",
]);

function requireAdmin(req: { dashboardUser?: { dealershipIds: number[] | null } }, res: { status: (code: number) => { json: (body: unknown) => unknown } }) {
  if (req.dashboardUser && req.dashboardUser.dealershipIds !== null) {
    res.status(403).json({ error: "Forbidden" });
    return false;
  }
  return true;
}

function actorName(req: { dashboardUser?: { name?: string } }, fallback?: string) {
  return (typeof fallback === "string" && fallback.trim()) || req.dashboardUser?.name || "unknown";
}
const DEFAULT_HIDDEN_POST_STATUSES = new Set(["rejected", "expired"]);
const DRIVE_SCAN_STALE_MS = 30 * 60 * 1000;
function sweepStaleDriveScanJobs(now = Date.now()) {
  const staleBefore = new Date(now - DRIVE_SCAN_STALE_MS).toISOString();
  const runningJobs = storage.getRunningEngineJobsByType("drive-scan");
  const activeJobs = [] as typeof runningJobs;

  for (const job of runningJobs) {
    const startedAt = job.startedAt ? Date.parse(job.startedAt) : NaN;
    if (!Number.isFinite(startedAt) || startedAt >= now - DRIVE_SCAN_STALE_MS) {
      activeJobs.push(job);
      continue;
    }

    storage.updateEngineJob(job.id, {
      status: "failed",
      completedAt: new Date(now).toISOString(),
      summary: "Drive scan marked failed after exceeding the stale-job window",
      errorMessage: `Drive scan was still marked running after ${Math.floor(DRIVE_SCAN_STALE_MS / 60000)} minutes`,
    });
  }

  return activeJobs;
}

function resolveDriveScanRunner() {
  const tsxPath = path.join(process.cwd(), "node_modules", ".bin", "tsx");
  const scriptPath = path.join(process.cwd(), "server", "run-drive-scan-job.ts");

  if (!fs.existsSync(tsxPath)) {
    throw new Error(`Drive scan runner missing tsx binary at ${tsxPath}`);
  }

  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Drive scan runner script not found at ${scriptPath}`);
  }

  return { tsxPath, scriptPath };
}

function runDriveScanJob(scanJobId: number, weeks: number) {
  const { tsxPath, scriptPath } = resolveDriveScanRunner();
  const stdoutFd = fs.openSync("/tmp/postengine.log", "a");
  const stderrFd = fs.openSync("/tmp/postengine-error.log", "a");

  try {
    const child = spawn(tsxPath, [scriptPath, String(scanJobId), String(weeks)], {
      cwd: process.cwd(),
      detached: true,
      env: process.env,
      stdio: ["ignore", stdoutFd, stderrFd],
    });

    child.on("error", (error) => {
      storage.updateEngineJob(scanJobId, {
        status: "failed",
        completedAt: new Date().toISOString(),
        summary: "Drive scan failed to start",
        errorMessage: error.message,
      });
    });

    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(stdoutFd);
    fs.closeSync(stderrFd);
  }
}

function getDriveScanStatus() {
  const activeScans = sweepStaleDriveScanJobs();
  const currentScan = activeScans[0] ?? null;

  return {
    running: Boolean(currentScan),
    jobId: currentScan?.id ?? null,
    startedAt: currentScan?.startedAt ?? null,
  };
}


type PostArchiveCandidate = {
  id: number;
  dealershipId: number;
  status: string;
  folderSource: string | null;
};

export function archivePostSourceOrThrow(
  existing: PostArchiveCandidate,
  nextStatus: string | undefined,
  archive: (dealershipId: number, folderSource: string) => boolean,
): void {
  if (!nextStatus || !ARCHIVE_REQUIRED_STATUSES.has(nextStatus)) return;
  if (existing.status === nextStatus) return;

  const folderSource = existing.folderSource?.trim();
  if (!folderSource) return;

  try {
    const archived = archive(existing.dealershipId, folderSource);
    if (!archived) {
      // Do not block Approve/Reject if Drive already moved the file or is flaky.
      console.warn(
        `[Archive] Drive archive returned false for post ${existing.id} (${folderSource}) — continuing status change`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[Archive] Drive archive failed for post ${existing.id} (${folderSource}): ${message} — continuing status change`,
    );
  }
}

type BulkApproveDeps<TPost extends PostArchiveCandidate> = {
  getPost(id: number): TPost | undefined;
  updatePost(id: number, data: { status: "scheduled" }): TPost | undefined;
  logScheduled(post: TPost): void;
  archive(dealershipId: number, folderSource: string): boolean;
  findDuplicate?(post: TPost): { id: number; vehicleInfo: string | null } | null;
};

function buildRecentDuplicateVehicleError(duplicate: { id: number; vehicleInfo: string | null }) {
  return recentVehicleBlockReason(duplicate, "queue");
}

function decoratePostsForQueue<T extends PublishGatePost>(posts: T[], siblings: T[], now = new Date()) {
  return posts.map((post) => {
    const sameStore = siblings.filter((other) => other.dealershipId === post.dealershipId);
    const gate = evaluatePublishGate(post, now);
    const publishBlockReasons = listPublishBlockReasons(post, {
      now,
      siblings: sameStore,
      publishEnabled: publishEnabled(),
    });
    const approve = evaluateApproveForPublish(post, sameStore, now);
    if (!gate.ok && !publishBlockReasons.includes(gate.reason)) {
      publishBlockReasons.unshift(gate.reason);
    }
    return {
      ...presentIgFields(post),
      publishBlockReasons,
      approveBlockReason: approve.ok ? null : approve.reason,
    };
  });
}

function findRecentDuplicateForPost(post: {
  id: number;
  dealershipId: number;
  vehicleInfo: string | null;
  status: string;
  scheduledFor?: string | null;
  publishedAt?: string | null;
  createdAt?: string | null;
  postType?: string | null;
  folderSource?: string | null;
}) {
  const posts = storage.getPosts({ dealershipId: post.dealershipId });
  const duplicate = findRecentVehicleDuplicate(post, posts);
  if (!duplicate || duplicate.id == null) return null;
  return { id: duplicate.id, vehicleInfo: duplicate.vehicleInfo ?? null };
}

function assertNoRecentVehicleDuplicateOrThrow(post: { id: number; dealershipId: number; vehicleInfo: string | null; status: string; scheduledFor?: string | null; publishedAt?: string | null; createdAt?: string | null }) {
  const duplicate = findRecentDuplicateForPost(post);
  if (duplicate) {
    throw new Error(buildRecentDuplicateVehicleError(duplicate));
  }
}

export function bulkApprovePosts<TPost extends PostArchiveCandidate>(ids: number[], deps: BulkApproveDeps<TPost>) {
  const successful: TPost[] = [];
  const failed: Array<{ id: number; error: string; folderSource?: string }> = [];

  for (const rawId of ids) {
    const id = Number(rawId);
    const existing = deps.getPost(id);
    if (!existing) {
      failed.push({ id, error: "Post not found" });
      continue;
    }

    try {
      archivePostSourceOrThrow(existing, "scheduled", deps.archive);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ id, error: message, folderSource: existing.folderSource || undefined });
      continue;
    }

    const duplicate = deps.findDuplicate?.(existing);
    if (duplicate) {
      failed.push({ id, error: buildRecentDuplicateVehicleError(duplicate), folderSource: existing.folderSource || undefined });
      continue;
    }

    const updated = deps.updatePost(id, { status: "scheduled" });
    if (!updated) {
      failed.push({ id, error: "Failed to update post" });
      continue;
    }

    deps.logScheduled(updated);
    successful.push(updated);
  }

  return { successful, failed };
}

export function filterPostsForApi<T extends { status: string }>(
  postsList: T[],
  filters: { status?: string; includeRejected?: boolean },
): T[] {
  if (filters.status || filters.includeRejected) {
    return postsList;
  }

  return postsList.filter((post) => !DEFAULT_HIDDEN_POST_STATUSES.has(post.status));
}

export async function registerRoutes(server: Server, app: Express) {
  // ---- Dashboard auth ----
  app.get("/api/auth/config", (_req, res) => {
    res.json({
      enabled: isDashboardProtectionEnabled(),
      headerName: "X-Dashboard-Password",
      authMode: "pin",
      appName: "ENGINE",
    });
  });

  app.post("/api/auth/check", (req, res) => {
    checkDashboardPin(req, res);
  });

  // ---- Dealerships ----
  app.get("/api/zernio/mapping", (req, res) => {
    const status = zernioMappingStatus();
    const visible: Record<string, (typeof status)[string]> = {};
    for (const [id, flags] of Object.entries(status)) {
      if (dashboardCanSeeDealership(req, Number(id))) visible[id] = flags;
    }
    res.json(visible);
  });

  app.get("/api/dealerships/:id/tiktok/creator-info", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const dealershipId = Number(req.params.id);
    const dealership = storage.getDealership(dealershipId);
    if (!dealership || !dashboardCanSeeDealership(req, dealershipId)) {
      return res.status(404).json({ error: "Not found" });
    }
    const accountId = accountIdFor(dealershipId, "tiktok");
    if (!accountId) {
      return res.status(404).json({ error: "TikTok account is not mapped for this store" });
    }
    const creator = await getTikTokCreatorInfo(accountId);
    if (!creator.ok) {
      return res.status(creator.status || 502).json({ error: creator.error });
    }
    res.json(creator.info);
  });

  app.get("/api/dealerships", (req, res) => {
    res.json(storage.getDealerships().filter((dealer) => dashboardCanSeeDealership(req, dealer.id)));
  });

  app.get("/api/dealerships/:id", (req, res) => {
    const dealership = storage.getDealership(Number(req.params.id));
    if (!dealership || !dashboardCanSeeDealership(req, dealership.id)) return res.status(404).json({ error: "Not found" });
    res.json(dealership);
  });

  app.post("/api/dealerships", (req, res) => {
    if (req.dashboardUser && req.dashboardUser.dealershipIds !== null) {
      return res.status(403).json({ error: "Forbidden" });
    }
    try {
      const data = insertDealershipSchema.parse(req.body);
      const dealership = storage.createDealership(data);
      res.status(201).json(dealership);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.patch("/api/dealerships/:id", (req, res) => {
    const id = Number(req.params.id);
    if (!dashboardCanSeeDealership(req, id)) return res.status(404).json({ error: "Not found" });
    const updated = storage.updateDealership(id, req.body);
    if (!updated) return res.status(404).json({ error: "Not found" });
    res.json(updated);
  });

  app.delete("/api/dealerships/:id", (req, res) => {
    const id = Number(req.params.id);
    if (!dashboardCanSeeDealership(req, id)) return res.status(404).json({ error: "Not found" });
    const deleted = storage.deleteDealership(id);
    if (!deleted) return res.status(404).json({ error: "Not found" });
    res.json({ ok: true });
  });

  // ---- Posts ----
  app.get("/api/posts", (req, res) => {
    runMissedSlotReschedule();
    const filters: any = {};
    if (req.query.dealershipId) filters.dealershipId = Number(req.query.dealershipId);
    if (req.query.status) filters.status = req.query.status as string;
    if (req.query.postType) filters.postType = req.query.postType as string;
    const includeRejected = req.query.includeRejected === "true";
    const allVisible = storage.getPosts().filter((post) => dashboardCanSeeDealership(req, post.dealershipId));
    const postsList = storage.getPosts(filters).filter((post) => dashboardCanSeeDealership(req, post.dealershipId));
    const visible = filterPostsForApi(postsList, { status: filters.status, includeRejected });
    res.json(decoratePostsForQueue(visible, allVisible));
  });

  app.get("/api/posts/stats", (req, res) => {
    const visible = storage.getPosts().filter((post) => dashboardCanSeeDealership(req, post.dealershipId));
    res.json({
      total: visible.length,
      draft: visible.filter((post) => post.status === "draft").length,
      queued: visible.filter((post) => post.status === "queued").length,
      scheduled: visible.filter((post) => post.status === "scheduled").length,
      approved: visible.filter((post) => post.status === "approved").length,
      held: visible.filter((post) => post.status === "held").length,
      published: visible.filter((post) => post.status === "published").length,
    });
  });

  app.get("/api/posts/preview-due", (req, res) => {
    const rawDate = typeof req.query.date === "string" ? req.query.date : formatChicagoYmd(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      return res.status(400).json({ error: "date must be YYYY-MM-DD" });
    }
    const visible = storage.getPosts().filter((post) => dashboardCanSeeDealership(req, post.dealershipId));
    res.json(buildDuePreview({
      posts: visible,
      dealerships: storage.getDealerships(),
      dateYmd: rawDate,
      publishEnabled: publishEnabled(),
      driveScanEnabled: driveScanEnabled(),
    }));
  });

  app.get("/api/posts/queue", (req, res) => {
    runMissedSlotReschedule();
    const dealershipId = req.query.dealershipId ? Number(req.query.dealershipId) : undefined;
    const allVisible = storage.getPosts().filter((post) => dashboardCanSeeDealership(req, post.dealershipId));
    const active = allVisible.filter((post) => {
      if (!isActiveQueuePost(post) && !isTikTokCreateHold(post)) return false;
      if (dealershipId && post.dealershipId !== dealershipId) return false;
      return true;
    });
    active.sort((a, b) => String(a.scheduledFor || "").localeCompare(String(b.scheduledFor || "")) || a.id - b.id);
    res.json({
      publishEnabled: publishEnabled(),
      posts: decoratePostsForQueue(active, allVisible),
    });
  });

  app.get("/api/posts/:id", (req, res) => {
    const post = storage.getPost(Number(req.params.id));
    if (!post || !dashboardCanSeeDealership(req, post.dealershipId)) return res.status(404).json({ error: "Not found" });
    res.json({ ...presentIgFields(post), composedContent: composePostContent(post) });
  });

  app.post("/api/media/upload", async (req, res) => {
    try {
      const filesInput = Array.isArray(req.body?.files)
        ? req.body.files
        : req.body?.filename || req.body?.contentBase64
          ? [req.body]
          : [];

      if (filesInput.length === 0) {
        return res.status(400).json({ error: "No files provided. Pass files[] or filename + contentBase64." });
      }
      if (filesInput.length > 12) {
        return res.status(400).json({ error: "Too many files (max 12)." });
      }

      const uploaded = [];
      for (const file of filesInput) {
        const filename = typeof file?.filename === "string" ? file.filename : "";
        const contentBase64 = typeof file?.contentBase64 === "string" ? file.contentBase64 : "";
        const mimeType = typeof file?.mimeType === "string" ? file.mimeType : undefined;
        if (!filename || !contentBase64) {
          return res.status(400).json({ error: "Each file needs filename and contentBase64." });
        }
        uploaded.push(await hostUploadedMedia({ filename, contentBase64, mimeType }));
      }

      res.status(201).json({
        success: true,
        files: uploaded,
        urls: uploaded.map((item) => item.url),
        mediaType: inferPostMediaType(uploaded.map((item) => item.mediaType)),
      });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || "Upload failed" });
    }
  });

  app.post("/api/posts", (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? { ...req.body } : {};
      const datedFields = readDatedPostFields(body);
      if (!datedFields.ok) return res.status(400).json({ error: datedFields.error });
      Object.assign(body, datedFields.patch);
      const explicitOccasion = Object.prototype.hasOwnProperty.call(datedFields.patch, "occasionDate");
      const holdRequest = readHoldRequest(body);
      normalizeTikTokForStorage(body);
      normalizeIgFieldsForStorage(body);
      const data = insertPostSchema.parse(body);
      if (data.isEvergreen !== true && !explicitOccasion) {
        const occasionDate = classifyPostText(postDatingText(data), postDatingAnchor(data)).occasionDate;
        if (occasionDate) data.occasionDate = occasionDate;
      }
      if (!dashboardCanSeeDealership(req, data.dealershipId)) {
        return res.status(404).json({ error: "Not found" });
      }
      if (data.status === "approved" || data.status === "held" || data.status === "expired") {
        return res.status(400).json({
          error: "Use the publish-approval, hold, or expiry endpoints to change this status",
        });
      }
      const tiktokErrors = tiktokWriteErrors(data);
      if (tiktokErrors.length > 0) {
        return res.status(400).json({ error: tiktokErrors.join("; "), errors: tiktokErrors });
      }
      let post = storage.createPost(data);
      if (holdRequest.hold) {
        const planned = holdPatchIfRequested(post, true, new Date(), holdRequest.reason);
        if (planned && "error" in planned) {
          return res.status(400).json({ error: planned.error });
        }
        if (planned && "patch" in planned) {
          const held = storage.updatePost(post.id, planned.patch as any);
          if (!held) return res.status(500).json({ error: "Failed to hold post" });
          post = held;
          storage.logActivity({
            postId: post.id,
            dealershipId: post.dealershipId,
            action: "held",
            details: `Post held on create (was ${planned.patch.statusBeforeHold}): ${post.vehicleInfo || post.postType}`,
          });
        }
      }
      const created = presentIgFields(post);
      storage.logActivity({
        postId: created.id,
        dealershipId: created.dealershipId,
        action: "created",
        details: `Post created: ${created.vehicleInfo || created.postType}`,
      });
      res.status(201).json(created);
    } catch (err: any) {
      const status = err?.name === "DuplicateFolderSourceError" ? 409 : 400;
      res.status(status).json({ error: err.message });
    }
  });

  app.patch("/api/posts/:id", (req, res) => {
    const existing = storage.getPost(Number(req.params.id));
    if (!existing || !dashboardCanSeeDealership(req, existing.dealershipId)) return res.status(404).json({ error: "Not found" });
    if (req.body?.dealershipId !== undefined && !dashboardCanSeeDealership(req, Number(req.body.dealershipId))) {
      return res.status(404).json({ error: "Not found" });
    }

    const body = { ...req.body };
    const datedFields = readDatedPostFields(body);
    if (!datedFields.ok) return res.status(400).json({ error: datedFields.error });
    Object.assign(body, datedFields.patch);
    const explicitOccasion = Object.prototype.hasOwnProperty.call(datedFields.patch, "occasionDate");
    const holdRequest = readHoldRequest(body);
    for (const field of PUBLISH_GATE_PATCH_FIELDS) delete body[field];
    try {
      normalizeTikTokForStorage(body);
      normalizeIgFieldsForStorage(body);
    } catch (error) {
      if (error instanceof IgFieldError) return res.status(400).json({ error: error.message });
      const message = error instanceof Error ? error.message : String(error);
      return res.status(400).json({ error: message });
    }
    if (body.status === "approved" || body.status === "held" || body.status === "expired") {
      return res.status(400).json({
        error: "Use the publish-approval, hold, or expiry endpoints to change this status",
      });
    }
    if (holdRequest.hold && (existing.status === "published" || existing.status === "rejected" || body.status === "published" || body.status === "rejected")) {
      return res.status(400).json({ error: "Cannot hold a published or rejected post" });
    }
    const tiktokErrors = tiktokWriteErrors({ ...existing, ...body, dealershipId: body.dealershipId ?? existing.dealershipId });
    if (tiktokErrors.length > 0) {
      return res.status(400).json({ error: tiktokErrors.join("; "), errors: tiktokErrors });
    }
    const scheduledForChanged = Object.prototype.hasOwnProperty.call(req.body ?? {}, "scheduledFor")
      && req.body.scheduledFor !== existing.scheduledFor;
    const copyFields = ["caption", "captionFacebook", "captionGmb", "captionTiktok", "vehicleInfo"] as const;
    const copyChanged = copyFields.some((field) => Object.prototype.hasOwnProperty.call(req.body ?? {}, field) && req.body[field] !== existing[field]);
    const nextEvergreen = Object.prototype.hasOwnProperty.call(datedFields.patch, "isEvergreen")
      ? datedFields.patch.isEvergreen
      : existing.isEvergreen;
    if (copyChanged && !explicitOccasion && nextEvergreen !== true) {
      const merged = {
        vehicleInfo: body.vehicleInfo !== undefined ? body.vehicleInfo : existing.vehicleInfo,
        caption: body.caption !== undefined ? body.caption : existing.caption,
        captionFacebook: body.captionFacebook !== undefined ? body.captionFacebook : existing.captionFacebook,
        captionGmb: body.captionGmb !== undefined ? body.captionGmb : existing.captionGmb,
        captionTiktok: body.captionTiktok !== undefined ? body.captionTiktok : existing.captionTiktok,
        scheduledFor: body.scheduledFor !== undefined ? body.scheduledFor : existing.scheduledFor,
      };
      body.occasionDate = classifyPostText(postDatingText(merged), postDatingAnchor(merged)).occasionDate;
    }

    try {
      archivePostSourceOrThrow(existing, body.status, archiveFile);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return res.status(409).json({ error: message });
    }

    let updated = storage.updatePost(Number(req.params.id), {
      ...body,
      ...(scheduledForChanged ? { scheduleExpiryExempt: false, rescheduledFrom: null, rescheduledAt: null } : {}),
    });
    if (!updated) return res.status(500).json({ error: "Failed to update" });
    if (holdRequest.hold) {
      const planned = holdPatchIfRequested(updated, true, new Date(), holdRequest.reason);
      if (planned && "error" in planned) {
        return res.status(400).json({ error: planned.error });
      }
      if (planned && "patch" in planned) {
        const held = storage.updatePost(updated.id, planned.patch as any);
        if (!held) return res.status(500).json({ error: "Failed to hold post" });
        updated = held;
        storage.logActivity({
          postId: updated.id,
          dealershipId: updated.dealershipId,
          action: "held",
          details: `Post held (was ${planned.patch.statusBeforeHold}): ${updated.vehicleInfo || updated.postType}`,
        });
      }
    }
    const presented = presentIgFields(updated);

    // Log status changes
    if (body.status && body.status !== existing.status) {
      storage.logActivity({
        postId: presented.id,
        dealershipId: presented.dealershipId,
        action: body.status,
        details: `Post ${body.status}: ${presented.vehicleInfo || presented.postType}`,
      });
    }

    res.json(presented);
  });

  app.post("/api/captions/generate", async (req, res) => {
    try {
      const dealershipId = Number(req.body?.dealershipId);
      if (!Number.isInteger(dealershipId) || dealershipId <= 0) {
        return res.status(400).json({ error: "dealershipId is required" });
      }
      const dealership = storage.getDealership(dealershipId);
      if (!dealership || !dashboardCanSeeDealership(req, dealership.id)) return res.status(404).json({ error: "Dealership not found" });

      const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";
      if (!prompt) {
        return res.status(400).json({ error: "Caption prompt is required" });
      }
      if (prompt.length > 1200) {
        return res.status(400).json({ error: "Caption prompt is too long (max 1200 characters)" });
      }

      const platforms = normalizeCaptionPlatforms(req.body?.platforms);
      if (platforms.length === 0) {
        return res.status(400).json({ error: "Select at least one supported platform (instagram, facebook, googlebusiness, tiktok)" });
      }

      const postType = typeof req.body?.postType === "string" && req.body.postType.trim()
        ? req.body.postType.trim()
        : "inventory";
      const vehicleInfo = typeof req.body?.vehicleInfo === "string" && req.body.vehicleInfo.trim()
        ? req.body.vehicleInfo.trim()
        : postType;
      const mediaType = typeof req.body?.mediaType === "string" ? req.body.mediaType : null;
      const talkingPoints = typeof req.body?.talkingPoints === "string" ? req.body.talkingPoints : null;
      const currentCaptions = req.body?.currentCaptions && typeof req.body.currentCaptions === "object"
        ? req.body.currentCaptions
        : undefined;

      const captions = await generateCaptionsForPlatforms({
        dealershipName: dealership.name,
        brand: dealership.brand,
        postType,
        vehicleInfo,
        platforms,
        prompt,
        mediaType,
        captionSpec: (dealership as any).captionSpec,
        gmbSpec: (dealership as any).gmbSpec,
        talkingPoints,
        currentCaptions,
      });

      res.json({
        success: true,
        platforms,
        captions,
        // Convenience aliases for the New Post form field names
        caption: captions.instagram || captions.tiktok || "",
        captionFacebook: captions.facebook || "",
        captionGmb: captions.googlebusiness || "",
        captionTiktok: captions.tiktok || "",
      });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || "Caption generation failed" });
    }
  });

  app.post("/api/posts/:id/rewrite-caption", async (req, res) => {
    try {
      const postId = Number(req.params.id);
      const post = storage.getPost(postId);
      if (!post || !dashboardCanSeeDealership(req, post.dealershipId)) return res.status(404).json({ error: "Not found" });

      const direction = typeof req.body?.direction === "string" ? req.body.direction.trim() : "";
      if (!direction) {
        return res.status(400).json({ error: "Direction / topic is required to rewrite the caption." });
      }
      if (direction.length > 1200) {
        return res.status(400).json({ error: "Direction is too long (max 1200 characters)." });
      }

      const dealership = storage.getDealership(post.dealershipId);
      if (!dealership) return res.status(404).json({ error: "Dealership not found" });

      const vehicleInfo = post.vehicleInfo || post.postType || "Featured vehicle";
      const base = {
        dealershipName: dealership.name,
        brand: dealership.brand,
        postType: post.postType,
        vehicleInfo,
        tone: "punchy" as const,
        captionSpec: (dealership as any).captionSpec,
        gmbSpec: (dealership as any).gmbSpec,
        rewriteDirection: direction,
      };

      const [captionIG, captionFB, captionGMB] = await Promise.all([
        generateCaption({
          ...base,
          platform: "instagram",
          currentCaption: post.caption,
        }),
        generateCaption({
          ...base,
          platform: "facebook",
          currentCaption: (post as any).captionFacebook || post.caption,
        }),
        generateCaption({
          ...base,
          platform: "googlebusiness",
          tone: "professional",
          currentCaption: (post as any).captionGmb || post.caption,
        }),
      ]);

      const updated = storage.updatePost(postId, {
        caption: captionIG,
        captionFacebook: captionFB,
        captionGmb: captionGMB,
        notes: [
          post.notes || "",
          `Caption rewrite: ${direction.slice(0, 240)}`,
        ].filter(Boolean).join(" | "),
      });

      if (!updated) return res.status(500).json({ error: "Failed to save rewritten captions" });

      storage.logActivity({
        postId: updated.id,
        dealershipId: updated.dealershipId,
        action: "edited",
        details: `Caption rewritten from review queue: ${direction.slice(0, 160)}`,
      });

      res.json(updated);
    } catch (e: any) {
      res.status(500).json({ error: e.message || "Caption rewrite failed" });
    }
  });

  app.delete("/api/posts/:id", (req, res) => {
    const post = storage.getPost(Number(req.params.id));
    if (!post || !dashboardCanSeeDealership(req, post.dealershipId)) return res.status(404).json({ error: "Not found" });
    storage.deletePost(Number(req.params.id));
    storage.logActivity({
      postId: post.id,
      dealershipId: post.dealershipId,
      action: "deleted",
      details: `Post deleted: ${post.vehicleInfo || post.postType}`,
    });
    res.status(204).send();
  });

  // Bulk approve
  app.post("/api/posts/bulk-approve", (req, res) => {
    const { ids } = req.body;
    if (!Array.isArray(ids)) return res.status(400).json({ error: "ids must be an array" });

    const result = bulkApprovePosts(ids, {
      getPost: (id) => {
        const post = storage.getPost(id);
        if (post && !dashboardCanSeeDealership(req, post.dealershipId)) return undefined;
        return post;
      },
      updatePost: (id, data) => storage.updatePost(id, data),
      archive: archiveFile,
      findDuplicate: (post) => findRecentDuplicateForPost(post),
      logScheduled: (updated) => {
        storage.logActivity({
          postId: updated.id,
          dealershipId: updated.dealershipId,
          action: "scheduled",
          details: `Post approved & scheduled: ${updated.vehicleInfo || updated.postType}`,
        });
      },
    });

    res.status(result.failed.length > 0 ? 207 : 200).json({
      successful: result.successful,
      failed: result.failed,
    });
  });

  // ---- Activity ----
  // ── TELEGRAM ────────────────────────────────────────────
  // Telegram webhook — handles Approve/Reject button taps
  app.post("/api/telegram/webhook", async (req, res) => {
    if (!process.env.TELEGRAM_BOT_TOKEN?.trim() || !process.env.TELEGRAM_CHAT_ID?.trim()) {
      return res.status(404).json({ error: "Not found" });
    }
    const { callback_query } = req.body;
    if (!callback_query) return res.json({ ok: true });

    const data = callback_query.data || "";
    const chatId = callback_query.message?.chat?.id;
    const messageId = callback_query.message?.message_id;
    const token = process.env.TELEGRAM_BOT_TOKEN || "";

    if (data.startsWith("approve_")) {
      const postId = parseInt(data.replace("approve_", ""));
      const post = storage.getPost(postId);
      if (post) {
        try {
          archivePostSourceOrThrow(post, "scheduled", archiveFile);
          assertNoRecentVehicleDuplicateOrThrow(post);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: `⚠️ Could not schedule *${post.vehicleInfo}*: ${message}`, parse_mode: "Markdown" }),
          });
          await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ callback_query_id: callback_query.id }),
          });
          return res.json({ ok: false, error: message });
        }

        storage.updatePost(postId, { status: "scheduled" });
        // Do not publish from Telegram. Calendar scheduling is not a publish approval.
        // Update Telegram message
        await fetch(`https://api.telegram.org/bot${token}/editMessageReplyMarkup`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
        });
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text: `✅ Approved & scheduled: *${post.vehicleInfo}*`, parse_mode: "Markdown" }),
        });
      }
    } else if (data.startsWith("reject_")) {
      const postId = parseInt(data.replace("reject_", ""));
      const post = storage.getPost(postId);
      if (post) {
        storage.updatePost(postId, { status: "rejected" });
        await fetch(`https://api.telegram.org/bot${token}/editMessageReplyMarkup`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
        });
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text: `❌ Rejected: *${post.vehicleInfo}*`, parse_mode: "Markdown" }),
        });
      }
    }

    // Answer callback to remove loading state
    await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: callback_query.id }),
    });

    res.json({ ok: true });
  });

  // Send approval request for a specific post
  app.post("/api/posts/:id/notify", async (req, res) => {
    const post = storage.getPost(parseInt(req.params.id));
    if (!post || !dashboardCanSeeDealership(req, post.dealershipId)) return res.status(404).json({ error: "Not found" });
    const dealerships = storage.getDealerships();
    const dealer = dealerships.find(d => d.id === post.dealershipId);
    const success = await sendApprovalRequest(post, dealer?.name || "Unknown");
    res.json({ success });
  });

  // Send weekly summary to Telegram
  app.post("/api/notify/weekly", async (req, res) => {
    const posts = storage.getPosts({ status: "queued" });
    const dealerships = storage.getDealerships();
    await sendWeeklySummary(posts, dealerships);
    res.json({ success: true, count: posts.length });
  });

  // ── ZERNIO PUBLISH ─────────────────────────────────────────
  // Manually publish a post immediately (for testing)
  app.post("/api/posts/:id/publish", async (req, res) => {
    const postId = parseInt(req.params.id);
    const post = storage.getPost(postId);
    if (!post || !dashboardCanSeeDealership(req, post.dealershipId)) return res.status(404).json({ error: "Not found" });

    if (!publishEnabled()) {
      if (post.status !== "approved" || !post.approvedAt?.trim() || !post.approvedBy?.trim()) {
        return res.status(409).json({
          error: "Manual publish requires status approved with approved_at and approved_by when PUBLISH_ENABLED is not true",
        });
      }
    }
    const gate = evaluatePublishGate(post);
    if (!gate.ok) {
      return res.status(409).json({ error: gate.reason });
    }
    const idem = evaluatePublishIdempotency(post);
    if (!idem.ok) {
      return res.status(409).json({ error: idem.reason, zernioIds: idem.zernioIds });
    }

    try {
      archivePostSourceOrThrow(post, "published", archiveFile);
      assertNoRecentVehicleDuplicateOrThrow(post);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return res.status(409).json({ error: message });
    }

    const result = await publishPost(postId, { manual: true });
    res.json(result);
  });

  app.post("/api/posts/:id/hold", (req, res) => {
    const postId = Number(req.params.id);
    const post = storage.getPost(postId);
    if (!post || !dashboardCanSeeDealership(req, post.dealershipId)) return res.status(404).json({ error: "Not found" });
    const reason = typeof req.body?.reason === "string" && req.body.reason.trim()
      ? req.body.reason.trim().slice(0, 500)
      : "held";
    const planned = holdPatchIfRequested(post, true, new Date(), reason);
    if (!planned || "error" in planned) {
      return res.status(409).json({ error: planned?.error || "Cannot hold this post" });
    }
    const updated = storage.updatePost(postId, planned.patch as any);
    if (!updated) return res.status(500).json({ error: "Failed to update post" });
    storage.logActivity({
      postId: updated.id,
      dealershipId: updated.dealershipId,
      action: "held",
      details: `Post held (was ${post.status}): ${updated.vehicleInfo || updated.postType}. ${reason}`,
    });
    res.json(updated);
  });

  app.post("/api/posts/:id/tiktok/validate", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const postId = Number(req.params.id);
    const post = storage.getPost(postId);
    if (!post || !dashboardCanSeeDealership(req, post.dealershipId)) return res.status(404).json({ error: "Not found" });
    const result = await validateTikTokWithZernio(postId);
    const status = result.status >= 400 ? result.status : (result.ok ? 200 : 502);
    res.status(status === 0 ? 502 : status).json(result);
  });

  app.post("/api/posts/hold-backlog", (req, res) => {
    if (!requireAdmin(req, res)) return;
    const scope: HoldScope = req.body?.scope === "all_scheduled" ? "all_scheduled" : "due";
    const reason = typeof req.body?.reason === "string" && req.body.reason.trim()
      ? req.body.reason.trim().slice(0, 500)
      : "backlog hold";
    const dryRun = req.body?.dryRun === true;
    const excludeIds = Array.isArray(req.body?.excludeIds)
      ? req.body.excludeIds.map((id: unknown) => Number(id)).filter((id: number) => Number.isInteger(id))
      : [];
    const now = new Date();
    const held = [];
    const skipped = [];
    for (const post of storage.getPosts()) {
      if (!shouldHoldPost(post, now, scope, excludeIds)) {
        continue;
      }
      const patch = buildHoldPatch(post, now, reason);
      if (dryRun) {
        held.push({ id: post.id, from: post.status, to: "held" });
        continue;
      }
      const updated = storage.updatePost(post.id, patch as any);
      if (!updated) {
        skipped.push({ id: post.id, error: "Failed to update post" });
        continue;
      }
      storage.logActivity({
        postId: updated.id,
        dealershipId: updated.dealershipId,
        action: "held",
        details: `Post held (was ${post.status}): ${updated.vehicleInfo || updated.postType}. ${reason}`,
      });
      held.push(updated);
    }
    res.json({ success: true, dryRun, scope, reason, excludeIds, count: held.length, held, skipped });
  });

  app.post("/api/posts/:id/release-hold", (req, res) => {
    const postId = Number(req.params.id);
    const post = storage.getPost(postId);
    if (!post || !dashboardCanSeeDealership(req, post.dealershipId)) return res.status(404).json({ error: "Not found" });
    const patch = buildReleaseHoldPatch(post);
    if (!patch) return res.status(409).json({ error: "Post is not held" });
    const updated = storage.updatePost(postId, patch as any);
    if (!updated) return res.status(500).json({ error: "Failed to update post" });
    storage.logActivity({
      postId: updated.id,
      dealershipId: updated.dealershipId,
      action: "released_hold",
      details: `Hold released; status restored to ${updated.status}: ${updated.vehicleInfo || updated.postType}`,
    });
    res.json(updated);
  });

  app.post("/api/posts/approve-publish", (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((id: unknown) => Number(id)) : [];
    if (ids.length === 0 || ids.some((id: number) => !Number.isInteger(id))) {
      return res.status(400).json({ error: "ids must be an array of post IDs" });
    }
    const dateYmd = typeof req.body?.date === "string" ? req.body.date : formatChicagoYmd(new Date());
    const nonce = typeof req.body?.nonce === "string" ? req.body.nonce : undefined;
    if (nonce === NOV6_2026_APPROVE_NONCE) {
      const allowed = validateNov6PublishApproval(ids, dateYmd, nonce);
      if (!allowed.ok) return res.status(400).json({ error: allowed.reason });
    }
    const approvedBy = actorName(req, req.body?.approvedBy);
    const now = new Date();
    const successful = [];
    const failed = [];
    let patch;
    try {
      patch = buildApprovePublishPatch(approvedBy, now);
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }

    for (const id of ids) {
      const existing = storage.getPost(id);
      if (!existing || !dashboardCanSeeDealership(req, existing.dealershipId)) {
        failed.push({ id, error: "Post not found" });
        continue;
      }
      const siblings = storage.getPosts({ dealershipId: existing.dealershipId });
      const decision = evaluateApproveForPublish(existing, siblings, now);
      if (!decision.ok) {
        failed.push({ id, error: decision.reason });
        continue;
      }
      try {
        archivePostSourceOrThrow(existing, "approved", archiveFile);
      } catch (error) {
        failed.push({ id, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const updated = storage.updatePost(id, {
        ...patch,
        ...(existing.status === "expired" ? { expiredAt: null, expiredReason: null } : {}),
      } as any);
      if (!updated) {
        failed.push({ id, error: "Failed to update post" });
        continue;
      }
      storage.logActivity({
        postId: updated.id,
        dealershipId: updated.dealershipId,
        action: "approved",
        details: `Publish approved by ${approvedBy}: ${updated.vehicleInfo || updated.postType}`,
      });
      successful.push(updated);
    }

    // Approve only marks the post. The publish gate and poller send it later.

    res.status(approvePublishStatus(successful.length, failed)).json({
      successful,
      failed,
      approvedBy,
      date: dateYmd,
      nonce: nonce || null,
      allowlist: nonce === NOV6_2026_APPROVE_NONCE ? [...NOV6_2026_READY_POST_IDS] : null,
    });
  });

  app.post("/api/posts/:id/restore-expired", (req, res) => {
    const postId = Number(req.params.id);
    const post = storage.getPost(postId);
    if (!post || !dashboardCanSeeDealership(req, post.dealershipId)) return res.status(404).json({ error: "Not found" });
    if (post.status !== "expired") return res.status(409).json({ error: "Post is not expired" });
    if (post.isEvergreen !== true && datedOccasionPassed(post)) {
      return res.status(409).json({
        error: "This dated post's occasion has passed. Set isEvergreen to true before restoring it.",
      });
    }
    const updated = storage.updatePost(postId, buildRestoreExpiredPatch());
    if (!updated) return res.status(500).json({ error: "Failed to update post" });
    storage.logActivity({
      postId: updated.id,
      dealershipId: updated.dealershipId,
      action: "restored",
      details: `Expired post restored to scheduled: ${updated.vehicleInfo || updated.postType}`,
    });
    res.json(updated);
  });

  // ── DRIVE SCANNER ───────────────────────────────────────────
  app.get("/api/drive/config", (req, res) => {
    if (!driveConfigured()) {
      return res.json({
        configured: false,
        account: null,
        parentFolderId: null,
        parentFolderName: null,
        dealerships: [],
      });
    }
    try {
      const config = loadFolders();
      const dealerships = storage.getDealerships();
      const items = Object.entries(config.dealerships)
        .map(([name, folderConfig]) => {
          const dealer = dealerships.find(d => d.id === folderConfig.id);
          return {
            id: folderConfig.id,
            name,
            brand: dealer?.brand ?? null,
            rootFolderId: folderConfig.root,
            folders: folderConfig.folders,
          };
        })
        .filter((item) => dashboardCanSeeDealership(req, item.id))
        .sort((a, b) => a.name.localeCompare(b.name));

      res.json({
        account: config.account,
        parentFolderId: config.parentFolderId ?? null,
        parentFolderName: config.parentFolderName ?? null,
        dealerships: items,
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/engine/status", (_req, res) => {
    const paused = storage.getAppSetting("imports_paused") === "true";
    const lastRunAt = storage.getAppSetting("last_scan_at") || null;
    const lastRunCount = storage.getAppSetting("last_scan_count") || null;
    const driveScan = getDriveScanStatus();
    res.json({
      paused,
      lastRunAt,
      lastRunCount,
      driveScan,
      publishEnabled: publishEnabled(),
      driveScanEnabled: driveScanEnabled(),
    });
  });

  app.get("/api/engine/reel-health", (req, res) => {
    try {
      const config = driveConfigured() ? loadFolders() : { dealerships: {} as Record<string, { id: number; folders: Record<string, string> }> };
      const dealerships = storage.getDealerships();
      const cadence = storage.getCadenceSettings().filter((s) => s.isActive);
      const posts = storage.getPosts();
      const floorWeeks = REEL_INVENTORY_FLOOR_WEEKS;

      const rows = dealerships.map((dealer) => {
        const dealerCadence = cadence.filter((c) => c.dealershipId === dealer.id);
        const weeklyReelTarget = dealerCadence.reduce((sum, rule) => {
          if (!rule.reelsEnabled) return sum;
          return sum + Math.max(0, Number(rule.reelsPerWeek || 0));
        }, 0);
        const inventoryFloor = weeklyReelTarget * floorWeeks;
        const unconfiguredRules = dealerCadence.filter((rule) => !rule.reelsConfigured).length;

        const folderConfig = Object.values(config.dealerships).find((d) => d.id === dealer.id);
        let driveVideosAvailable = 0;
        if (folderConfig) {
          const usedSources = new Set(
            posts.filter((p) => p.dealershipId === dealer.id).map((p) => p.folderSource).filter(Boolean),
          );
          for (const [postType, folderId] of Object.entries(folderConfig.folders)) {
            if (postType.startsWith("_") || postType === "Customer Media") continue;
            try {
              const media = listFolder(folderId);
              driveVideosAvailable += media.filter(
                (file) => isVideoMedia(file) && !usedSources.has(`${folderId}/${file.id}`),
              ).length;
            } catch {
              // ignore folder list failures for health snapshot
            }
          }
        }

        const activeVideoPosts = posts.filter(
          (p) =>
            p.dealershipId === dealer.id &&
            p.mediaType === "video" &&
            ["draft", "queued", "scheduled"].includes(p.status),
        ).length;

        const available = driveVideosAvailable + activeVideoPosts;
        const shortfall = Math.max(0, inventoryFloor - available);

        return {
          dealershipId: dealer.id,
          dealershipName: dealer.name,
          weeklyReelTarget,
          inventoryFloorWeeks: floorWeeks,
          inventoryFloor,
          driveVideosAvailable,
          activeVideoPosts,
          available,
          shortfall,
          unconfiguredRules,
          healthy: unconfiguredRules === 0 && shortfall === 0,
        };
      }).filter((row) => dashboardCanSeeDealership(req, row.dealershipId));

      res.json({
        floorWeeks,
        totals: {
          weeklyReelTarget: rows.reduce((s, r) => s + r.weeklyReelTarget, 0),
          inventoryFloor: rows.reduce((s, r) => s + r.inventoryFloor, 0),
          available: rows.reduce((s, r) => s + r.available, 0),
          shortfall: rows.reduce((s, r) => s + r.shortfall, 0),
          unconfiguredRules: rows.reduce((s, r) => s + r.unconfiguredRules, 0),
        },
        dealerships: rows,
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/engine/pause", (req, res) => {
    if (req.dashboardUser && req.dashboardUser.dealershipIds !== null) {
      return res.status(403).json({ error: "Forbidden" });
    }
    storage.setAppSetting("imports_paused", "true");
    res.json({ success: true, paused: true });
  });

  app.post("/api/engine/resume", (req, res) => {
    if (req.dashboardUser && req.dashboardUser.dealershipIds !== null) {
      return res.status(403).json({ error: "Forbidden" });
    }
    storage.setAppSetting("imports_paused", "false");
    res.json({ success: true, paused: false });
  });

  // Weekly talking points / offers — per dealership (Generate New Posts)
  function captionTalkingKey(dealershipId: number): string {
    return `caption_talking_points.${dealershipId}`;
  }
  function captionTalkingUpdatedKey(dealershipId: number): string {
    return `caption_talking_points_updated_at.${dealershipId}`;
  }

  app.get("/api/caption-brief", (req, res) => {
    const dealerships = storage.getDealerships().filter((dealer) => dashboardCanSeeDealership(req, dealer.id));
    const stores = dealerships.map((d) => ({
      dealershipId: d.id,
      name: d.name,
      brand: d.brand,
      color: d.color,
      talkingPoints: storage.getAppSetting(captionTalkingKey(d.id)) || "",
      updatedAt: storage.getAppSetting(captionTalkingUpdatedKey(d.id)) || null,
    }));
    // Legacy global key (pre store-level) — surface once so UI can migrate if needed
    const legacyGlobal = storage.getAppSetting("caption_talking_points") || "";
    res.json({ stores, legacyGlobal: legacyGlobal || null });
  });

  app.put("/api/caption-brief", (req, res) => {
    const updatedAt = new Date().toISOString();
    const bodyStores = Array.isArray(req.body?.stores) ? req.body.stores : null;

    // Bulk: { stores: [{ dealershipId, talkingPoints }] }
    if (bodyStores) {
      const dealershipIds = new Set(storage.getDealerships().map((d) => d.id));
      const saved: Array<{ dealershipId: number; talkingPoints: string; updatedAt: string }> = [];
      for (const row of bodyStores) {
        const id = Number(row?.dealershipId);
        if (!Number.isInteger(id) || !dealershipIds.has(id) || !dashboardCanSeeDealership(req, id)) continue;
        const talkingPoints = (typeof row?.talkingPoints === "string" ? row.talkingPoints : "")
          .trim()
          .slice(0, 4000);
        storage.setAppSetting(captionTalkingKey(id), talkingPoints);
        storage.setAppSetting(captionTalkingUpdatedKey(id), updatedAt);
        saved.push({ dealershipId: id, talkingPoints, updatedAt });
      }
      // Clear legacy global so it doesn't confuse future reads
      if (storage.getAppSetting("caption_talking_points")) {
        storage.setAppSetting("caption_talking_points", "");
      }
      return res.json({ success: true, savedCount: saved.length, stores: saved, updatedAt });
    }

    // Single store: { dealershipId, talkingPoints }
    const id = Number(req.body?.dealershipId);
    if (!Number.isInteger(id) || !storage.getDealership(id) || !dashboardCanSeeDealership(req, id)) {
      return res.status(400).json({ error: "dealershipId required (or pass stores[])" });
    }
    const talkingPoints = (typeof req.body?.talkingPoints === "string" ? req.body.talkingPoints : "")
      .trim()
      .slice(0, 4000);
    storage.setAppSetting(captionTalkingKey(id), talkingPoints);
    storage.setAppSetting(captionTalkingUpdatedKey(id), updatedAt);
    res.json({ success: true, dealershipId: id, talkingPoints, updatedAt });
  });

  async function runSpecialsTalkingSync(force = false) {
    const updatedAt = new Date().toISOString();
    const stores = storage.getDealerships()
      .filter((d) => SPECIALS_SOURCES[d.id])
      .map((d) => ({ dealershipId: d.id, name: d.name, brand: d.brand }));
    return syncTalkingPointsFromSpecials({
      stores,
      force,
      getExisting: (id) => storage.getAppSetting(captionTalkingKey(id)) || "",
      save: (id, talkingPoints) => {
        storage.setAppSetting(captionTalkingKey(id), talkingPoints);
        storage.setAppSetting(captionTalkingUpdatedKey(id), updatedAt);
      },
    });
  }

  app.post("/api/caption-brief/sync", async (req, res) => {
    try {
      const force = req.body?.force === true;
      const results = await runSpecialsTalkingSync(force);
      res.json({
        success: true,
        updatedAt: new Date().toISOString(),
        results,
        stores: storage.getDealerships().map((d) => ({
          dealershipId: d.id,
          name: d.name,
          brand: d.brand,
          color: d.color,
          talkingPoints: storage.getAppSetting(captionTalkingKey(d.id)) || "",
          updatedAt: storage.getAppSetting(captionTalkingUpdatedKey(d.id)) || null,
        })),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Specials sync failed",
      });
    }
  });

  app.get("/api/reports/friday-queue", (req, res) => {
    const secret = process.env.CRON_SECRET?.trim() || "";
    const presented = req.get("x-cron-secret") || "";
    if (!secret || presented !== secret) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const rows = storage.getPosts();
    const postsByStatus: Record<string, number> = {};
    for (const post of rows) postsByStatus[post.status] = (postsByStatus[post.status] || 0) + 1;
    const queued = rows.filter((post) => post.status === "queued");
    const now = new Date();
    const horizon = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    const scheduledNext14Days = rows.filter((post) => {
      if (post.status !== "scheduled" || !post.scheduledFor) return false;
      const when = new Date(post.scheduledFor);
      return when >= now && when < horizon;
    }).length;
    const byStore = new Map<string, number>();
    const dealers = storage.getDealerships();
    for (const post of queued) {
      const name = dealers.find((dealer) => dealer.id === post.dealershipId)?.name || "Unknown";
      byStore.set(name, (byStore.get(name) || 0) + 1);
    }
    res.json({
      postsByStatus,
      queued: queued.length,
      queuedByDealership: Array.from(byStore.entries()).map(([name, count]) => ({ name, count })),
      scheduledNext14Days,
    });
  });

  app.get("/api/admin/import/status", (req, res) => {
    handleImportStatus(req, res);
  });

  app.post("/api/drive/scan", async (req, res) => {
    if (req.dashboardUser && req.dashboardUser.dealershipIds !== null) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (!driveConfigured()) {
      console.error("[DriveScanner] Weekly scan skipped: drive not configured");
      return res.json({ skipped: true, reason: "drive not configured" });
    }
    if (!driveScanEnabled()) {
      console.error("[DriveScanner] Weekly scan skipped: DRIVE_SCAN_ENABLED is not true");
      return res.json({
        success: true,
        skipped: true,
        newPosts: 0,
        message: "DRIVE_SCAN_ENABLED is not true",
      });
    }
    try {
      const requestedWeeks = Number(req.body?.weeks ?? 1);
      const weeks = Number.isFinite(requestedWeeks) ? Math.min(4, Math.max(1, Math.trunc(requestedWeeks))) : 1;
      const paused = storage.getAppSetting("imports_paused") === "true";
      if (paused) {
        return res.status(409).json({ error: "Imports are paused" });
      }

      // Refresh SALES mix from live specials before this scan (fail open).
      try {
        await runSpecialsTalkingSync();
      } catch {
        /* keep existing briefs */
      }

      // Persist per-store talking points before background runner starts
      const dealershipIds = new Set(storage.getDealerships().map((d) => d.id));
      const now = new Date().toISOString();
      let storesWithPoints = 0;
      const currentMonth = new Date()
        .toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "America/Chicago" })
        .toUpperCase();
      const briefIsCurrent = (text: string) => Boolean(text.trim()) && text.toUpperCase().includes(currentMonth);

      if (req.body?.talkingPointsByDealership && typeof req.body.talkingPointsByDealership === "object") {
        for (const [rawId, rawPoints] of Object.entries(req.body.talkingPointsByDealership as Record<string, unknown>)) {
          const id = Number(rawId);
          if (!Number.isInteger(id) || !dealershipIds.has(id)) continue;
          const talkingPoints = (typeof rawPoints === "string" ? rawPoints : "").trim().slice(0, 4000);
          if (!briefIsCurrent(talkingPoints)) continue;
          storage.setAppSetting(captionTalkingKey(id), talkingPoints);
          storage.setAppSetting(captionTalkingUpdatedKey(id), now);
        }
      } else if (Array.isArray(req.body?.stores)) {
        for (const row of req.body.stores) {
          const id = Number(row?.dealershipId);
          if (!Number.isInteger(id) || !dealershipIds.has(id)) continue;
          const talkingPoints = (typeof row?.talkingPoints === "string" ? row.talkingPoints : "")
            .trim()
            .slice(0, 4000);
          if (!briefIsCurrent(talkingPoints)) continue;
          storage.setAppSetting(captionTalkingKey(id), talkingPoints);
          storage.setAppSetting(captionTalkingUpdatedKey(id), now);
        }
      }
      for (const id of Array.from(dealershipIds)) {
        if ((storage.getAppSetting(captionTalkingKey(id)) || "").trim()) storesWithPoints += 1;
      }

      const driveScan = getDriveScanStatus();
      if (driveScan.running) {
        return res.status(409).json({
          error: "Drive scan already running",
          jobId: driveScan.jobId,
          startedAt: driveScan.startedAt,
        });
      }

      const startedAt = new Date().toISOString();
      const scanJob = storage.createEngineJob({
        moduleKey: "post-engine",
        jobType: "drive-scan",
        status: "running",
        startedAt,
        payload: JSON.stringify({
          source: "manual-route",
          weeks,
          storesWithTalkingPoints: storesWithPoints,
        }),
        summary: storesWithPoints
          ? `Drive scan started (${weeks}w) · talking points on ${storesWithPoints} store(s)`
          : "Drive scan started from PostEngine route",
        dealershipId: null,
        completedAt: null,
        errorMessage: null,
      });

      const runnerPid = runDriveScanJob(scanJob.id, weeks);
      res.status(202).json({
        success: true,
        jobId: scanJob.id,
        runnerPid,
        message: storesWithPoints
          ? `Drive scan started — captions will use store-level talking points (${storesWithPoints} store${storesWithPoints === 1 ? "" : "s"})`
          : "Drive scan started in background",
        storesWithTalkingPoints: storesWithPoints,
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // ── CADENCE SETTINGS ─────────────────────────────────────────
  app.get("/api/cadence", (req, res) => {
    const { dealershipId } = req.query;
    const settings = storage.getCadenceSettings(dealershipId ? parseInt(dealershipId as string) : undefined)
      .filter((setting) => dashboardCanSeeDealership(req, setting.dealershipId));
    res.json(settings);
  });

  app.post("/api/cadence", (req, res) => {
    try {
      const parsed = insertCadenceSchema.parse({
        ...req.body,
        reelsConfigured: Boolean(req.body?.reelsConfigured),
        reelsEnabled: Boolean(req.body?.reelsEnabled),
        reelsPerWeek: Number(req.body?.reelsPerWeek || 0),
      });
      if (!dashboardCanSeeDealership(req, parsed.dealershipId)) {
        return res.status(404).json({ error: "Not found" });
      }
      const setting = storage.createCadenceSetting(parsed);
      res.json(setting);
    } catch (e: any) {
      if (e?.name === "ZodError") {
        return res.status(400).json({ error: e.errors?.[0]?.message || "Invalid cadence rule" });
      }
      res.status(400).json({ error: e.message || "Invalid cadence rule" });
    }
  });

  app.patch("/api/cadence/:id", (req, res) => {
    try {
      const existing = storage.getCadenceSettings().find((s) => s.id === parseInt(req.params.id));
      if (!existing || !dashboardCanSeeDealership(req, existing.dealershipId)) return res.status(404).json({ error: "Not found" });
      const merged = {
        dealershipId: existing.dealershipId,
        postType: existing.postType,
        daysOfWeek: existing.daysOfWeek,
        postsPerDay: existing.postsPerDay,
        autoTime: existing.autoTime,
        manualTime: existing.manualTime,
        platforms: existing.platforms,
        isActive: existing.isActive,
        reelsConfigured: existing.reelsConfigured,
        reelsEnabled: existing.reelsEnabled,
        reelsPerWeek: existing.reelsPerWeek,
        ...req.body,
      };
      const parsed = insertCadenceSchema.parse({
        ...merged,
        reelsConfigured: Boolean(merged.reelsConfigured),
        reelsEnabled: Boolean(merged.reelsEnabled),
        reelsPerWeek: Number(merged.reelsPerWeek || 0),
      });
      const setting = storage.updateCadenceSetting(parseInt(req.params.id), parsed);
      if (!setting) return res.status(404).json({ error: "Not found" });
      res.json(setting);
    } catch (e: any) {
      if (e?.name === "ZodError") {
        return res.status(400).json({ error: e.errors?.[0]?.message || "Invalid cadence rule" });
      }
      res.status(400).json({ error: e.message || "Invalid cadence rule" });
    }
  });

  app.delete("/api/cadence/:id", (req, res) => {
    const existing = storage.getCadenceSettings().find((setting) => setting.id === parseInt(req.params.id));
    if (!existing || !dashboardCanSeeDealership(req, existing.dealershipId)) return res.status(404).json({ error: "Not found" });
    const success = storage.deleteCadenceSetting(parseInt(req.params.id));
    if (!success) return res.status(404).json({ error: "Not found" });
    res.json({ success: true });
  });

  function sendReviewHtml(res: { status: (code: number) => { set: (headers: Record<string, string>) => { type: (type: string) => { send: (body: string) => unknown } } } }, status: number, html: string) {
    return res.status(status).set({ ...REVIEW_NOINDEX_HEADERS }).type("html").send(html);
  }

  function runWeeklyApproval(args: {
    requestedIds: number[];
    scope: ReviewScope | null;
    store?: number;
    approvedBy: string;
  }) {
    const allPosts = storage.getPosts();
    const postsById = new Map(allPosts.map((post) => [post.id, post]));
    const decision = decideWeeklyApprovals({
      requestedIds: args.requestedIds,
      postsById,
      allPosts,
      scope: args.scope,
      store: args.store,
      approvedBy: args.approvedBy,
    });
    for (const write of decision.writes) {
      const existing = postsById.get(write.id);
      if (existing) archivePostSourceOrThrow(existing, "approved", archiveFile);
    }
    commitApprovalWrites(decision.writes, {
      transaction: withWriteTransaction,
      update: (write) => storage.updatePost(write.id, write.patch),
      log: (write) => {
        storage.logActivity({
          postId: write.id,
          dealershipId: write.dealershipId,
          action: "approved",
          details: `Publish approved by ${write.patch.approvedBy}: hold cleared in the same action`,
        });
      },
    });
    return decision.results;
  }

  app.post("/api/review-links", (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const store = req.body?.store == null || req.body?.store === "" ? undefined : Number(req.body.store);
      if (store != null && !storage.getDealership(store)) {
        return res.status(400).json({ error: "Unknown store" });
      }
      const expiresInDays = req.body?.expiresInDays == null || req.body?.expiresInDays === ""
        ? undefined
        : Number(req.body.expiresInDays);
      const minted = mintReviewToken({
        from: req.body?.from,
        to: req.body?.to,
        store,
        expiresInDays,
      });
      const configured = process.env.PUBLIC_APP_URL?.trim();
      const base = configured || `${req.protocol}://${req.get("host")}`;
      res.set(REVIEW_NOINDEX_HEADERS).json({
        url: reviewLinkUrl(base, minted.token),
        token: minted.token,
        from: minted.payload.from,
        to: minted.payload.to,
        store: minted.payload.store ?? null,
        exp: minted.payload.exp,
        expiresAt: new Date(minted.payload.exp * 1000).toISOString(),
      });
    } catch (error) {
      if (error instanceof ReviewLinkDisabledError) {
        return res.status(503).json({ error: error.message });
      }
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/review/:token", (req, res) => {
    const token = String(req.params.token || "");
    const secret = reviewLinkSecret();
    if (!secret) {
      return sendReviewHtml(res, 503, renderReviewMessage(
        "Weekly review unavailable",
        "Weekly review links are disabled. Set REVIEW_LINK_SECRET.",
      ));
    }
    try {
      const payload = verifyReviewToken(token, secret);
      const dealerships = storage.getDealerships();
      const posts = storage.getPosts(payload.store != null ? { dealershipId: payload.store } : undefined)
        .filter((post) => postInReviewWindow(post, payload));
      return sendReviewHtml(res, 200, renderReviewPage({ payload, token, posts, dealerships }));
    } catch (error) {
      if (error instanceof ReviewLinkExpiredError) {
        return sendReviewHtml(res, 401, renderReviewMessage("Link expired", error.message));
      }
      return sendReviewHtml(res, 401, renderReviewMessage("Invalid link", "This review link is not valid."));
    }
  });

  app.post("/api/review/:token/approve", (req, res) => {
    const token = String(req.params.token || "");
    const origin = req.get("origin");
    if (origin && origin !== `${req.protocol}://${req.get("host")}`) {
      return sendReviewHtml(res, 403, renderReviewMessage("Not allowed", "Cross-site approval was refused."));
    }
    const secret = reviewLinkSecret();
    if (!secret) {
      return sendReviewHtml(res, 503, renderReviewMessage(
        "Weekly review unavailable",
        "Weekly review links are disabled. Set REVIEW_LINK_SECRET.",
      ));
    }
    try {
      const payload = verifyReviewToken(token, secret);
      const dealerships = storage.getDealerships();
      const scoped = storage.getPosts(payload.store != null ? { dealershipId: payload.store } : undefined)
        .filter((post) => postInReviewWindow(post, payload));
      const results = runWeeklyApproval({
        requestedIds: scoped.map((post) => post.id),
        scope: payload,
        approvedBy: WEEKLY_REVIEW_ACTOR,
      });
      const summary = summarizeBatchResults(results);
      const posts = storage.getPosts(payload.store != null ? { dealershipId: payload.store } : undefined)
        .filter((post) => postInReviewWindow(post, payload));
      return sendReviewHtml(res, 200, renderReviewPage({ payload, token, posts, dealerships, summary }));
    } catch (error) {
      if (error instanceof ReviewLinkExpiredError) {
        return sendReviewHtml(res, 401, renderReviewMessage("Link expired", error.message));
      }
      if (error instanceof ReviewLinkInvalidError) {
        return sendReviewHtml(res, 401, renderReviewMessage("Invalid link", error.message));
      }
      const message = error instanceof Error ? error.message : "Approve failed";
      return sendReviewHtml(res, 500, renderReviewMessage("Approve failed", message));
    }
  });

  app.post("/api/posts/batch-approve", (req, res) => {
    if (!requireAdmin(req, res)) return;
    let parsed: ReturnType<typeof parseBatchApproveBody>;
    try {
      parsed = parseBatchApproveBody(req.body);
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
    const storeId = parsed.scope?.store ?? parsed.store;
    if (storeId != null && !storage.getDealership(storeId)) {
      return res.status(400).json({ error: "Unknown store" });
    }
    const requestedIds = parsed.ids ?? storage.getPosts()
      .filter((post) => parsed.scope && postInReviewWindow(post, parsed.scope))
      .map((post) => post.id);
    try {
      const results = runWeeklyApproval({
        requestedIds,
        scope: parsed.scope,
        store: parsed.store,
        approvedBy: actorName(req, typeof req.body?.approvedBy === "string" ? req.body.approvedBy : undefined),
      });
      const summary = summarizeBatchResults(results);
      res.json({ results, approved: summary.approved, skipped: summary.skipped });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Batch approve failed" });
    }
  });

  app.get("/api/queue/coverage", (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.set(REVIEW_NOINDEX_HEADERS).json(queueCoverage(storage.getPosts(), storage.getDealerships()));
  });

  app.get("/api/activity", (req, res) => {
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    const activity = storage.getActivityLog(limit).filter((row) => row.dealershipId == null || dashboardCanSeeDealership(req, row.dealershipId));
    res.json(activity);
  });

  // ---- Dashboard Stats ----
  app.get("/api/dashboard", (req, res) => {
    const dealerships = storage.getDealerships().filter((dealer) => dashboardCanSeeDealership(req, dealer.id));
    const allowed = new Set(dealerships.map((dealer) => dealer.id));
    const recentActivity = storage.getActivityLog(10).filter((row) => row.dealershipId == null || allowed.has(row.dealershipId));
    const allPosts = storage.getPosts().filter((post) => allowed.has(post.dealershipId));
    const stats = {
      total: allPosts.length,
      draft: allPosts.filter((post) => post.status === "draft").length,
      queued: allPosts.filter((post) => post.status === "queued").length,
      scheduled: allPosts.filter((post) => post.status === "scheduled").length,
      published: allPosts.filter((post) => post.status === "published").length,
    };

    // Posts per dealership
    const perDealership = dealerships.map(d => ({
      ...d,
      postCount: allPosts.filter(p => p.dealershipId === d.id).length,
      scheduledCount: allPosts.filter(p => p.dealershipId === d.id && p.status === "scheduled").length,
      draftCount: allPosts.filter(p => p.dealershipId === d.id && p.status === "draft").length,
    }));

    res.json({
      stats,
      dealerships: perDealership,
      recentActivity,
    });
  });
}
