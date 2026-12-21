// 补偿抽取：对“有原始消息但没有抽取审计”的轮次补跑一次，避免掉线/改配置期间的记忆缺口。
import { appendEvent } from './events.js';
import { writeFact } from './facts.js';
import { extractItems } from './extract.js';
import { canonicalKeyOf } from './people.js';
import { conversationScope, singleOwnerId } from './scope.js';
import { isInjectedBlock, looksMemorable, stripHostNoise } from './prefilter.js';
import { clampOccurredAt } from './time.js';

const DEFAULT_SINCE_MS = 24 * 60 * 60 * 1000;

/** 找出漏抽的轮次（按 correlation_id 分组，且没有 memory_extract 审计）。 */
export function findMissedExtractions(db, { sinceMs = DEFAULT_SINCE_MS, graceMs = 0, limit = 10, now = Date.now() } = {}) {
  const sql = `SELECT r.correlation_id AS correlationId, r.conversation_key AS conversationKey,
                      MAX(r.observed_at) AS lastAt, COUNT(*) AS n
                 FROM raw_log r
                WHERE r.record_type = 'message'
                  AND r.correlation_id IS NOT NULL
                  AND r.observed_at > ?
                  AND NOT EXISTS (
                    SELECT 1 FROM event e
                     WHERE e.event_type = 'memory_extract' AND e.correlation_id = r.correlation_id
                  )
                GROUP BY r.correlation_id
                ${graceMs > 0 ? 'HAVING MAX(r.observed_at) <= ?' : ''}
                ORDER BY lastAt DESC
                LIMIT ?`;
  const params = graceMs > 0 ? [now - sinceMs, now - graceMs, limit] : [now - sinceMs, limit];
  const rows = db.prepare(sql).all(...params);
  return rows.map((r) => {
    const messages = db
      .prepare(
        `SELECT payload, user_id AS userId, record_id AS recordId, metadata
           FROM raw_log WHERE correlation_id = ? AND record_type = 'message'
           ORDER BY observed_at, rowid`,
      )
      .all(r.correlationId)
      .filter((message) => message.payload && !isInjectedBlock(message.payload));
    return { ...r, messages };
  });
}

function repairInput(m, ownerIds) {
  const lines = [];
  const speakers = [];
  const multi = m.messages.length > 1;
  const isLocal = String(m.conversationKey ?? '').startsWith('local:');
  const soloOwner = isLocal ? singleOwnerId(ownerIds) : null;
  const sessionPeer = isLocal ? String(m.conversationKey).slice('local:'.length) : null;
  let remaining = 3000;
  for (const message of m.messages) {
    let name = null;
    try {
      name = JSON.parse(message.metadata ?? '{}')?.senderName ?? null;
    } catch {
      /* 旧记录可以缺少元数据，记录 ID 仍能确定来源。 */
    }
    const label = `消息${speakers.length + 1}`;
    const prefix = multi ? `[${label}]${name ? ` ${name}` : ''} ` : '';
    if (remaining <= prefix.length) break;
    const clean = stripHostNoise(message.payload);
    if (!clean) continue;
    const sourceText = clean.slice(0, remaining - prefix.length);
    const line = prefix + sourceText;
    lines.push(line);
    remaining -= line.length + 1;
    const rawUid = message.userId;
    const resolvedUid =
      isLocal && soloOwner && (!rawUid || rawUid === sessionPeer || rawUid === m.conversationKey)
        ? soloOwner
        : (rawUid ?? m.conversationKey);
    speakers.push({
      label,
      sourceText,
      name,
      userId: resolvedUid,
      recordId: message.recordId,
      isOwner: ownerIds.has(resolvedUid),
    });
  }
  const speaker = speakers[0];
  return {
    text: lines.join('\n'),
    userId: speaker?.userId ?? (isLocal && soloOwner ? soloOwner : m.conversationKey),
    assertedBy: speaker?.userId ?? null,
    sourceRecordId: speaker?.recordId ?? null,
    speakerName: speaker?.name ?? null,
    isOwner: speaker?.isOwner ?? false,
    speakers,
  };
}

