import { afterEach, beforeEach, test } from "node:test";
import * as assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "crypto";
import { accessOwnerEmail, setAccessCertFetcher } from "../server/access-jwt";
import { clearDashboardAuthState, requireDashboardPassword } from "../server/dashboard-auth";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-123";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ORIGINAL_ENV = { ...process.env };

function sign(claims: Record<string, unknown>, key = privateKey, kid = "k1") {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = enc({ alg: "RS256", kid, typ: "JWT" });
  const body = enc(claims);
  const s = createSign("RSA-SHA256");
  s.update(`${head}.${body}`);
  return `${head}.${body}.${s.sign(key).toString("base64url")}`;
}
const now = Math.floor(Date.now() / 1000);
const good = { aud: [AUD], email: "lance@thecoopbrla.com", iss: `https://${TEAM}`, exp: now + 600, nbf: now - 10 };

beforeEach(() => {
  process.env.CF_ACCESS_TEAM_DOMAIN = TEAM;
  process.env.CF_ACCESS_AUD = AUD;
  delete process.env.CF_ACCESS_OWNER_EMAILS;
  setAccessCertFetcher(async (url) => {
    assert.equal(url, `https://${TEAM}/cdn-cgi/access/certs`);
    return { keys: [{ ...(publicKey.export({ format: "jwk" }) as any), kid: "k1", alg: "RS256" }] };
  });
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in ORIGINAL_ENV)) delete process.env[k];
  Object.assign(process.env, ORIGINAL_ENV);
  clearDashboardAuthState();
});

test("valid owner token is accepted", async () => {
  assert.equal(await accessOwnerEmail(sign(good)), "lance@thecoopbrla.com");
});

test("wrong aud, issuer, email, expiry, signature or kid are rejected", async () => {
  assert.equal(await accessOwnerEmail(sign({ ...good, aud: ["other"] })), null);
  assert.equal(await accessOwnerEmail(sign({ ...good, iss: "https://evil.cloudflareaccess.com" })), null);
  assert.equal(await accessOwnerEmail(sign({ ...good, email: "manager@example.com" })), null);
  assert.equal(await accessOwnerEmail(sign({ ...good, exp: now - 3600 })), null);
  assert.equal(await accessOwnerEmail(sign(good, other.privateKey)), null);
  assert.equal(await accessOwnerEmail(sign(good, privateKey, "nope")), null);
  assert.equal(await accessOwnerEmail("not.a.jwt"), null);
});

test("disabled when env is not set", async () => {
  delete process.env.CF_ACCESS_AUD;
  assert.equal(await accessOwnerEmail(sign(good)), null);
});

function fakeReq(headers: Record<string, string>) {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return {
    path: "/api/posts",
    headers: lower,
    body: {},
    ip: "1.2.3.4",
    socket: {},
    get: (n: string) => lower[n.toLowerCase()],
  } as any;
}
function fakeRes() {
  const r: any = { code: 200, body: null };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  return r;
}

test("middleware: Access cookie stands in for the PIN; a sent PIN still wins", async () => {
  process.env.ENGINE_DASHBOARD_PASSWORD = "admin-secret";
  clearDashboardAuthState();
  let passed = false;
  const req = fakeReq({ cookie: `a=b; CF_Authorization=${sign(good)}` });
  await requireDashboardPassword(req, fakeRes(), () => { passed = true; });
  assert.equal(passed, true);
  assert.deepEqual(req.dashboardUser, { name: "lance@thecoopbrla.com", dealershipIds: null });

  passed = false;
  const res = fakeRes();
  await requireDashboardPassword(fakeReq({ "x-dashboard-password": "wrong", cookie: `CF_Authorization=${sign(good)}` }), res, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(res.code, 401);

  passed = false;
  const res2 = fakeRes();
  await requireDashboardPassword(fakeReq({ "cf-access-jwt-assertion": sign({ ...good, email: "x@y.com" }) }), res2, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(res2.code, 401);
});
