/**
 * 伺服器端簽發的匿名 session token（HMAC-SHA256 簽章，放 HttpOnly cookie）。
 * 取代「Origin 在白名單就放行」：Origin 由用戶端自己送，curl 加一行就能偽造。
 *
 * 格式：v1.<expUnixSec>.<nonce>.<sig>，sig = HMAC(secret, "v1.<exp>.<nonce>")
 * 金鑰：NSAFETY_SESSION_SECRET（Vercel env，至少 32 字元；未設時一律驗證失敗＝fail closed）。
 * 換金鑰即讓所有既有 session 失效。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// __Host- 前綴：瀏覽器強制 Secure、Path=/、不可帶 Domain，防子網域覆寫
export const SESSION_COOKIE = "__Host-nsafety_session";
export const SESSION_TTL_SEC = 2 * 60 * 60;

function getSecret(): string | null {
  const s = process.env.NSAFETY_SESSION_SECRET;
  return s && s.length >= 32 ? s : null;
}

function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/**
 * 簽發 token。帶 sessionId（必須是已驗證過的既有 id）時沿用原身分只續期；否則產生新 id。
 */
export function issueSessionToken(
  nowSec = Math.floor(Date.now() / 1000),
  sessionId?: string | null
): string | null {
  const secret = getSecret();
  if (!secret) return null;
  const sid = sessionId && /^[A-Za-z0-9_-]{16,64}$/.test(sessionId) ? sessionId : randomBytes(16).toString("base64url");
  const payload = `v1.${nowSec + SESSION_TTL_SEC}.${sid}`;
  return `${payload}.${sign(secret, payload)}`;
}

/** 驗證成功回傳 session id（nonce），失敗回 null。 */
export function parseSessionToken(
  token: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000)
): string | null {
  const secret = getSecret();
  if (!secret || !token || token.length > 256) return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1" || !parts[2]) return null;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || exp <= nowSec) return null;
  const expected = Buffer.from(sign(secret, parts.slice(0, 3).join(".")));
  const given = Buffer.from(parts[3]!);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return parts[2];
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
