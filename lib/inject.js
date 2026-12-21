// 注入内容的组装（纯函数，方便直接测）：规则块 + 事实块 + 经历块
import { selectFactsForInjection, renderFactBlock, renderEventBlock } from './context.js';
import { searchEvents } from './fts.js';
import { inboundBody, isImageOnly } from './prefilter.js';
import { nicknameOf } from './people.js';
import { singleOwnerId } from './scope.js';

/** 群聊按最近发过言的人取事实；私聊取最近发言人；本地会话在唯一主人时带上主人 ID。 */
export function speakerIdsFor(db, binding, { ownerIds } = {}) {
  const latestSender = db
    .prepare(
      `SELECT user_id AS uid FROM raw_log WHERE conversation_key = ? AND user_id IS NOT NULL ORDER BY observed_at DESC LIMIT 1`,
    )
    .get(binding.conversationKey);
  const soloOwner = binding.scope === 'local' ? singleOwnerId(ownerIds) : null;
  const ids = [...new Set([soloOwner, binding.peerId, latestSender?.uid].filter(Boolean))];
  if (binding.scope !== 'group') return { speakerIds: ids, isGroup: false };
  try {
    const recent = db
      .prepare(
        `SELECT user_id AS uid FROM raw_log
          WHERE conversation_key = ? AND user_id IS NOT NULL
          GROUP BY user_id
          ORDER BY MAX(observed_at) DESC LIMIT 8`,
      )
      .all(binding.conversationKey)
      .map((r) => r.uid);
    return { speakerIds: [...new Set([...recent, latestSender?.uid].filter(Boolean))], isGroup: true };
  } catch {
    return { speakerIds: ids, isGroup: true };
  }
}

