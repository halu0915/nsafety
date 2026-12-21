// 前端呼叫受保護 API：先拿 session cookie（HttpOnly，前端讀不到值），401 時重拿一次再試。
// single-flight：同時多個請求共用同一次取 session；失敗不快取，下次可重試。
let ready = false;
let inflight: Promise<boolean> | null = null;

function refreshSession(): Promise<boolean> {
  if (!inflight) {
    inflight = fetch("/api/session", { method: "POST", credentials: "same-origin" })
      .then((r) => (ready = r.ok))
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
