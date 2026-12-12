// 路由决策：把 ambient 判定链收成一个可单测的函数（不含日志/事件写入）
import { classify, decideAmbient, actionFor } from './route.js';
import { activePolicies, activeSilence, applyPolicies } from './silence.js';
import { consumeBudget } from './budget.js';
import { shouldReplyToAmbient } from './ambient.js';
import { classifyByLlm } from './llmroute.js';
import { knn, knnMemory, distanceToCosine } from './vec.js';
import { searchEvents, searchFacts, bigram } from './fts.js';
import { matchAttention, bumpAttentionHit } from './attention.js';
import { injectionScopes } from './context.js';

/**
 * @returns {{action:'wake'|'reject', label:string, reason:string, detail:object}}
 */
function parseHm(text, fallbackMinutes) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!m) return fallbackMinutes;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 是否处于静默时段（本地时间，支持跨零点）。 */
export function inQuietHours(now, { quietEnabled, quietStart = '00:00', quietEnd = '08:00' } = {}) {
  if (!quietEnabled) return false;
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  const start = parseHm(quietStart, 0);
  const end = parseHm(quietEnd, 480);
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}

function startOfLocalDay(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 今天已主动接茬次数与最近一次时间（以审计事件为准）。count 按本地日重置，lastAt 跨零点连续保留用于冷却。 */
export function wakeStats(db, now = Date.now(), conversationKey = null) {
  try {
    const dayStart = startOfLocalDay(now);
    const filter = "event_type='route_decision' AND (content LIKE '%attention-hit%' OR content LIKE '%ambient-explore%')";
    const countSql = conversationKey
      ? `SELECT count(*) AS c FROM event WHERE ${filter} AND occurred_at >= ? AND conversation_key = ?`
      : `SELECT count(*) AS c FROM event WHERE ${filter} AND occurred_at >= ?`;
    const lastSql = conversationKey
      ? `SELECT MAX(occurred_at) AS at FROM event WHERE ${filter} AND conversation_key = ?`
      : `SELECT MAX(occurred_at) AS at FROM event WHERE ${filter}`;
    const cRow = conversationKey ? db.prepare(countSql).get(dayStart, conversationKey) : db.prepare(countSql).get(dayStart);
    const lRow = conversationKey ? db.prepare(lastSql).get(conversationKey) : db.prepare(lastSql).get();
    return { count: Number(cRow?.c ?? 0), lastAt: Number(lRow?.at ?? 0) };
  } catch {
    return { count: 0, lastAt: 0 };
  }
}

async function embedWithTimeout(embedder, texts, timeoutMs = 2000) {
  if (!(timeoutMs > 0)) return embedder.embed(texts);
  let timer;
  try {
    return await Promise.race([
      embedder.embed(texts),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('embed-timeout')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// 路由层要和注入层用同一套作用域过滤（见 context.js 的 injectionScopes）：
// 群聊默认排除只在私聊发生的记忆，避免命中主人私聊内容而误唤醒。
// 非群聊（私聊/本地）不限制，返回 null 表示不过滤。
function routeScopeFilter(binding, cfg) {
  if (binding?.scope !== 'group') return null;
  const scopes = injectionScopes({ isGroup: true, cfg: cfg?.context ?? {} });
  return scopes.includes('private') ? [...scopes, 'c2c'] : scopes;
}

export async function decideRoute({
  db,
  cfg,
  binding,
  text,
  isMentioned = false,
  embedder = null,
  vecReady = false,
  circuitOpen = false,
  complete = null,
  activeWindow = null,
  random = Math.random,
  now = Date.now(),
}) {
  // 私聊不过滤：一对一对话一律放行
  if (binding.scope === 'c2c') {
    return { action: 'wake', label: 'direct', reason: 'private-chat', detail: { label0: 'direct' } };
  }
  const label0 = classify({ text, isMentioned });
  const detail = { label0, top1: 0, top2: 0, margin: 0, factTop1: 0 };

  // 1) 临时策略 / 禁言
  const policies = activePolicies(db, binding.conversationKey, now);
  if (applyPolicies(policies, label0) === 'drop') return { action: 'reject', label: label0, reason: 'policy-drop', detail };
  if (label0 === 'ambient' && activeSilence(db, { scopeId: binding.peerId }, now)) {
    return { action: 'reject', label: label0, reason: 'silenced', detail };
  }

  // 2) direct / command 直接放行
  if (label0 !== 'ambient') return { action: 'wake', label: label0, reason: 'direct-or-command', detail };

  // 2.5) 热聊续接窗口：刚在群里开过口、且未超出连续轮次时，跳过冷启动冷却与长期记忆门槛直接由模型自决
  const windowMin = Number(cfg.routing?.conversationWindowMinutes ?? 0);
  const maxTurns = Number(cfg.routing?.conversationWindowMaxTurns ?? 4);
  if (
    windowMin > 0 &&
    activeWindow?.lastSpokenAt &&
    now - activeWindow.lastSpokenAt < windowMin * 60_000 &&
    (activeWindow.followups ?? 0) < maxTurns
  ) {
    if (inQuietHours(now, cfg.routing)) {
      return { action: 'reject', label: 'ambient', reason: 'quiet-hours', detail };
    }
    detail.verdict = 'relevant_ambient';
    detail.activeWindowFollowup = (activeWindow.followups ?? 0) + 1;
    return { action: 'wake', label: 'relevant_ambient', reason: 'active-conversation', detail };
  }

  // 3) 预算
  const budget = consumeBudget(db, binding.conversationKey, { budget: cfg.routing.budget ?? 1000, now });
  if (!budget.allowed) return { action: 'reject', label: 'uncertain', reason: 'budget_skipped', detail };

  // 4) 熔断
  if (circuitOpen) return { action: 'reject', label: 'uncertain', reason: 'circuit_open_skipped', detail };

  // 5) 向量判定（事件 + 事实）
  let verdict = { label: 'uncertain', top1: 0, top2: 0, factTop1: 0 };
  if (embedder && vecReady) {
    try {
      const [qvec] = await embedWithTimeout(embedder, [text], Number(cfg.routing?.embedTimeoutMs ?? 2000));
      detail.embedSucceeded = true;
      const scopes = routeScopeFilter(binding, cfg);
      const nearEvents = knnMemory(db, 'vec_event', qvec, 2, scopes);
      const nearFacts = knnMemory(db, 'vec_fact', qvec, 2, scopes);
      const sims = [...nearEvents, ...nearFacts].map((r) => distanceToCosine(r.distance)).sort((a, b) => b - a);
      const top1 = sims[0] ?? 0;
      const top2 = sims[1] ?? 0;
      const factTop1 = nearFacts[0] ? distanceToCosine(nearFacts[0].distance) : 0;
      let topFactId = null;
      if (nearFacts[0]) {
        try {
          topFactId = db.prepare('SELECT fact_id AS fid FROM fact_version WHERE rowid = ?').get(nearFacts[0].rowid)?.fid ?? null;
        } catch {
          topFactId = null;
        }
      }
      verdict = {
        ...decideAmbient({ top1, top2, high: cfg.routing.high, low: cfg.routing.low }),
        top1,
        top2,
        factTop1,
        factId: topFactId,
        qvec,
      };
    } catch {
      if (!detail.embedSucceeded) detail.embedError = true;
      else detail.searchError = true;
    }
  }
  // 2.5) 事实层独立门槛：事实本身贴得够近就直接判相关，不要求事件也近
  const l2 = Number(cfg.routing.l2Threshold ?? 0.45);
  if (
    (verdict.label === 'uncertain' || verdict.label === 'irrelevant_ambient') &&
    (verdict.factTop1 ?? 0) >= l2
  ) {
    verdict = { ...verdict, label: 'relevant_ambient', l2Hit: true };
  }
  Object.assign(detail, { top1: verdict.top1, top2: verdict.top2, margin: (verdict.top1 ?? 0) - (verdict.top2 ?? 0), factTop1: verdict.factTop1 ?? 0, l2Hit: verdict.l2Hit === true });

  // 5.2) 关注点独立判定（向量 + 绑定事实 + 文本 bigram）：不要求先过长期记忆库门槛，新增关注点可立即生效
  const attentionEnabled = cfg.attention?.enabled !== false;
  let attentionHit = null;
  if (attentionEnabled && vecReady && verdict.qvec) {
    try {
      const near = knn(db, 'vec_attention', verdict.qvec, 3);
      const ids = near.map((n) => Number(n.rowid));
      if (ids.length) {
        const rows = db
          .prepare(
            `SELECT rowid, attention_id AS id, label FROM attention
              WHERE status = 'active' AND rowid IN (${ids.map(() => '?').join(',')})`,
          )
          .all(...ids);
        const byRowid = new Map(rows.map((r) => [Number(r.rowid), r]));
        const sims = near
          .map((n) => ({ row: byRowid.get(Number(n.rowid)), cos: distanceToCosine(n.distance) }))
          .filter((x) => x.row)
          .sort((a, b) => b.cos - a.cos);
        const attHigh = Number(cfg.routing.attentionThreshold ?? 0.5);
        const soft = attHigh - Number(cfg.routing.attentionSoftBand ?? 0.05);
        const marginNeed = Number(cfg.routing.attentionMargin ?? 0.04);
        if (sims.length) {
          const top = sims[0];
          const margin = sims.length > 1 ? top.cos - sims[1].cos : top.cos;
          const hit = top.cos >= attHigh || (top.cos >= soft && margin >= marginNeed);
          if (hit) attentionHit = { id: top.row.id, label: top.row.label, score: top.cos, margin };
        }
      }
    } catch {
      /* 向量不可用时退到关键词兜底 */
    }
  }
  if (!attentionHit && attentionEnabled && verdict.factId && (verdict.factTop1 ?? 0) >= l2) {
    try {
      const row = db
        .prepare("SELECT attention_id AS id, label, weight FROM attention WHERE status = 'active' AND ref_id = ? ORDER BY weight DESC LIMIT 1")
        .get(verdict.factId);
      if (row) attentionHit = { id: row.id, label: row.label, score: null };
    } catch {
      /* ignore */
    }
  }
  if (!attentionHit && attentionEnabled && text) {
    try {
      const hitText = matchAttention(db, text);
      if (hitText) attentionHit = { id: hitText.id, label: hitText.label, score: null };
    } catch {
      /* ignore */
    }
  }
  if (attentionHit) {
    verdict = { ...verdict, label: 'relevant_ambient', via: 'attention' };
  }

  // 5.5) FTS 救援：灰区里如果关键词能命中记忆，判为相关（零 token）
  if (cfg.routing.ftsRescue !== false && verdict.label === 'uncertain' && text) {
    try {
      const grams = [...new Set(bigram(text).split(' ').filter((g) => g.length >= 2))];
      // 群聊：FTS 救援命中也走同一套作用域过滤（与注入层一致），私聊记忆不得在群里唤醒
      const allowed = routeScopeFilter(binding, cfg);
      const factHits = searchFacts(db, text, 5, allowed)
        .map((h) => {
          try {
            const row = db
              .prepare('SELECT v.surface, v.value, f.subtype, f.scope FROM fact_version v JOIN fact f ON f.fact_id = v.fact_id WHERE f.fact_id = ? AND f.current_version = v.version')
              .get(String(h.factId));
            if (!row || row.subtype === 'rule') return null;
            return row.surface ?? row.value;
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      // searchEvents 命中里直接带 scope 字段
      const found = [
        ...searchEvents(db, text, 5, { scopes: allowed })
          .map((h) => h.content),
        ...factHits,
      ];
      let bestOverlap = 0;
      for (const content of found) {
        if (!content) continue;
        const c = String(content).toLowerCase();
        const hitCount = grams.filter((g) => c.includes(g)).length;
        const ratio = grams.length ? hitCount / grams.length : 0;
        if (hitCount >= 2 && ratio >= 0.2) bestOverlap = Math.max(bestOverlap, ratio);
      }
      if (bestOverlap > 0) {
        verdict = { ...verdict, label: 'relevant_ambient', via: 'fts', ftsOverlap: bestOverlap };
        detail.ftsOverlap = bestOverlap;
      }
    } catch {
      /* FTS 不可用则忽略 */
    }
  }

  // 6) 示例库
  if (verdict.label === 'uncertain' && verdict.qvec && vecReady) {
    try {
      const near = knn(db, 'vec_exemplar', verdict.qvec, 3);
      const ids = near.map((r) => Number(r.rowid));
      if (ids.length) {
        const rowsEx = db
          .prepare(`SELECT rowid, label FROM exemplar WHERE approved = 1 AND rowid IN (${ids.map(() => '?').join(',')})`)
          .all(...ids);
        const byRowid = new Map(rowsEx.map((r) => [Number(r.rowid), r.label]));
        for (const n of near) {
          const lab = byRowid.get(Number(n.rowid));
          const score = distanceToCosine(n.distance);
          if (lab && score >= (cfg.routing.exemplarThreshold ?? 0.5)) {
            verdict = { ...verdict, label: lab, via: 'exemplar' };
            break;
          }
        }
      }
    } catch {
      /* 示例库失败忽略 */
    }
  }

  // 7) LLM 兜底
  if (verdict.label === 'uncertain' && cfg.routing.llmFallback && complete) {
    const recent = db
      .prepare('SELECT payload FROM raw_log WHERE conversation_key = ? ORDER BY observed_at DESC LIMIT 5')
      .all(binding.conversationKey)
      .map((r) => r.payload)
      .reverse()
      .join('\n');
    const lab = await classifyByLlm({ complete, text, context: recent });
    verdict = { ...verdict, label: lab, via: 'llm' };
  }

  // 8) 只有 relevant 才继续
  detail.verdict = verdict.label;
  if (verdict.label === 'irrelevant_ambient') {
    return { action: 'reject', label: verdict.label, reason: 'irrelevant-ambient', detail };
  }
  if (verdict.label !== 'relevant_ambient') {
    const policy = cfg.routing.uncertainPolicy ?? 'reject';
    return {
      action: policy === 'wake' ? 'wake' : 'reject',
      label: verdict.label,
      reason: 'uncertain-policy:' + policy,
      detail,
    };
  }

  // 8.6) 静默时段、每日上限与最小间隔（关注点命中与探索都受约束，避免关注点刷屏耗尽额度）
  if (inQuietHours(now, cfg.routing)) {
    return { action: 'reject', label: verdict.label, reason: 'quiet-hours', detail };
  }
  const stats = wakeStats(db, now, binding.conversationKey);
  {
    const cap = Number(cfg.routing.maxWakesPerDay ?? 0);
    if (cap > 0 && stats.count >= cap) {
      return { action: 'reject', label: verdict.label, reason: 'daily-cap', detail };
    }
  }
  const gapMin = Number(cfg.routing.minWakeIntervalMinutes ?? 0);
  if (gapMin > 0 && stats.lastAt && now - stats.lastAt < gapMin * 60_000) {
    return { action: 'reject', label: verdict.label, reason: 'cooldown', detail };
  }

  // 8.7) 关注点命中：直接唤醒，不再掷骰子
  if (attentionHit) {
    detail.attention = attentionHit.label;
    detail.attentionScore = attentionHit.score;
    try {
      bumpAttentionHit(db, attentionHit.id);
    } catch {
      /* ignore */
    }
    return { action: 'wake', label: verdict.label, reason: 'attention-hit', detail };
  }

  // 9) 探索：不在关注范围内，给个小概率看看，说不说由模型自己定
  const forceUntil = cfg.routing.forceWakeUntil ?? 0;
  if (forceUntil > now) {
    detail.gate = 'forced';
    return { action: 'wake', label: verdict.label, reason: 'ambient-explore', detail };
  }
  const p = Number(cfg.routing.ambientReplyProbability ?? 0.1);
  if (p <= 0) return { action: 'reject', label: verdict.label, reason: 'explore-off', detail };
  const roll = random();
  detail.gate = 'explore';
  detail.roll = roll;
  if (roll >= p) return { action: 'reject', label: verdict.label, reason: 'explore-miss', detail };
  return { action: 'wake', label: verdict.label, reason: 'ambient-explore', detail };
}
