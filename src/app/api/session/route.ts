// 發匿名 session cookie 給自家網頁用。只接受白名單 Origin/Referer（CSRF 輔助）＋限流；
// 真正的放行依據是伺服器簽章的 cookie，不是 Origin。
import { originAllowed, rateLimit } from "@/lib/api-guard";
import { SESSION_COOKIE, issueSessionToken, parseSessionToken, readCookie, sessionCookieHeader } from "@/lib/session";

export const runtime = "nodejs"; // 依賴 node:crypto

export async function POST(request: Request) {
  if (!originAllowed(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const limited = rateLimit(request);
  if (limited) return limited;
  // 已有有效 cookie（例如重新整理頁面）就沿用原 session id 只續期，不換新身分；
  // 只有簽章有效的 id 會被沿用，偽造或過期的 cookie 一律換新。
  const existing = parseSessionToken(readCookie(request, SESSION_COOKIE));
  const token = issueSessionToken(undefined, existing);
  if (!token) {
    return Response.json({ error: "Session not configured" }, { status: 503 });
  }
  return Response.json(
    { ok: true },
    { headers: { "Set-Cookie": sessionCookieHeader(token), "Cache-Control": "no-store" } }
  );
}
