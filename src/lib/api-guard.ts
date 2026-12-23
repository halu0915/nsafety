/**
 * 共用 API 防護：auth、rate limit、SSRF、MIME/size 驗證
 * 所有對外 AI endpoint 都應使用，避免被陌生人燒帳單。
 */

// ── Auth ───────────────────────────────────────────────────────────

import { createHash, timingSafeEqual } from "node:crypto";
import { SESSION_COOKIE, parseSessionToken, readCookie } from "@/lib/session";

/**
 * 驗證請求：以下任一條件通過即 authorize：
 *  (1) 伺服器簽發的 session cookie 有效（見 /api/session）且 Origin/Referer 在白名單
 *      → 自家網站的瀏覽器 fetch。Origin 只當 CSRF 輔助，單獨帶 Origin 不再放行。
 *  (2) x-api-key header 匹配 NSAFETY_API_KEY → 直接 API 使用者（curl / 合作夥伴）
 *
 * 兩個都不符 → 401。
 *
 * 設定方式（Vercel env）：
 *  - NSAFETY_SESSION_SECRET（32+ 字元隨機值；未設時 session 一律無效）
 *  - NSAFETY_API_KEY（16+ 字元；選用）
 *  - NSAFETY_ALLOWED_ORIGINS (逗號分隔，預設 "https://safety.nplusstar.ai")
 */
function getAllowedOrigins(): string[] {
  const env = process.env.NSAFETY_ALLOWED_ORIGINS;
  if (env) return env.split(",").map((s) => s.trim()).filter(Boolean);
  // 預設只放正式 production domain；本機 dev 走 same-origin 測試請另設 env
  return ["https://safety.nplusstar.ai"];
}

export function originAllowed(req: Request): boolean {
  const allowed = getAllowedOrigins();
  // 僅作 CSRF 輔助（瀏覽器無法偽造這些標頭；curl 可以，所以不能單獨當認證）
  const origin = req.headers.get("origin");
  if (origin) return allowed.includes(origin); // 有 Origin 就以它為準，不合法即拒
  // 同源 GET 瀏覽器不送 Origin；Sec-Fetch-Site 不受 Referrer-Policy 影響
  if (req.headers.get("sec-fetch-site") === "same-origin") return true;
  // 回退到 referer
  const referer = req.headers.get("referer");
  if (referer) {
    try {
      const u = new URL(referer);
      if (allowed.includes(`${u.protocol}//${u.host}`)) return true;
    } catch {}
  }
  return false;
}

function apiKeyValid(req: Request): boolean {
  const expected = process.env.NSAFETY_API_KEY;
  if (!expected || expected.length < 16) return false;
  const provided = req.headers.get("x-api-key");
  if (!provided) return false;
  // 比對雜湊，長度不同也不會提早返回
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * 回傳呼叫者身分（資料歸屬用）：API key 使用者為 "apikey"，瀏覽器為 "s:<session id>"；
 * 未通過驗證回 null。
 */
export function getPrincipal(req: Request): string | null {
  if (apiKeyValid(req)) return "apikey";
  if (!originAllowed(req)) return null;
  const sid = parseSessionToken(readCookie(req, SESSION_COOKIE));
  return sid ? `s:${sid}` : null;
}

export function requireAuth(req: Request): Response | null {
  if (getPrincipal(req)) return null;
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}

// ── Rate Limit (in-memory, best-effort) ────────────────────────────
// 注意：serverless 跨 instance 不共享，這是 best-effort 防 burst。
// 真要嚴謹防護要接 Upstash Redis。

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 10; // 10 req / 60s / IP

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

export function getClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim();
  const realIp = req.headers.get("x-real-ip");
  if (realIp) return realIp;
  return "unknown";
}

export function rateLimit(req: Request): Response | null {
  const ip = getClientIp(req);
  const now = Date.now();
  const bucket = buckets.get(ip);

  if (!bucket || bucket.resetAt < now) {
    buckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return null;
  }

  if (bucket.count >= RATE_LIMIT_MAX) {
    const retryAfter = Math.ceil((bucket.resetAt - now) / 1000);
    return Response.json(
      { error: `Rate limit exceeded. Try again in ${retryAfter}s.` },
      {
        status: 429,
        headers: { "Retry-After": String(retryAfter) },
      }
    );
  }

  bucket.count++;
  return null;
}

// ── Image upload validation ────────────────────────────────────────

const ALLOWED_IMAGE_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024; // 10MB

export function validateImageFile(file: File): Response | null {
  if (!ALLOWED_IMAGE_MIME.has(file.type)) {
    return Response.json(
      {
        error: `Unsupported image type: ${file.type}. Allowed: ${[...ALLOWED_IMAGE_MIME].join(", ")}`,
      },
      { status: 415 }
    );
  }
  if (file.size > MAX_IMAGE_SIZE_BYTES) {
    return Response.json(
      {
        error: `Image too large: ${(file.size / 1024 / 1024).toFixed(1)}MB (max 10MB)`,
      },
      { status: 413 }
    );
  }
  return null;
}

// ── SSRF protection on image URL ───────────────────────────────────
// 拒絕 file://、localhost、private/link-local IP、.internal/.local 等

const BLOCKED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "169.254.169.254", // AWS / GCP metadata
]);

function isPrivateIPv4(host: string): boolean {
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [parseInt(m[1]!, 10), parseInt(m[2]!, 10)];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 127) return true;
  return false;
}

export function validateImageUrl(url: string): Response | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Response.json({ error: "Invalid imageUrl" }, { status: 400 });
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    return Response.json(
      { error: "imageUrl must use http or https protocol" },
      { status: 400 }
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(host)) {
    return Response.json({ error: "imageUrl points to a blocked host" }, { status: 400 });
  }
  if (host.endsWith(".internal") || host.endsWith(".local") || host.endsWith(".localhost")) {
    return Response.json({ error: "imageUrl points to an internal host" }, { status: 400 });
  }
  if (isPrivateIPv4(host)) {
    return Response.json({ error: "imageUrl points to a private IP" }, { status: 400 });
  }
  return null;
}

// ── Convenience: combined gate ─────────────────────────────────────
/**
 * 一次跑：auth → rate limit。失敗回 Response，成功回 null。
 * Image 驗證另外個別呼叫（因為要看是 file 或 url）。
 */
export function gate(req: Request): Response | null {
  return requireAuth(req) || rateLimit(req);
}
