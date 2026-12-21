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

// siteverify stub (no network). Mode is switched per test.
let siteverifyMode = "normal"; // normal | down | http500
const siteverifyCalls = [];
async function siteverifyFetch(url, init) {
  siteverifyCalls.push({ url: String(url), body: String(init?.body) });
  if (siteverifyMode === "down") throw new TypeError("fetch failed");
  if (siteverifyMode === "http500") return new Response("oops", { status: 500 });
  const token = new URLSearchParams(String(init.body)).get("response");
  return Response.json({ success: token === "good-token" });
}

// Controllable clock for the code under test (Date.now only).
let fakeNowMs = null;
class TestDate extends Date {
  static now() { return fakeNowMs ?? Date.now(); }
}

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
    fetch: siteverifyFetch, AbortSignal, URLSearchParams,
    Response, Request, URL, Buffer, Number, Math, Date: TestDate, Map, String, Set, JSON, Object, Array,
  });
  return exports;
}

const TS_SECRET = "0x-test-turnstile-secret";
function setup(env = { NSAFETY_SESSION_SECRET: SECRET, NSAFETY_API_KEY: API_KEY, TURNSTILE_SECRET_KEY: TS_SECRET }) {
  const session = load(src("lib/session.ts"), { "node:crypto": crypto }, env);
  const guard = load(src("lib/api-guard.ts"), { "node:crypto": crypto, "@/lib/session": session }, env);
  const turnstile = load(src("lib/turnstile.ts"), {}, env);
  const route = load(src("app/api/session/route.ts"), { "@/lib/api-guard": guard, "@/lib/session": session, "@/lib/turnstile": turnstile }, env);
  return { session, guard, route };
}

