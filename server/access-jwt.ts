import type { Request } from "express";
import { createPublicKey, createVerify, type KeyObject } from "crypto";

/**
 * Cloudflare Access single sign-on for the owner.
 *
 * When postengine.thecoopbrla.com sits behind Cloudflare Access, Access signs a JWT and sends it as the
 * Cf-Access-Jwt-Assertion header (on paths it guards) and the CF_Authorization cookie (host-wide).
 * A valid token for an owner email stands in for the dashboard password. Managers keep their PINs,
 * and bots keep X-Dashboard-Password and X-Cron-Secret, because nothing else changes.
 *
 * Off unless both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD are set.
 */
export const CF_ACCESS_TEAM_DOMAIN_ENV = "CF_ACCESS_TEAM_DOMAIN"; // e.g. thecoopbrla.cloudflareaccess.com
export const CF_ACCESS_AUD_ENV = "CF_ACCESS_AUD"; // Access app AUD tag(s), comma-separated
export const CF_ACCESS_OWNER_EMAILS_ENV = "CF_ACCESS_OWNER_EMAILS"; // default lance@thecoopbrla.com
const DEFAULT_OWNER_EMAILS = ["lance@thecoopbrla.com"];
const CERT_TTL_MS = 60 * 60 * 1000;
const CLOCK_SKEW_S = 60;

type Jwk = { kid: string; kty: string; n?: string; e?: string; alg?: string };
let certCache: { team: string; at: number; keys: Map<string, KeyObject> } | null = null;
let fetchCerts: (url: string) => Promise<{ keys: Jwk[] }> = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Access certs ${res.status}`);
  return (await res.json()) as { keys: Jwk[] };
};

/** Tests only. */
export function setAccessCertFetcher(fn: typeof fetchCerts) {
  fetchCerts = fn;
  certCache = null;
}

export function accessConfig() {
  const team = (process.env[CF_ACCESS_TEAM_DOMAIN_ENV] || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const auds = (process.env[CF_ACCESS_AUD_ENV] || "").split(",").map((s) => s.trim()).filter(Boolean);
  const owners = (process.env[CF_ACCESS_OWNER_EMAILS_ENV] || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return { team, auds, owners: owners.length ? owners : DEFAULT_OWNER_EMAILS, enabled: Boolean(team && auds.length) };
}

function b64urlJson(part: string): any {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

async function keyFor(team: string, kid: string): Promise<KeyObject | null> {
  const fresh = certCache && certCache.team === team && Date.now() - certCache.at < CERT_TTL_MS;
  if (!fresh || !certCache!.keys.has(kid)) {
    const body = await fetchCerts(`https://${team}/cdn-cgi/access/certs`);
    const keys = new Map<string, KeyObject>();
    for (const jwk of body.keys || []) {
      if (jwk.kty !== "RSA" || !jwk.kid) continue;
      keys.set(jwk.kid, createPublicKey({ key: jwk as any, format: "jwk" }));
    }
    certCache = { team, at: Date.now(), keys };
  }
  return certCache!.keys.get(kid) || null;
}

function cookieValue(req: Request, name: string): string {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}

export function readAccessToken(req: Request): string {
  return (req.get("cf-access-jwt-assertion") || cookieValue(req, "CF_Authorization") || "").trim();
}

/** Returns the owner email for a valid Access token, otherwise null. Never throws. */
export async function accessOwnerEmail(token: string, now = Date.now()): Promise<string | null> {
  const cfg = accessConfig();
  if (!cfg.enabled || !token) return null;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = b64urlJson(parts[0]);
    const claims = b64urlJson(parts[1]);
    if (header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const key = await keyFor(cfg.team, header.kid);
    if (!key) return null;
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${parts[0]}.${parts[1]}`);
    if (!verifier.verify(key, Buffer.from(parts[2], "base64url"))) return null;
    const nowS = Math.floor(now / 1000);
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < nowS) return null;
    if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_S > nowS) return null;
    if (claims.iss !== `https://${cfg.team}`) return null;
    const aud: string[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.some((a) => cfg.auds.includes(a))) return null;
    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : "";
    return cfg.owners.includes(email) ? email : null;
  } catch {
    return null;
  }
}

export async function accessOwnerForRequest(req: Request): Promise<string | null> {
  return accessOwnerEmail(readAccessToken(req));
}
