// Regression tests: API auth must not trust a client-supplied Origin header alone.
// Transpiles the real source and runs it in a VM (same approach as safety-search.test.mjs).
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import ts from "typescript";

const src = (p) => new URL(`../src/${p}`, import.meta.url);
const SECRET = "test-secret-".padEnd(48, "x");
const API_KEY = "test-api-key-0123456789";
const ORIGIN = "https://safety.nplusstar.ai";

function load(file, imports, env) {
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    module: { exports },
    require: (id) => {
      if (id in imports) return imports[id];
      throw new Error("unexpected import " + id);
    },
    process: { env },
    Response, Request, URL, Buffer, Number, Math, Date, Map, String, Set, JSON, Object, Array,
  });
  return exports;
}

function setup(env = { NSAFETY_SESSION_SECRET: SECRET, NSAFETY_API_KEY: API_KEY }) {
  const session = load(src("lib/session.ts"), { "node:crypto": crypto }, env);
  const guard = load(src("lib/api-guard.ts"), { "node:crypto": crypto, "@/lib/session": session }, env);
  const route = load(src("app/api/session/route.ts"), { "@/lib/api-guard": guard, "@/lib/session": session }, env);
  return { session, guard, route };
}

let ipSeq = 0;
const req = (headers = {}, url = "https://safety.nplusstar.ai/api/history", method = "GET") =>
  new Request(url, { method, headers: { "x-forwarded-for": `10.9.0.${++ipSeq}`, ...headers } });

test("Origin header alone is rejected (the reported bypass)", () => {
  const { guard } = setup();
  assert.equal(guard.requireAuth(req({ origin: ORIGIN })).status, 401);
  assert.equal(guard.requireAuth(req({ referer: ORIGIN + "/history" })).status, 401);
  assert.equal(guard.requireAuth(req()).status, 401);
});

test("forged, tampered and expired session tokens are rejected", () => {
  const { guard, session } = setup();
  const now = Math.floor(Date.now() / 1000);
  const good = session.issueSessionToken();
  const [v, exp, nonce, sig] = good.split(".");
  const forged = `v1.${now + 3600}.abc.${sig}`;
  const tampered = `${v}.${Number(exp) + 999}.${nonce}.${sig}`;
  const otherKey = crypto.createHmac("sha256", "y".repeat(48)).update(`v1.${now + 3600}.n`).digest("base64url");
  const expired = session.issueSessionToken(now - 2 * 86400);
  for (const t of [forged, tampered, `v1.${now + 3600}.n.${otherKey}`, expired, "garbage", "v1.x.y.z"]) {
    assert.equal(session.verifySessionToken(t), false, t);
    assert.equal(guard.requireAuth(req({ origin: ORIGIN, cookie: `__Host-nsafety_session=${t}` })).status, 401);
  }
});

test("valid server-issued session + allowed Origin passes; session from wrong Origin fails (CSRF)", () => {
  const { guard, session } = setup();
  const t = session.issueSessionToken();
  assert.equal(guard.requireAuth(req({ origin: ORIGIN, cookie: `a=1; __Host-nsafety_session=${t}` })), null);
  assert.equal(guard.requireAuth(req({ origin: "https://evil.example", cookie: `__Host-nsafety_session=${t}` })).status, 401);
});

test("x-api-key still works; wrong key rejected", () => {
  const { guard } = setup();
  assert.equal(guard.requireAuth(req({ "x-api-key": API_KEY })), null);
  assert.equal(guard.requireAuth(req({ "x-api-key": API_KEY + "x" })).status, 401);
  assert.equal(guard.requireAuth(req({ "x-api-key": "" })).status, 401);
});

test("fail closed when NSAFETY_SESSION_SECRET is missing or short", () => {
  for (const env of [{}, { NSAFETY_SESSION_SECRET: "short" }]) {
    const { session, guard } = setup(env);
    assert.equal(session.issueSessionToken(), null);
    assert.equal(guard.requireAuth(req({ origin: ORIGIN, cookie: "__Host-nsafety_session=v1.9999999999.n.s" })).status, 401);
  }
});

test("/api/session issues HttpOnly cookie only to allowed Origin", async () => {
  const { route, session } = setup();
  const url = "https://safety.nplusstar.ai/api/session";
  const bad = await route.POST(req({ origin: "https://evil.example" }, url, "POST"));
  assert.equal(bad.status, 401);
  const ok = await route.POST(req({ origin: ORIGIN }, url, "POST"));
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
  const token = cookie.split(";")[0].split("=")[1];
  assert.equal(session.verifySessionToken(token), true);
  const unconfigured = setup({}).route;
  assert.equal((await unconfigured.POST(req({ origin: ORIGIN }, url, "POST"))).status, 503);
});

test("CSRF aid: bad Origin is not rescued by good Referer; same-origin GET via Sec-Fetch-Site", () => {
  const { guard, session } = setup();
  const c = `__Host-nsafety_session=${session.issueSessionToken()}`;
  assert.equal(guard.requireAuth(req({ origin: "https://evil.example", referer: ORIGIN + "/", cookie: c })).status, 401);
  assert.equal(guard.requireAuth(req({ "sec-fetch-site": "same-origin", cookie: c })), null);
  assert.equal(guard.requireAuth(req({ "sec-fetch-site": "cross-site", cookie: c })).status, 401);
  // Sec-Fetch-Site alone (no session) still rejected
  assert.equal(guard.requireAuth(req({ "sec-fetch-site": "same-origin" })).status, 401);
});

