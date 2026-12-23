// ── Inspection History Store (in-memory MVP) ──
// 每筆紀錄綁定擁有者（api-guard 的 getPrincipal），只能讀自己的。

export interface InspectionRecord {
  id: string;
  timestamp: string;
  photoCount: number;
  totalViolations: number;
  avgRiskScore: number;
  highRisk: number;
  mediumRisk: number;
  lowRisk: number;
  summary: string;
}

const records: { owner: string; record: InspectionRecord }[] = [];

export function saveInspection(owner: string, record: InspectionRecord) {
  records.unshift({ owner, record });
  if (records.length > 100) records.pop();
}

export function getHistory(owner: string): InspectionRecord[] {
  return records.filter((r) => r.owner === owner).map((r) => r.record);
}
