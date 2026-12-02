import { createHash, randomBytes } from "crypto";
import type { Request, Response, NextFunction } from "express";
import { storage } from "./storage";

export const BOT_SCOPES = [
  "queue:read",
  "posts:review",
  "posts:publish",
  "cadence:write",
  "drafts:write",
] as const;

export type BotScope = (typeof BOT_SCOPES)[number];

export const DEFAULT_BOT_SCOPES: Record<"posty" | "daisy", BotScope[]> = {
  posty: ["queue:read", "posts:review", "posts:publish", "cadence:write"],
  daisy: ["queue:read", "drafts:write"],
};

const SCOPE_SET = new Set<string>(BOT_SCOPES);

export type BotPrincipal = {
  id: number;
  name: string;
  scopes: BotScope[];
};

declare global {
  namespace Express {
    interface Request {
      botToken?: BotPrincipal;
    }
  }
}

export type BotTokenPublic = {
  id: number;
  name: string;
  scopes: BotScope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

const REDACTED = "[redacted]";
const SECRET_KEY = /token|authorization|password|secret|^pin$/i;

export function isBotScope(value: string): value is BotScope {
  return SCOPE_SET.has(value);
}

export function parseBotName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const name = input.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,40}$/.test(name)) return null;
  return name;
}

export function parseScopeList(input: unknown): BotScope[] | null {
  const raw = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(",")
      : null;
  if (!raw || raw.length === 0) return null;
  const scopes: BotScope[] = [];
  for (const item of raw) {
    if (typeof item !== "string" && typeof item !== "number") return null;
    const value = String(item).trim();
    if (!isBotScope(value)) return null;
    if (!scopes.includes(value)) scopes.push(value);
  }
  return scopes.length > 0 ? scopes : null;
}

export function parseStoredScopes(raw: string): BotScope[] {
  try {
    const parsed = JSON.parse(raw);
    const scopes = parseScopeList(parsed);
    return scopes ?? [];
  } catch {
    return [];
  }
}

export function hashBotToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateBotToken(): string {
  return `pe_${randomBytes(32).toString("base64url")}`;
}

export function hasApprovalRecord(post: { approvedAt?: string | null; approvedBy?: string | null }): boolean {
  return Boolean(post.approvedAt?.trim() && post.approvedBy?.trim());
}

export function postLockedForDraftEdit(post: {
  status: string;
  approvedAt?: string | null;
  approvedBy?: string | null;
}): boolean {
  if (post.status === "approved" || post.status === "published") return true;
  return hasApprovalRecord(post);
}

export function toPublicBotToken(row: {
  id: number;
  name: string;
  scopes: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}): BotTokenPublic {
  return {
    id: row.id,
    name: row.name,
    scopes: parseStoredScopes(row.scopes),
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
  };
}

export function readBearerToken(req: Request): string | null {
  const header = req.get("authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token || null;
}

/** Looks up an unrevoked token by hash and stamps last_used_at. Never logs the token. */
export function authenticateBotToken(token: string): BotPrincipal | null {
  const row = storage.findActiveBotTokenByHash(hashBotToken(token));
  if (!row) return null;
  storage.touchBotToken(row.id);
  return { id: row.id, name: row.name, scopes: parseStoredScopes(row.scopes) };
}

export function requestActor(req: { botToken?: { name: string } | null }): string {
  return req.botToken?.name || "admin";
}

function uniqueScopes(scopes: BotScope[]): BotScope[] {
  const seen = new Set<BotScope>();
  const out: BotScope[] = [];
  for (const scope of scopes) {
    if (seen.has(scope)) continue;
    seen.add(scope);
    out.push(scope);
  }
  return out;
}

export function scopesForPostPatch(body: Record<string, unknown>): BotScope[] {
  const keys = Object.keys(body);
  const scopes: BotScope[] = [];
  if (Object.prototype.hasOwnProperty.call(body, "scheduledFor")) scopes.push("posts:review");
  if (body.hold === true) scopes.push("posts:review");
  const status = body.status;
  if (status === "rejected") scopes.push("posts:review");
  const draftKeys = keys.filter((key) => {
    if (key === "scheduledFor" || key === "hold" || key === "reason") return false;
    if (key === "status" && status === "rejected") return false;
    return true;
  });
  if (draftKeys.length > 0) scopes.push("drafts:write");
  if (scopes.length === 0) scopes.push("drafts:write");
  return uniqueScopes(scopes);
}

/** null means the bot token is not allowed to call this route. */
export function requiredBotScopes(req: Request): BotScope[] | null {
  const path = req.path;
  const method = req.method.toUpperCase();

  if (path.startsWith("/api/admin/")) return null;

  if (method === "GET" && (
    path === "/api/posts"
    || path === "/api/posts/stats"
    || path === "/api/posts/preview-due"
    || path === "/api/posts/queue"
    || /^\/api\/posts\/\d+$/.test(path)
    || path === "/api/cadence"
    || path === "/api/dealerships"
    || /^\/api\/dealerships\/\d+$/.test(path)
    || path === "/api/dashboard"
    || path === "/api/caption-brief"
    || path === "/api/activity"
  )) {
    return ["queue:read"];
  }

  if (method === "PATCH" && /^\/api\/cadence\/\d+$/.test(path)) return ["cadence:write"];

  if (method === "POST" && (path === "/api/posts" || path === "/api/media/upload")) return ["drafts:write"];

  if (method === "POST" && (
    /^\/api\/posts\/\d+\/approve$/.test(path)
    || /^\/api\/posts\/\d+\/reject$/.test(path)
    || path === "/api/posts/bulk-approve"
    || /^\/api\/posts\/\d+\/hold$/.test(path)
    || /^\/api\/posts\/\d+\/release-hold$/.test(path)
  )) {
    return ["posts:review"];
  }

  if (method === "POST" && (path === "/api/posts/approve-publish" || /^\/api\/posts\/\d+\/publish$/.test(path))) {
    return ["posts:publish"];
  }

  if (method === "PATCH" && /^\/api\/posts\/\d+$/.test(path)) {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : {};
    return scopesForPostPatch(body);
  }

  return null;
}

export function enforceBotScopes(req: Request, res: Response, next: NextFunction) {
  if (!req.botToken) return next();
  const required = requiredBotScopes(req);
  if (!required) {
    return res.status(403).json({ error: "Forbidden" });
  }
  const missing = required.filter((scope) => !req.botToken?.scopes.includes(scope));
  if (missing.length > 0) {
    return res.status(403).json({ error: "Forbidden", scope: missing[0] });
  }
  return next();
}

export function redactForLog(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactForLog(item));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) out[key] = REDACTED;
    else out[key] = redactForLog(child);
  }
  return out;
}