/**
 * 补跑抽取。返回 {attempted, facts, events}。
 * 新写入的事实统一标 embedding_pending=1，交给向量补算处理。
 */
export async function runRepairExtractions(db, { complete, getExtractSettings = () => ({}), ownerIds = new Set(), limit = 10, sinceMs = DEFAULT_SINCE_MS, graceMs = 0, embedEvent = null, now = Date.now(), log } = {}) {
  const out = { attempted: 0, facts: 0, events: 0 };
  const missed = findMissedExtractions(db, { limit, sinceMs, graceMs, now });
  for (const m of missed) {
    if (getExtractSettings().enabled === false) break;
    const input = repairInput(m, ownerIds);
    if (!looksMemorable(input.text, { minChars: 4 })) {
      // 不值得抽的也记一条审计，避免每次都重试
      appendEvent(db, {
        eventId: `evt-extract-skip-${m.correlationId}-${now}`,
        eventType: 'memory_extract',
        content: JSON.stringify({ skipped: true, chars: input.text.length }),
        conversationKey: m.conversationKey,
        correlationId: m.correlationId,
        occurredAt: now,
      });
      continue;
    }
    out.attempted += 1;
    const scope = conversationScope(m.conversationKey);
    const items = await extractItems({ ...input, complete, scope, now });
    if (items.failed) {
      log?.('warn', 'repair-extract-failed', { correlationId: m.correlationId, error: String(items.error?.message ?? items.error) });
      continue;
    }
    if (items.clampedDates?.length) {
      log?.('warn', 'occurred-at-clamped', { source: 'repair', correlationId: m.correlationId, count: items.clampedDates.length, sample: items.clampedDates[0] });
    }
    const settings = getExtractSettings();
    if (settings.enabled === false) break;
    const before = { ...out };
    for (const [i, ev] of (settings.storeEvents === false ? [] : items.events).entries()) {
      const eventId = `evt-obs-repair-${m.correlationId}-${i}`;
      try {
        const occurredAt = clampOccurredAt(ev.occurredAt, {
          observedAt: now,
          kind: 'event',
          allowNull: false,
          onClamped: (info) => log?.('warn', 'occurred-at-clamped', { source: 'repair-event', correlationId: m.correlationId, ...info }),
        });
        appendEvent(db, {
          eventId,
          eventType: 'observation',
          content: ev.content,
          userId: ev.userId,
          speakerName: ev.speakerName,
          scope,
          conversationKey: m.conversationKey,
          occurredAt,
          observedAt: now,
          correlationId: m.correlationId,
          sourceRecordId: ev.sourceRecordId,
        });
        out.events += 1;
        if (typeof embedEvent === 'function') {
          try {
            const row = db.prepare('SELECT rowid FROM event WHERE event_id = ?').get(eventId);
            if (row) void embedEvent(row.rowid, ev.content);
          } catch {
            /* 向量失败不影响补抽 */
          }
        }
      } catch (err) {
        log?.('warn', 'repair-event', { error: String(err?.message ?? err) });
      }
    }
    for (const cand of (settings.storeFacts === false ? [] : items.facts)) {
      try {
        cand.canonicalKey = canonicalKeyOf(db, cand.canonicalKey);
        const res = writeFact(db, cand);
        if (res.versionRowid && cand.subtype !== 'rule') {
          try {
            db.prepare('UPDATE fact_version SET embedding_pending = 1 WHERE fact_id=? AND version=?').run(res.factId, res.version);
          } catch {
            /* ignore */
          }
        }
        out.facts += 1;
      } catch (err) {
        log?.('warn', 'repair-fact', { error: String(err?.message ?? err) });
      }
    }
    appendEvent(db, {
      eventId: `evt-extract-repair-${m.correlationId}-${now}`,
      eventType: 'memory_extract',
      content: JSON.stringify({ repair: true, chars: input.text.length, facts: out.facts - before.facts, events: out.events - before.events }),
      conversationKey: m.conversationKey,
      correlationId: m.correlationId,
      occurredAt: now,
    });
  }
  return out;
}
