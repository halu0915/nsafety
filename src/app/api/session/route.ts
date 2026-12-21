// 發匿名 session cookie 給自家網頁用。只接受白名單 Origin/Referer（CSRF 輔助）＋限流；
// 真正的放行依據是伺服器簽章的 cookie，不是 Origin。
import { originAllowed, rateLimit } from "@/lib/api-guard";
import { issueSessionToken, sessionCookieHeader } from "@/lib/session";

export const runtime = "nodejs"; // 依賴 node:crypto

export async function POST(request: Request) {
  if (!originAllowed(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const limited = rateLimit(request);
  if (limited) return limited;
  const token = issueSessionToken();
  if (!token) {
    return Response.json({ error: "Session not configured" }, { status: 503 });
  }
  return Response.json(
    { ok: true },
    { headers: { "Set-Cookie": sessionCookieHeader(token), "Cache-Control": "no-store" } }
  );
}
