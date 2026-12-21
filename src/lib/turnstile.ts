/**
 * Cloudflare Turnstile 伺服器端驗證（人機驗證，擋腳本刷 session／OpenRouter 費用）。
 * 金鑰：TURNSTILE_SECRET_KEY（伺服器端環境變數）。未設 → "unconfigured"（呼叫端回 503，fail closed）。
 * siteverify 連不上、逾時、回應異常一律視為失敗，不放行。
 */
export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type TurnstileResult = "ok" | "failed" | "unconfigured";

export async function verifyTurnstile(token: unknown, remoteIp?: string): Promise<TurnstileResult> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return "unconfigured";
  // Cloudflare 規定 token 最長 2048 字元
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) return "failed";
  const form = new URLSearchParams({ secret, response: token });
  if (remoteIp && remoteIp !== "unknown") form.set("remoteip", remoteIp);
  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return "failed";
    const data = (await res.json()) as { success?: unknown };
    return data && data.success === true ? "ok" : "failed";
  } catch {
    return "failed";
  }
}
