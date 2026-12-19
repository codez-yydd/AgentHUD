import type { AuditRecord, UsageCount } from "../usageEvidence";
import { tokenFingerprint } from "./remoteScope";

// Newest first. Never retain a device list, credentials or an error body.
export type AuditSample = {
  source: string;
  from: number;
  to: number;
  at: number;
  expected: UsageCount;
  actual: UsageCount | null;
};

const limit = 100;
const key = (identity: string) => "agenthud.audit-history.v1." + tokenFingerprint(identity);
const validTime = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15;
const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0;

function count(value: UsageCount | null) {
  return value && validCount(value.tokens) && validCount(value.requests)
    ? { tokens: value.tokens, requests: value.requests } : null;
}

function normalize(row: AuditSample): AuditSample | null {
  if (!row || typeof row.source !== "string" || !/^[a-z0-9_-]{0,64}$/.test(row.source) ||
      !validTime(row.from) || !validTime(row.to) || row.from >= row.to || !validTime(row.at)) return null;
  const expected = count(row.expected);
  const actual = count(row.actual);
  if (!expected || (!actual && row.actual !== null)) return null;
  return { source: row.source, from: row.from, to: row.to, at: row.at, expected, actual };
}

export function readAuditHistory(identity: string): AuditSample[] {
  try {
    const data = JSON.parse(window.sessionStorage.getItem(key(identity)) ?? "[]");
    if (Array.isArray(data)) return data.slice(0, limit).map(normalize).filter((r): r is AuditSample => !!r);
  } catch { /* A damaged or unavailable session store must not block checks. */ }
  return [];
}

export function saveAuditHistory(identity: string, rows: AuditSample[]) {
  try {
    if (rows.length) window.sessionStorage.setItem(key(identity), JSON.stringify(rows.slice(0, limit)));
    else window.sessionStorage.removeItem(key(identity));
  } catch { /* Keep the current view usable without storage. */ }
}

export function appendAudit(history: AuditSample[], source: string, from: number, to: number,
  expected: UsageCount, record: AuditRecord) {
  if (record.result !== "error" && record.result.cachedAt != null) return history;
  const sample = normalize({ source, from, to, expected, at: record.checkedAt,
    actual: record.result === "error" ? null : record.result.actual });
  return sample ? [sample, ...history].slice(0, limit) : history;
}

const delta = ({ actual, expected }: AuditSample) => actual && ({
  tokens: actual.tokens - expected.tokens, requests: actual.requests - expected.requests,
});

export function compareAudits(history: AuditSample[]) {
  const last = new Map<string, AuditSample>();
  return history.slice().reverse().map(row => {
    const scope = JSON.stringify([row.source, row.from, row.to]);
    const previous = last.get(scope);
    last.set(scope, row);
    const before = previous && delta(previous);
    const after = delta(row);
    const matched = after && !after.tokens && !after.requests;
    const recovered = !!(matched && previous && (!before || before.tokens || before.requests));
    // Compare absolute magnitudes independently: opposite signs can hide a gap.
    const trend = (field: keyof UsageCount): "stable" | "narrower" | "wider" | null => {
      if (!before || !after) return null;
      const change = Math.abs(after[field]) - Math.abs(before[field]);
      return change === 0 ? "stable" : change < 0 ? "narrower" : "wider";
    };
    return { row, previous, before, after, recovered, matched,
      tokens: trend("tokens"), requests: trend("requests") };
  }).reverse();
}

export type AuditEntry = ReturnType<typeof compareAudits>[number];

export function auditStats(entries: AuditEntry[]) {
  let mismatches = 0, errors = 0, recovered = 0;
  for (const entry of entries) {
    if (!entry.after) errors++;
    else if (!entry.matched) mismatches++;
    if (entry.recovered) recovered++;
  }
  const issues = mismatches + errors;
  const rate = entries.length ? Math.round(issues * 1000 / entries.length) / 10 : 0;
  return { total: entries.length, mismatches, errors, recovered, issues, rate };
}

export function analyzeAudits(entries: AuditEntry[]) {
  const groups = new Map<string, AuditEntry[]>();
  const series = new Map<string, AuditEntry[]>();
  for (const entry of entries) {
    const { source, from, to } = entry.row;
    if (source) {
      if (!groups.has(source)) groups.set(source, []);
      groups.get(source)!.push(entry);
    }
    const key = JSON.stringify([source, from, to]);
    if (!series.has(key)) series.set(key, []);
    series.get(key)!.push(entry);
  }
  const ranking = Array.from(groups, ([source, checks]) => ({ source, ...auditStats(checks) }))
    .sort((a, b) => b.issues - a.issues || b.rate - a.rate || a.source.localeCompare(b.source));
  // Only compare points with identical boundaries. Preserve failures as gaps.
  const trends = Array.from(series, ([key, points]) => ({ key, points: points.reverse() }))
    .filter(group => group.points.length > 1);
  return { ranking, trends };
}
