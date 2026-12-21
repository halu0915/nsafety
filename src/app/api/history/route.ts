import { getHistory, saveInspection, type InspectionRecord } from "@/lib/inspection-store";
import { getPrincipal, rateLimit } from "@/lib/api-guard";

// 驗證（API key 或伺服器簽章 session）＋限流；紀錄依呼叫者歸屬，只能讀寫自己的。
// NOTE: inspection-store 是 module-level in-memory，serverless cold start 會清空。
// 真正持久化需把 saveInspection / getHistory 換成 Vercel KV / Postgres / Blob。

const unauthorized = () => Response.json({ error: "Unauthorized" }, { status: 401 });

export async function GET(request: Request) {
  const owner = getPrincipal(request);
  if (!owner) return unauthorized();
  const limited = rateLimit(request);
  if (limited) return limited;
  return Response.json({ records: getHistory(owner) });
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export async function POST(request: Request) {
  const owner = getPrincipal(request);
  if (!owner) return unauthorized();
  const limited = rateLimit(request);
  if (limited) return limited;
  let body: Partial<InspectionRecord>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return Response.json({ error: "Invalid body" }, { status: 400 });
  }
  // 只收已知欄位，避免覆寫 id/timestamp 或塞任意資料
  saveInspection(owner, {
    id: `INS-${Date.now()}`,
    timestamp: new Date().toISOString(),
    photoCount: num(body.photoCount),
    totalViolations: num(body.totalViolations),
    avgRiskScore: num(body.avgRiskScore),
    highRisk: num(body.highRisk),
    mediumRisk: num(body.mediumRisk),
    lowRisk: num(body.lowRisk),
    summary: typeof body.summary === "string" ? body.summary.slice(0, 2000) : "",
  });
  return Response.json({ success: true });
}
