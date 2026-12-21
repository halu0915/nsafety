/**
 * 伺服器端簽發的匿名 session token（HMAC-SHA256 簽章，放 HttpOnly cookie）。
 * 取代「Origin 在白名單就放行」：Origin 由用戶端自己送，curl 加一行就能偽造。
 *
 * 格式：v2.<iat>.<exp>.<sid>.<sig>，sig = HMAC(secret, "v2.<iat>.<exp>.<sid>")
 *  - iat：第一次發證時間，續期沿用不改；超過 iat + 30 天即失效，須重過 Turnstile 拿新身分
 *  - exp：本次有效期限（最多 2 小時，且不超過 iat + 30 天）
 *  - 舊格式 v1（無 iat）一律視為無效，前端會重新取得
 * 金鑰：NSAFETY_SESSION_SECRET（Vercel env，至少 32 字元；未設時一律驗證失敗＝fail closed）。
 * 換金鑰即讓所有既有 session 失效。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// __Host- 前綴：瀏覽器強制 Secure、Path=/、不可帶 Domain，防子網域覆寫
export const SESSION_COOKIE = "__Host-nsafety_session";
export const SESSION_TTL_SEC = 2 * 60 * 60;
export const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;

export interface SessionInfo {
  sid: string;
  iat: number;
}

function getSecret(): string | null {
  const s = process.env.NSAFETY_SESSION_SECRET;
  return s && s.length >= 32 ? s : null;
}

function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/**
 * 簽發 token。帶 existing（必須是 parseSession 驗證過的）時沿用原 id 與 iat 只續期；
 * 否則產生新 id、iat = now。existing 已超過總期限時回 null（呼叫端須重新驗證）。
 */
export function issueSessionToken(
  nowSec = Math.floor(Date.now() / 1000),
  existing?: SessionInfo | null
): string | null {
  const secret = getSecret();
  if (!secret) return null;
  const sid = existing ? existing.sid : randomBytes(16).toString("base64url");
  const iat = existing ? existing.iat : nowSec;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(sid) || !Number.isInteger(iat) || iat > nowSec) return null;
  const exp = Math.min(nowSec + SESSION_TTL_SEC, iat + SESSION_MAX_AGE_SEC);
  if (exp <= nowSec) return null;
  const payload = `v2.${iat}.${exp}.${sid}`;
  return `${payload}.${sign(secret, payload)}`;
}

/** 驗證成功回傳 { sid, iat }，失敗（含舊 v1 格式、過期、超過總期限）回 null。 */
export function parseSession(
  token: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000)
): SessionInfo | null {
  const secret = getSecret();
  if (!secret || !token || token.length > 256) return null;
  const parts = token.split(".");
  if (parts.length !== 5 || parts[0] !== "v2" || !parts[3]) return null;
  const iat = Number(parts[1]);
  const exp = Number(parts[2]);
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) return null;
  if (exp <= nowSec || iat + SESSION_MAX_AGE_SEC <= nowSec || iat > nowSec) return null;
  const expected = Buffer.from(sign(secret, parts.slice(0, 4).join(".")));
  const given = Buffer.from(parts[4]!);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return { sid: parts[3], iat };
}

/** 驗證成功回傳 session id，失敗回 null。 */
export function parseSessionToken(
  token: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000)
): string | null {
  return parseSession(token, nowSec)?.sid ?? null;
}

export function verifySessionToken(
  token: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  return parseSessionToken(token, nowSec) !== null;
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_SEC}`;
}