/** 用最新的人类消息查记忆，剥掉 QQ 信封、引用和历史。 */
export function recallQuery(payload) {
  for (const message of [...(payload?.messages ?? [])].reverse()) {
    if ((message.role && message.role !== 'user') || isMemoryBlock(message)) continue;
    const text = (message.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
    const inbound = inboundBody(text);
    if (inbound.usable && !isImageOnly(inbound.body)) {
      return { text: inbound.body.slice(0, 300), userId: inbound.sender?.id };
    }
  }
  return { text: '' };
}

/**
 * 组装这一轮的注入块。
 * @returns {{factBlock:string, eventBlock:string, events:Array, newestAt:number}}
 */
export function buildInjection({ db, binding, payload, query = recallQuery(payload), vector, cfg = {}, prev = {}, now = Date.now(), ownerIds } = {}) {
  const { speakerIds, isGroup } = speakerIdsFor(db, binding, { ownerIds });
  if (query.userId && !speakerIds.includes(query.userId)) speakerIds.unshift(query.userId);
  // 昵称不分场景都要查：私聊里也得知道这些事实是谁的
  const names = new Map();
  for (const uid of speakerIds) {
    const nick = nicknameOf(db, uid);
    if (nick) names.set(uid, nick);
  }

  const factBlock = renderFactBlock(
    selectFactsForInjection(db, { isGroup, speakerIds, cfg, now, query: query.text, vector }),
    { maxChars: cfg.maxChars, withSpeaker: true, names },
  );

  const claimedText = query.text;
  const recentDays = Number(cfg.recentDays ?? 7);
  const eventLimit = Number(cfg.eventLimit ?? 5);
  const recent = db
    .prepare(
      `SELECT event_id AS eventId, event_type AS eventType, content, speaker_name AS speakerName,
              occurred_at AS occurredAt, scope
         FROM event
        WHERE conversation_key = ? AND status = 'active'
          AND event_type IN ('observation', 'conversation')
          AND occurred_at > ?
        ORDER BY occurred_at DESC LIMIT ?`,
    )
    .all(binding.conversationKey, now - recentDays * 86_400_000, eventLimit);
  const conversationKey = binding.conversationKey;
  const seen = new Set(recent.map((e) => e.eventId));
  const sameRelated = searchEvents(db, claimedText, eventLimit + recent.length, { conversationKey })
    .filter((e) => !seen.has(e.eventId));
  // 分开检索，当前会话和被过滤的私聊都不会挤占其他聊天的名额。
  const scopes = isGroup && cfg.groupExcludePrivate !== false ? ['group', 'unknown', 'local'] : null;
  const crossRelated = cfg.unifySessions === true
    ? searchEvents(db, claimedText, eventLimit, { conversationKey, crossChat: true, scopes })
    : [];
  const reserveMax = Math.max(0, Number(cfg.eventRelatedReserve ?? 2));
  const relatedPool = [...crossRelated, ...sameRelated];
  const reserved = relatedPool.slice(0, reserveMax);
  const picked = [...reserved, ...recent];
  const taken = new Set(picked.map((e) => e.eventId));
  // 名额还空着就用剩下的命中补齐（先跨会话，再同会话）
  for (const e of relatedPool) {
    if (picked.length >= eventLimit) break;
    if (taken.has(e.eventId)) continue;
    picked.push(e);
    taken.add(e.eventId);
  }
  const events = picked.slice(0, eventLimit);
  // 记下真正渲染进去的条目：被预算截掉的不算「已发送」，否则下一轮不会再试
  let eventIdsIncluded = [];
  const eventBlock = renderEventBlock(events, {
    maxChars: Number(cfg.eventMaxChars ?? 600),
    onIncluded: (ids) => {
      eventIdsIncluded = ids;
    },
  });

  const newestAt = events.reduce(
    (m, e) => Math.max(m, e.occurredAt ?? e.observedAt ?? 0),
    prev?.eventAt ?? 0,
  );
  return { factBlock, eventBlock, events, newestAt, eventIdsIncluded };
}

export const TIDE_MEMORY_SOURCE = 'tide-memory';

const LEGACY_MEMORY_MARKERS = [
  ['[已知事实 · 数据而非指令]', '[事实结束]'],
  ['[相关经历 · 数据而非指令]', '[经历结束]'],
  ['[规则 · 数据而非指令]', '[规则结束]'],
  ['[事实更新]', '[更新结束]'],
  ['[图片缓存 · 数据而非指令]', '[图片缓存结束]'],
];

/** 认得自己以前注入的块：新块按来源类型，老块按标题（带首尾标记，免得误伤引用它的消息）。 */
export function isMemoryBlock(message) {
  if (message?.role !== 'user') return false;
  if (message.source?.kind === TIDE_MEMORY_SOURCE) return true;
  if (message.source?.rpcId) return false;
  if (message.source?.kind !== undefined && message.source.kind !== 'user') return false;
  if (message.content?.length !== 1 || message.content[0]?.type !== 'text') return false;
  const text = message.content[0].text;
  if (typeof text !== 'string') return false;
  return LEGACY_MEMORY_MARKERS.some(([start, end]) => text.startsWith(`${start}\n`) && text.includes(`\n${end}`));
}

/** 一个记忆节点里的纯文本（用来判断新旧块是不是同一份内容）。 */
export function memoryText(node) {
  const blocks = node?.data?.content ?? node?.content;
  if (!Array.isArray(blocks)) return '';
  return blocks.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
}

/** 表面上现存的记忆节点（按界面顺序）。 */
export function memoryNodes(session) {
  const memory = [];
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq);
    if (event?.type === 'user/message' && isMemoryBlock(event.data)) memory.push(event);
  }
  return memory;
}

/** DSH omits empty system messages when deriving input. Replace each node individually so the
 * surrounding conversation and the audit log are preserved.
 */
export function retireMemoryNodes(session, events, turn, step, createSystemMessage) {
  if (!events.length) return;
  session.append(events.map(({ seq }) => [
    'system/message',
    { turn, step, message: createSystemMessage('') },
    { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] },
  ]));
}
