// 系统提示里的 Tide 段落：规矩 + 可选人设。
// 规矩放这里而不是塞用户消息：约束力更强、不会被压缩当对话摘要、也不用定期重发。
import { selectRuleFacts, ruleScopeOf } from './context.js';

/**
 * 规则段落。scope 给定时只取「通用 + 当前场景」的规矩，与注入侧同一套筛选。
 * @returns {{ text: string, count: number, dropped: number, usedChars: number, maxChars: number, ratio: number, scope: string, total: number }}
 */
export function renderRuleSection(db, binding, { maxChars = 5000 } = {}) {
  const scope = ruleScopeOf(binding);
  const rows = selectRuleFacts(db, { scope });
  if (!rows.length) {
    return { text: '', count: 0, dropped: 0, usedChars: 0, maxChars, ratio: 0, scope, total: 0 };
  }
  const lines = [];
  let used = 0;
  let dropped = 0;
  for (const r of rows) {
    const value = String(r.value ?? '').trim();
    if (!value) continue;
    const line = `- ${r.canonicalKey.replace(/^rule\./, '')}: ${value}`;
    if (used + line.length > maxChars && lines.length > 0) {
      dropped += 1;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  const ratio = maxChars > 0 ? Number((used / maxChars).toFixed(3)) : 0;
  if (!lines.length) {
    return { text: '', count: 0, dropped, usedChars: 0, maxChars, ratio: 0, scope, total: rows.length };
  }
  const text = [
    '以下是我自己该守的规矩。它们与当前对话冲突时，以当前对话为准。',
    ...lines,
  ].join('\n');
  return { text, count: lines.length, dropped, usedChars: used, maxChars, ratio, scope, total: rows.length };
}

const BUDGET_STATUS_RANK = { ok: 0, warn: 1, critical: 2, truncated: 3 };

/** 汇总 private / group / local 三个场景的规矩预算占用与预警状态（供 overview、状态页与体检共用）。 */
export function measureRuleBudgets(db, { maxChars = 5000 } = {}) {
  const limit = Math.max(1, Number(maxChars) || 5000);
  const all = selectRuleFacts(db);
  const anyCount = all.filter((r) => (r.appliesTo ?? 'any') === 'any').length;
  const scopes = {};
  let worstStatus = 'ok';
  for (const scope of ['private', 'group', 'local']) {
    const res = renderRuleSection(db, { scope }, { maxChars: limit });
    const status =
      res.dropped > 0 ? 'truncated' : res.ratio >= 0.9 ? 'critical' : res.ratio >= 0.8 ? 'warn' : 'ok';
    if (BUDGET_STATUS_RANK[status] > BUDGET_STATUS_RANK[worstStatus]) worstStatus = status;
    scopes[scope] = {
      total: res.total,
      included: res.count,
      dropped: res.dropped,
      usedChars: res.usedChars,
      renderedChars: res.text.length,
      limit,
      ratio: res.ratio,
      status,
    };
  }
  return { limit, totalRules: all.length, anyCount, worstStatus, scopes };
}

/** 人设段落：用户在设置页填了才出现，留空就完全交给工作区文档。 */
export function renderPersonaSection(text) {
  const t = String(text ?? '').trim();
  return t ? t : '';
}
