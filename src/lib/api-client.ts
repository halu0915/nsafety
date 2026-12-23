// 前端呼叫受保護 API：先拿 session cookie（HttpOnly，前端讀不到值），401 時重拿一次再試。
// single-flight：同時多個請求共用同一次取 session；失敗不快取，下次可重試。
// 新 session 需附 Turnstile token（已有有效 cookie 時伺服器只續期、不看 token）。
import { getTurnstileToken } from "@/lib/turnstile-client";

let ready = false;
let inflight: Promise<boolean> | null = null;

function refreshSession(): Promise<boolean> {
  if (!inflight) {
    inflight = (async () => {
      // 先試續期（有有效 cookie 就不必跳人機驗證）；403 再取 Turnstile token 重送
      const renew = await fetch("/api/session", { method: "POST", credentials: "same-origin" });
      if (renew.ok || renew.status !== 403) return renew.ok;
      const turnstileToken = await getTurnstileToken();
      if (!turnstileToken) return false;
      const r = await fetch("/api/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnstileToken }),
      });
      return r.ok;
    })()
      .then((ok) => (ready = ok))
      .catch(() => (ready = false))
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

const sessionUnavailable = () =>
  Response.json({ error: "Session unavailable" }, { status: 503 });

export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  // 發證失敗（503/429/斷線）就不打業務 API；下次呼叫會重新嘗試發證
  if (!ready && !(await refreshSession())) return sessionUnavailable();
  const res = await fetch(input, { ...init, credentials: "same-origin" });
  if (res.status !== 401) return res;
  ready = false;
  // 取不到 session（429/503/斷線）就直接回原本的 401，不再重打目標 API
  if (!(await refreshSession())) return res;
  return fetch(input, { ...init, credentials: "same-origin" });
}
