// 前端呼叫受保護 API：先拿 session cookie（HttpOnly，前端讀不到值），401 時重拿一次再試。
let pending: Promise<void> | null = null;

function ensureSession(force = false): Promise<void> {
  if (!pending || force) {
    pending = fetch("/api/session", { method: "POST", credentials: "same-origin" }).then(() => undefined);
  }
  return pending;
}

export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  await ensureSession();
  const res = await fetch(input, { ...init, credentials: "same-origin" });
  if (res.status !== 401) return res;
  await ensureSession(true);
  return fetch(input, { ...init, credentials: "same-origin" });
}
