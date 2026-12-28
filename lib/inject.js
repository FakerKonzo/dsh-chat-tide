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

/** 表面上现存的记忆节点（按界面顺序；仅在不支持增量追踪/异步读取时作为兼容回退）。 */
export function memoryNodes(session) {
  const memory = [];
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq);
    if (event?.type === 'user/message' && isMemoryBlock(event.data)) memory.push(event);
  }
  return memory;
}

/**
 * 增量追踪每个会话表面上的 Tide 记忆节点，避免热路径调用 DSH 0.3/0.4 已弃用的 `session.eventAt(seq)`。
 * - 新会话通过 `session/event` 增量维护，不触碰历史读接口；
 * - 恢复会话在异步 `pre-step` 中通过 `session.readEvents(fromSeq, toSeqExclusive)` 增量补齐一次；
 * - 仅当测试替身缺少 `readEvents` 且只提供 `eventAt` 时回退到 `memoryNodes(session)`。
 */
export function createMemoryNodeTracker() {
  const states = new WeakMap();
  const stateOf = (session) => {
    let st = states.get(session);
    if (!st) {
      st = { hydrated: false, hydratedTo: 0, bySeq: new Map() };
      states.set(session, st);
    }
    return st;
  };
  const applyEvent = (st, event) => {
    if (!event || typeof event !== 'object') return;
    const seq = event.seq;
    if (event.surfaceOp && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
      const start = Number(event.surfaceOp.startSeq);
      const end = Number(event.surfaceOp.endSeq);
      if (Number.isInteger(start) && Number.isInteger(end)) {
        for (const existingSeq of st.bySeq.keys()) {
          if (existingSeq >= start && existingSeq <= end) st.bySeq.delete(existingSeq);
        }
      }
    }
    if (event.type === 'user/message' && isMemoryBlock(event.data) && Number.isInteger(seq)) {
      st.bySeq.set(seq, event);
    }
  };

  return {
    canTrack(session) {
      return Boolean(
        session?.surface?.nodes
        && (typeof session.readEvents === 'function' || typeof session.eventAt === 'function'),
      );
    },
    observe(session, event) {
      if (!session || typeof session !== 'object') return;
      const st = stateOf(session);
      applyEvent(st, event);
      if (Number.isInteger(event?.seq) && event.seq === st.hydratedTo) {
        st.hydratedTo = event.seq + 1;
        if (typeof session.readEvents === 'function') st.hydrated = true;
      }
    },
    async hydrate(session) {
      if (!session || typeof session !== 'object' || typeof session.readEvents !== 'function') return;
      const st = stateOf(session);
      const endSeq = Number.isInteger(session.seq) ? session.seq : undefined;
      if (endSeq !== undefined && st.hydratedTo >= endSeq) {
        st.hydrated = true;
        return;
      }
      try {
        const batch =
          endSeq !== undefined
            ? await session.readEvents(st.hydratedTo, endSeq)
            : await session.readEvents(st.hydratedTo);
        let maxNext = st.hydratedTo;
        for (const ev of batch ?? []) {
          applyEvent(st, ev);
          if (Number.isInteger(ev?.seq) && ev.seq + 1 > maxNext) maxNext = ev.seq + 1;
        }
        st.hydratedTo = endSeq !== undefined ? Math.max(maxNext, endSeq) : maxNext;
        st.hydrated = true;
      } catch {
        /* 读历史失败时保持降级，不阻断对话 */
      }
    },
    list(session) {
      if (!session?.surface?.nodes) return [];
      const st = stateOf(session);
      if (!st.hydrated && typeof session.eventAt === 'function') {
        return memoryNodes(session);
      }
      const out = [];
      for (const seq of session.surface.nodes) {
        const hit = st.bySeq.get(seq);
        if (hit) out.push(hit);
      }
      return out;
    },
  };
}

