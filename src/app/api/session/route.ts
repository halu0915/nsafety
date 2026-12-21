// 發匿名 session cookie 給自家網頁用。白名單 Origin/Referer（CSRF 輔助）＋限流；
// 新 session 必須通過 Cloudflare Turnstile 人機驗證（伺服器端 siteverify）。
// 已持有簽章有效 session 的瀏覽器（重新整理）只續期、沿用原 id，不必重驗。
import { getClientIp, originAllowed, rateLimit } from "@/lib/api-guard";
import { verifyTurnstile } from "@/lib/turnstile";
import { SESSION_COOKIE, issueSessionToken, parseSession, readCookie, sessionCookieHeader } from "@/lib/session";

export const runtime = "nodejs"; // 依賴 node:crypto

export async function POST(request: Request) {
  if (!originAllowed(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const limited = rateLimit(request);
  if (limited) return limited;
  // 已有有效 cookie（例如重新整理頁面）就沿用原 session id 只續期，不換新身分；
  // 只有簽章有效的 id 會被沿用，偽造或過期的 cookie 一律換新。
  // 超過總期限（首次發證 + 30 天）的 cookie 會被 parseSession 拒絕 → 需重過 Turnstile、拿新 id。
  const existing = parseSession(readCookie(request, SESSION_COOKIE));
  if (!existing) {
    let body: { turnstileToken?: unknown } = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const verdict = await verifyTurnstile(body?.turnstileToken, getClientIp(request));
    if (verdict === "unconfigured") {
      return Response.json({ error: "Verification not configured" }, { status: 503 });
    }
    if (verdict !== "ok") {
      return Response.json({ error: "Human verification failed" }, { status: 403 });
    }
  }
  const token = issueSessionToken(undefined, existing);
  if (!token) {
    return Response.json({ error: "Session not configured" }, { status: 503 });
  }
  return Response.json(
    { ok: true },
    { headers: { "Set-Cookie": sessionCookieHeader(token), "Cache-Control": "no-store" } }
  );
}