// ── Data ownership on /api/history (Hermes P1) ──
function setupHistory() {
  const env = { NSAFETY_SESSION_SECRET: SECRET, NSAFETY_API_KEY: API_KEY };
  const { session, guard } = setup(env);
  const store = load(src("lib/inspection-store.ts"), {}, env);
  const route = load(src("app/api/history/route.ts"), { "@/lib/inspection-store": store, "@/lib/api-guard": guard }, env);
  return { session, route };
}
const HIST = "https://safety.nplusstar.ai/api/history";
const post = (headers, body) =>
  new Request(HIST, { method: "POST", headers: { "x-forwarded-for": `10.8.0.${++ipSeq}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("history: anonymous rejected, owner sees own records, other session sees none", async () => {
  const { session, route } = setupHistory();
  const a = { origin: ORIGIN, cookie: `__Host-nsafety_session=${session.issueSessionToken()}` };
  const b = { origin: ORIGIN, cookie: `__Host-nsafety_session=${session.issueSessionToken()}` };
  assert.equal((await route.GET(req({ origin: ORIGIN }, HIST))).status, 401);
  assert.equal((await route.POST(post({ origin: ORIGIN }, { summary: "x" }))).status, 401);
  assert.equal((await route.POST(post(a, { summary: "A-secret", totalViolations: 2, id: "forged" }))).status, 200);
  const ra = await (await route.GET(req(a, HIST))).json();
  assert.equal(ra.records.length, 1);
  assert.equal(ra.records[0].summary, "A-secret");
  assert.notEqual(ra.records[0].id, "forged");
  const rb = await (await route.GET(req(b, HIST))).json();
  assert.deepEqual(rb.records, []);
  const rk = await (await route.GET(req({ "x-api-key": API_KEY }, HIST))).json();
  assert.deepEqual(rk.records, []);
  assert.equal((await route.POST(new Request(HIST, { method: "POST", headers: { ...a, "x-forwarded-for": "10.7.0.1" }, body: "{bad" }))).status, 400);
});

// ── Frontend apiFetch session handling (Hermes P2) ──
function loadClient(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(String(url));
    return handler(String(url), init, calls);
  };
  const code = ts.transpileModule(fs.readFileSync(src("lib/api-client.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, module: { exports }, fetch, Response, Promise, JSON });
  return { apiFetch: exports.apiFetch, calls };
}
const ok = () => new Response("{}", { status: 200 });

test("apiFetch: expired session -> one refresh then success", async () => {
  let n = 0;
  const { apiFetch, calls } = loadClient((u) => (u === "/api/session" ? ok() : ++n === 1 ? new Response("", { status: 401 }) : ok()));
  assert.equal((await apiFetch("/api/history")).status, 200);
  assert.deepEqual(calls, ["/api/session", "/api/history", "/api/session", "/api/history"]);
});

test("apiFetch: session 503 -> business API not called", async () => {
  const { apiFetch, calls } = loadClient((u) => (u === "/api/session" ? new Response("", { status: 503 }) : ok()));
  assert.equal((await apiFetch("/api/history")).status, 503);
  assert.deepEqual(calls, ["/api/session"]);
});

test("apiFetch: network failure is not cached; next call retries and succeeds", async () => {
  let first = true;
  const { apiFetch, calls } = loadClient((u) => {
    if (u === "/api/session") {
      if (first) { first = false; throw new TypeError("network"); }
      return ok();
    }
    return ok();
  });
  assert.equal((await apiFetch("/api/history")).status, 503);
  assert.equal((await apiFetch("/api/history")).status, 200);
  assert.deepEqual(calls, ["/api/session", "/api/session", "/api/history"]);
});

test("apiFetch: concurrent calls share one session request", async () => {
  const { apiFetch, calls } = loadClient(() => ok());
  await Promise.all([apiFetch("/a"), apiFetch("/b"), apiFetch("/c")]);
  assert.equal(calls.filter((c) => c === "/api/session").length, 1);
});

test("page reload: /api/session keeps the same identity, owner still sees own records", async () => {
  const env = { NSAFETY_SESSION_SECRET: SECRET, NSAFETY_API_KEY: API_KEY };
  const { session, guard, route: sessRoute } = setup(env);
  const store = load(src("lib/inspection-store.ts"), {}, env);
  const hist = load(src("app/api/history/route.ts"), { "@/lib/inspection-store": store, "@/lib/api-guard": guard }, env);
  const SURL = "https://safety.nplusstar.ai/api/session";
  const tokenOf = (res) => res.headers.get("set-cookie").split(";")[0].split("=")[1];

  const t1 = tokenOf(await sessRoute.POST(req({ origin: ORIGIN }, SURL, "POST")));
  const c1 = { origin: ORIGIN, cookie: `__Host-nsafety_session=${t1}` };
  assert.equal((await hist.POST(post(c1, { summary: "mine" }))).status, 200);

  // reload: page calls /api/session again with the existing cookie
  const t2 = tokenOf(await sessRoute.POST(req(c1, SURL, "POST")));
  assert.equal(t2.split(".")[2], t1.split(".")[2], "session id must be kept");
  const r = await (await hist.GET(req({ origin: ORIGIN, cookie: `__Host-nsafety_session=${t2}` }, HIST))).json();
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0].summary, "mine");

  // forged / expired cookie must NOT carry its id over
  const expired = session.issueSessionToken(Math.floor(Date.now() / 1000) - 86400, t1.split(".")[2]);
  const forged = `v1.9999999999.${t1.split(".")[2]}.AAAA`;
  for (const bad of [expired, forged]) {
    const t3 = tokenOf(await sessRoute.POST(req({ origin: ORIGIN, cookie: `__Host-nsafety_session=${bad}` }, SURL, "POST")));
    assert.notEqual(t3.split(".")[2], t1.split(".")[2]);
  }
});
