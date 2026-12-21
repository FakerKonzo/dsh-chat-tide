// 时间戳归一与上下界钳制：防止模型幻觉出的未来日期或损坏时间戳污染排序与冲突裁决。

export const MAX_FUTURE_SKEW_MS = 10 * 60_000;
export const MAX_EVENT_PAST_MS = 366 * 86_400_000;
export const MIN_FACT_TIMESTAMP_MS = Date.UTC(2000, 0, 1);

const SECONDS_THRESHOLD = 1e11;

/**
 * 把原始时间值归一为正整数毫秒时间戳；无法解析或 <= 0 返回 null。
 * 小于 1e11 的正数按 Unix 秒换算为毫秒（2001-2286 年间的秒级时间戳都落在这个区间）。
 */
export function normalizeTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  let num;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) {
      num = Number(s);
    } else {
      const parsed = Date.parse(s);
      num = Number.isFinite(parsed) ? parsed : NaN;
    }
  } else {
    return null;
  }
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = num < SECONDS_THRESHOLD ? num * 1000 : num;
  return Math.round(ms);
}

/**
 * 钳制 occurredAt：
 * - 上界：observedAt + 10 分钟（保留少量时钟偏差容忍，超界一律回退到 observedAt）
 * - 下界：事件（kind='event'）为 observedAt - 366 天；事实（kind='fact'）为 2000-01-01
 * - 非法值 / <= 0：按 allowNull 决定返回 null 或回退到 observedAt
 */
export function clampOccurredAt(raw, { observedAt = Date.now(), kind = 'event', allowNull = false, onClamped = null } = {}) {
  const ref = normalizeTimestampMs(observedAt) ?? Date.now();
  if (raw === null || raw === undefined || raw === '') {
    return allowNull ? null : ref;
  }
  const ms = normalizeTimestampMs(raw);
  if (ms === null) {
    const fallback = allowNull ? null : ref;
    onClamped?.({ reason: 'invalid', raw, clamped: fallback, kind });
    return fallback;
  }
  const maxAt = ref + MAX_FUTURE_SKEW_MS;
  const minAt = kind === 'fact' ? MIN_FACT_TIMESTAMP_MS : ref - MAX_EVENT_PAST_MS;
  if (ms > maxAt) {
    onClamped?.({ reason: 'future', raw, ms, maxAt, clamped: ref, kind });
    return ref;
  }
  if (ms < minAt) {
    onClamped?.({ reason: 'too-old', raw, ms, minAt, clamped: ref, kind });
    return ref;
  }
  return ms;
}