let ipSeq = 0;
const SESSION_URL = "https://safety.nplusstar.ai/api/session";
const sessReq = (headers = {}, body) =>
  new Request(SESSION_URL, {
    method: "POST",
    headers: { "x-forwarded-for": `10.6.0.${++ipSeq}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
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
  const [v, iat, exp, sid, sig] = good.split(".");
  const forged = `v2.${iat}.${now + 3600}.abcdefghijklmnopqr.${sig}`;
  const tampered = `${v}.${iat}.${Number(exp) + 999}.${sid}.${sig}`;
  const otherPayload = `v2.${now}.${now + 3600}.abcdefghijklmnopqr`;
  const otherKey = crypto.createHmac("sha256", "y".repeat(48)).update(otherPayload).digest("base64url");
  const expired = session.issueSessionToken(now - 2 * 86400);
  for (const t of [forged, tampered, `${otherPayload}.${otherKey}`, expired, "garbage", "v2.x.y.z.w"]) {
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
  const ok = await route.POST(sessReq({ origin: ORIGIN }, { turnstileToken: "good-token" }));
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
  const token = cookie.split(";")[0].split("=")[1];
  assert.equal(session.verifySessionToken(token), true);
  const unconfigured = setup({}).route;
  assert.equal((await unconfigured.POST(sessReq({ origin: ORIGIN }, { turnstileToken: "good-token" }))).status, 503);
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
let turnstileClientToken = "tok";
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
  const require = (id) => {
    if (id === "@/lib/turnstile-client") return { getTurnstileToken: async () => turnstileClientToken };
    throw new Error("unexpected import " + id);
  };
  vm.runInNewContext(code, { exports, module: { exports }, require, fetch, Response, Promise, JSON });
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
  const env = { NSAFETY_SESSION_SECRET: SECRET, NSAFETY_API_KEY: API_KEY, TURNSTILE_SECRET_KEY: TS_SECRET };
  const { session, guard, route: sessRoute } = setup(env);
  const store = load(src("lib/inspection-store.ts"), {}, env);
  const hist = load(src("app/api/history/route.ts"), { "@/lib/inspection-store": store, "@/lib/api-guard": guard }, env);
  const SURL = "https://safety.nplusstar.ai/api/session";
  const tokenOf = (res) => res.headers.get("set-cookie").split(";")[0].split("=")[1];

  const t1 = tokenOf(await sessRoute.POST(sessReq({ origin: ORIGIN }, { turnstileToken: "good-token" })));
  const c1 = { origin: ORIGIN, cookie: `__Host-nsafety_session=${t1}` };
  assert.equal((await hist.POST(post(c1, { summary: "mine" }))).status, 200);

  // reload: page calls /api/session again with the existing cookie
  const t2 = tokenOf(await sessRoute.POST(req(c1, SURL, "POST")));
  assert.equal(t2.split(".")[3], t1.split(".")[3], "session id must be kept");
  const r = await (await hist.GET(req({ origin: ORIGIN, cookie: `__Host-nsafety_session=${t2}` }, HIST))).json();
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0].summary, "mine");

  // forged / expired cookie must NOT carry its id over
  const nowS = Math.floor(Date.now() / 1000);
  const expired = session.issueSessionToken(nowS - 86400, { sid: t1.split(".")[3], iat: nowS - 86400 });
  const forged = `v2.${nowS}.9999999999.${t1.split(".")[3]}.AAAA`;
  for (const bad of [expired, forged]) {
    const t3 = tokenOf(await sessRoute.POST(sessReq({ origin: ORIGIN, cookie: `__Host-nsafety_session=${bad}` }, { turnstileToken: "good-token" })));
    assert.notEqual(t3.split(".")[3], t1.split(".")[3]);
  }
});

// ── Turnstile human verification before issuing a NEW session (Gemini P0) ──
test("turnstile: missing token -> 403, siteverify not called", async () => {
  const { route } = setup();
  siteverifyMode = "normal";
  const before = siteverifyCalls.length;
  for (const body of [undefined, {}, { turnstileToken: "" }, { turnstileToken: 123 }, "{bad json"]) {
    const res = await route.POST(sessReq({ origin: ORIGIN }, body));
    assert.equal(res.status, 403, JSON.stringify(body));
    assert.equal(res.headers.get("set-cookie"), null);
  }
  assert.equal(siteverifyCalls.length, before);
});

test("turnstile: siteverify says invalid -> 403, no session", async () => {
  const { route } = setup();
  siteverifyMode = "normal";
  const res = await route.POST(sessReq({ origin: ORIGIN }, { turnstileToken: "bad-token" }));
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("set-cookie"), null);
  const last = siteverifyCalls.at(-1);
  assert.equal(last.url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
  const p = new URLSearchParams(last.body);
  assert.equal(p.get("secret"), TS_SECRET);
  assert.equal(p.get("response"), "bad-token");
});

test("turnstile: siteverify unreachable or HTTP error -> 403 (fail closed)", async () => {
  const { route } = setup();
  for (const mode of ["down", "http500"]) {
    siteverifyMode = mode;
    const res = await route.POST(sessReq({ origin: ORIGIN }, { turnstileToken: "good-token" }));
    assert.equal(res.status, 403, mode);
    assert.equal(res.headers.get("set-cookie"), null);
  }
  siteverifyMode = "normal";
});

test("turnstile: valid token -> session issued", async () => {
  const { route, session } = setup();
  siteverifyMode = "normal";
  const res = await route.POST(sessReq({ origin: ORIGIN }, { turnstileToken: "good-token" }));
  assert.equal(res.status, 200);
  const token = res.headers.get("set-cookie").split(";")[0].split("=")[1];
  assert.equal(session.verifySessionToken(token), true);
});

test("turnstile: secret not configured -> 503 even with token (fail closed)", async () => {
  const { route } = setup({ NSAFETY_SESSION_SECRET: SECRET });
  siteverifyMode = "normal";
  const res = await route.POST(sessReq({ origin: ORIGIN }, { turnstileToken: "good-token" }));
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("set-cookie"), null);
});

test("turnstile: valid existing session renews without a new challenge", async () => {
  const { route, session } = setup();
  siteverifyMode = "down"; // would fail if called
  const t = session.issueSessionToken();
  const res = await route.POST(sessReq({ origin: ORIGIN, cookie: `__Host-nsafety_session=${t}` }));
  assert.equal(res.status, 200);
  siteverifyMode = "normal";
});

test("apiFetch: no cookie -> renew 403 -> Turnstile token -> session -> API", async () => {
  turnstileClientToken = "tok";
  let sessionCalls = 0;
  const bodies = [];
  const { apiFetch, calls } = loadClient((u, init) => {
    if (u === "/api/session") {
      sessionCalls++;
      bodies.push(init?.body ?? null);
      return sessionCalls === 1 ? new Response("", { status: 403 }) : ok();
    }
    return ok();
  });
  assert.equal((await apiFetch("/api/history")).status, 200);
  assert.deepEqual(calls, ["/api/session", "/api/session", "/api/history"]);
  assert.equal(bodies[0], null);
  assert.equal(JSON.parse(bodies[1]).turnstileToken, "tok");
});

test("apiFetch: Turnstile unavailable -> business API not called", async () => {
  turnstileClientToken = null;
  const { apiFetch, calls } = loadClient((u) => (u === "/api/session" ? new Response("", { status: 403 }) : ok()));
  assert.equal((await apiFetch("/api/history")).status, 503);
  assert.deepEqual(calls, ["/api/session"]);
  turnstileClientToken = "tok";
});

// ── Hermes v4 suggestions ──
test("renewal repeated several times keeps the same session id", async () => {
  const { route, session } = setup();
  siteverifyMode = "down"; // renewal must never need siteverify
  let t = session.issueSessionToken();
  const sid = t.split(".")[3];
  for (let i = 0; i < 4; i++) {
    const res = await route.POST(sessReq({ origin: ORIGIN, cookie: `__Host-nsafety_session=${t}` }));
    assert.equal(res.status, 200);
    t = res.headers.get("set-cookie").split(";")[0].split("=")[1];
    assert.equal(t.split(".")[3], sid, `round ${i}`);
  }
  siteverifyMode = "normal";
});

test("invalid or expired cookie without Turnstile token -> 403, no cookie", async () => {
  const { route, session } = setup();
  siteverifyMode = "normal";
  const expired = session.issueSessionToken(Math.floor(Date.now() / 1000) - 86400);
  for (const bad of [expired, "v2.1.9999999999.abcdefghijklmnop.AAAA", "garbage"]) {
    const res = await route.POST(sessReq({ origin: ORIGIN, cookie: `__Host-nsafety_session=${bad}` }));
    assert.equal(res.status, 403, bad);
    assert.equal(res.headers.get("set-cookie"), null);
  }
});

// Frontend Turnstile loader in a fake DOM
function loadTurnstileClient() {
  const scripts = [];
  const window = {};
  const el = () => ({ style: {}, remove() {} });
  const document = {
    createElement: (tag) => {
      const e = el();
      if (tag === "script") scripts.push(e);
      return e;
    },
    head: { appendChild() {} },
    body: { appendChild() {} },
  };
  const code = ts.transpileModule(fs.readFileSync(src("lib/turnstile-client.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, module: { exports }, window, document, setTimeout, clearTimeout, Date, Math, Promise,
    process: { env: { NEXT_PUBLIC_TURNSTILE_SITE_KEY: "1x00000000000000000000AA" } },
  });
  const fakeApi = { render: (_box, opts) => { setTimeout(() => opts.callback("tok-ok"), 1); return "w1"; }, remove() {} };
  return { getTurnstileToken: exports.getTurnstileToken, scripts, window, fakeApi };
}

test("turnstile client: script load that never finishes times out, next call retries", async () => {
  const c = loadTurnstileClient();
  const t0 = Date.now();
  assert.equal(await c.getTurnstileToken(30), null);
  assert.ok(Date.now() - t0 < 1000, "deadline must include script loading");
  assert.equal(c.scripts.length, 1);
  const p = c.getTurnstileToken(1000);
  assert.equal(c.scripts.length, 2, "retry must load the script again");
  c.window.turnstile = c.fakeApi;
  c.scripts[1].onload();
  assert.equal(await p, "tok-ok");
});

test("turnstile client: script load error is not cached, next call succeeds", async () => {
  const c = loadTurnstileClient();
  const p1 = c.getTurnstileToken(1000);
  c.scripts[0].onerror();
  assert.equal(await p1, null);
  const p2 = c.getTurnstileToken(1000);
  assert.equal(c.scripts.length, 2);
  c.window.turnstile = c.fakeApi;
  c.scripts[1].onload();
  assert.equal(await p2, "tok-ok");
});

// ── 30-day absolute session lifetime (issued_at) ──
const DAY = 86400;
const sidOf = (t) => t.split(".")[3];
const iatOf = (t) => Number(t.split(".")[1]);
const cookieOf = (res) => res.headers.get("set-cookie")?.split(";")[0].split("=")[1] ?? null;

test("30-day cap: renewals keep issued_at; day 29 renew OK; day 31 needs Turnstile and gets a new id", async () => {
  const { route } = setup();
  siteverifyMode = "normal";
  const T0 = Date.now();
  try {
    fakeNowMs = T0;
    let t = cookieOf(await route.POST(sessReq({ origin: ORIGIN }, { turnstileToken: "good-token" })));
    const sid = sidOf(t);
    const iat = iatOf(t);
    // browser keeps renewing every 90 minutes (TTL is 2h)
    const step = 90 * 60 * 1000;
    while (fakeNowMs + step <= T0 + 29 * DAY * 1000) {
      fakeNowMs += step;
      const res = await route.POST(sessReq({ origin: ORIGIN, cookie: `__Host-nsafety_session=${t}` }));
      assert.equal(res.status, 200);
      t = cookieOf(res);
      assert.equal(sidOf(t), sid);
      assert.equal(iatOf(t), iat, "issued_at must not move on renewal");
    }
    // day 29: still renewable
    assert.ok(fakeNowMs >= T0 + 28.9 * DAY * 1000);
    // keep renewing up to the cap; exp must never pass iat + 30d
    while (fakeNowMs + step < T0 + 31 * DAY * 1000) {
      fakeNowMs += step;
      const res = await route.POST(sessReq({ origin: ORIGIN, cookie: `__Host-nsafety_session=${t}` }));
      if (res.status !== 200) break;
      t = cookieOf(res);
      assert.ok(Number(t.split(".")[2]) <= iat + 30 * DAY);
    }
    // day 31: renewal without Turnstile is refused, no cookie
    fakeNowMs = T0 + 31 * DAY * 1000;
    const refused = await route.POST(sessReq({ origin: ORIGIN, cookie: `__Host-nsafety_session=${t}` }));
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.get("set-cookie"), null);
    // with Turnstile: brand new identity
    const fresh = cookieOf(await route.POST(sessReq({ origin: ORIGIN, cookie: `__Host-nsafety_session=${t}` }, { turnstileToken: "good-token" })));
    assert.notEqual(sidOf(fresh), sid);
    assert.equal(iatOf(fresh), Math.floor(fakeNowMs / 1000));
  } finally {
    fakeNowMs = null;
  }
});

test("30-day cap: parse rejects issued_at older than 30 days even with valid exp window", () => {
  const { session } = setup();
  const now = Math.floor(Date.now() / 1000);
  // last renewal 1h before the cap
  const t = session.issueSessionToken(now - DAY / 24, { sid: "abcdefghijklmnopqr", iat: now - 30 * DAY + 1800 });
  assert.ok(t);
  assert.ok(Number(t.split(".")[2]) <= now + 1800, "exp capped at iat + 30d");
  assert.equal(session.parseSession(t, now + 1700)?.sid, "abcdefghijklmnopqr");
  assert.equal(session.parseSession(t, now + 1800), null);
  // issuing a renewal past the cap is refused
  assert.equal(session.issueSessionToken(now, { sid: "abcdefghijklmnopqr", iat: now - 31 * DAY }), null);
});

test("tampering issued_at breaks the signature", () => {
  const { session } = setup();
  const t = session.issueSessionToken();
  const [v, iat, exp, sid, sig] = t.split(".");
  for (const newIat of [Number(iat) + 1, Number(iat) + 20 * DAY, Number(iat) - 1]) {
    assert.equal(session.parseSession(`${v}.${newIat}.${exp}.${sid}.${sig}`), null, String(newIat));
  }
  assert.ok(session.parseSession(t));
});

test("legacy v1 token (no issued_at) is invalid, even if correctly signed", async () => {
  const { session, guard, route } = setup();
  const now = Math.floor(Date.now() / 1000);
  const payload = `v1.${now + 3600}.abcdefghijklmnopqr`;
  const v1 = `${payload}.${crypto.createHmac("sha256", SECRET).update(payload).digest("base64url")}`;
  assert.equal(session.parseSession(v1), null);
  assert.equal(guard.requireAuth(req({ origin: ORIGIN, cookie: `__Host-nsafety_session=${v1}` })).status, 401);
  const res = await route.POST(sessReq({ origin: ORIGIN, cookie: `__Host-nsafety_session=${v1}` }));
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("set-cookie"), null);
});