/**
 * 从已提交的 `system/message` 事件中折叠出仍处于激活态的 `tide:*` section 名称。
 * 语义与 DSH `dsh-system-prompt/src/projection.ts` 对齐：
 * - `sections === undefined` 视为旧格式重置；
 * - `!reset && sections.length === 0`（如退役记忆块的空替换消息）保持不变；
 * - `state === 'retired'` 或 `active` 对应正文为空白均视为已撤回。
 */
export function foldCommittedTideSections(events, seed = null) {
  const active = new Set(seed ?? []);
  for (const event of events ?? []) {
    if (event?.type !== 'system/message') continue;
    const msg = event.data?.message;
    const src = msg?.source;
    if (src?.kind !== 'system-prompt') continue;
    const secs = src.sections;
    if (secs === undefined) {
      active.clear();
      continue;
    }
    if (!Array.isArray(secs) || (!src.reset && secs.length === 0)) continue;
    if (src.reset) active.clear();
    for (const s of secs) {
      if (!s || typeof s.name !== 'string' || !s.name.startsWith('tide:')) continue;
      if (s.state === 'retired') {
        active.delete(s.name);
      } else if (s.state === 'active') {
        const text = msg.content?.[s.contentIndex]?.text ?? '';
        if (String(text).trim().length > 0) active.add(s.name);
        else active.delete(s.name);
      }
    }
  }
  return active;
}

/**
 * 插件重载或 DSH 重启后恢复某会话已经提交到日志里的 `tide:*` section 名单。
 * 优先只读 `session.surface.systemNodes` 中非空的极少数事件（通常 1–2 条），不扫整份会话日志；
 * 无 `systemNodes` 时回退到 `surface.nodes` + `eventAt`（仅兼容旧替身）。
 */
export async function readCommittedTideSections(session) {
  if (!session || typeof session !== 'object') return new Set();
  try {
    const sysNodes = session.surface?.systemNodes;
    if (Array.isArray(sysNodes)) {
      const events = [];
      for (const node of sysNodes) {
        if (!node || node.isEmpty) continue;
        const seq = node.seq;
        if (!Number.isInteger(seq)) continue;
        if (typeof session.readEvents === 'function') {
          const batch = await session.readEvents(seq, seq + 1);
          if (batch?.[0]) events.push(batch[0]);
        } else if (typeof session.eventAt === 'function') {
          const ev = session.eventAt(seq);
          if (ev) events.push(ev);
        }
      }
      return foldCommittedTideSections(events);
    }
    if (Array.isArray(session.surface?.nodes) && typeof session.eventAt === 'function') {
      const events = [];
      for (const seq of session.surface.nodes) {
        const ev = session.eventAt(seq);
        if (ev?.type === 'system/message') events.push(ev);
      }
      return foldCommittedTideSections(events);
    }
  } catch {
    /* 读取失败时静默降级为空集，不阻断装配 */
  }
  return new Set();
}

/**
 * 构造退役旧记忆块用的空 `system/message`。
 * 必须带 `source: { kind: 'system-prompt', sections: [] }`：
 * DSH 0.3/0.4 的 `dsh-system-prompt` 投影会把 `sections === undefined` 的 `system/message`
 * 当成旧格式占位并置 `needsRebuild = true`，导致每轮重建系统提示并击穿前缀缓存；
 * 带 `sections: []` 且无 `reset` 时投影直接原样返回，同时空 `content` 在派生历史中省略。
 */
export function createEmptyRetireMessage(createMessageFn, createSystemMessageFn) {
  if (typeof createMessageFn === 'function') {
    return createMessageFn({
      role: 'system',
      content: [],
      source: { kind: 'system-prompt', sections: [] },
    });
  }
  if (typeof createSystemMessageFn === 'function') {
    const msg = createSystemMessageFn('');
    if (msg?.source && !Object.hasOwn(msg.source, 'sections')) {
      return { ...msg, source: { ...msg.source, sections: [] } };
    }
    return msg;
  }
  return { role: 'system', content: [], source: { kind: 'system-prompt', sections: [] } };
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
