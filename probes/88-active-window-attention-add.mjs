// 回归探针：清理 routing.margin / stripReasoning、独立关注点唤醒、手动添加关注点与可关闭热聊续接窗口
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../lib/db.js';
import { appendEvent } from '../lib/events.js';
import { addAttention, attentionRowid } from '../lib/attention.js';
import { decideAmbient } from '../lib/route.js';
import { decideRoute, wakeStats } from '../lib/route-decision.js';
import { DEFAULTS, RANGES, GROUPS } from '../lib/schema.js';
import { createApiHandler } from '../lib/api.js';
import { loadVec, ensureVecTables, putVector } from '../lib/vec.js';
import * as injectMod from '../lib/inject.js';

const CACHE = fileURLToPath(new URL('../.cache/', import.meta.url));
mkdirSync(CACHE, { recursive: true });
const FILE = join(CACHE, 'probe-88-window-attention.db');
for (const f of [FILE, FILE + '-wal', FILE + '-shm']) rmSync(f, { force: true });
const db = openDatabase(FILE);
const vecOk = loadVec(db);
if (vecOk) ensureVecTables(db);

let fail = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) fail++;
};

// 1) routing.margin 与 stripReasoning 清理，attentionMargin 保留，routing.high=0.6 & conversationWindowMinutes=3
const configSrc = readFileSync(new URL('../lib/config.js', import.meta.url), 'utf8');
ok(!('routing.margin' in DEFAULTS) && !('routing.margin' in RANGES), 'schema.js 已移除 routing.margin');
ok(!GROUPS.flatMap((g) => g.fields).some((f) => f[0] === 'routing.margin'), 'GROUPS 已移除 routing.margin');
ok('routing.attentionMargin' in DEFAULTS && configSrc.includes('attentionMargin:'), '保留 attentionMargin');
ok(DEFAULTS['routing.high'] === 0.6 && DEFAULTS['routing.conversationWindowMinutes'] === 3, '默认 high=0.6 且 conversationWindowMinutes=3');
ok(decideAmbient({ top1: 0.58, top2: 0.2, high: 0.6, low: 0.42 }).label === 'uncertain', 'decideAmbient 默认 high=0.6 拦截中等相关 0.58');
ok(decideAmbient({ top1: 0.62, top2: 0.2 }).label === 'relevant_ambient', 'decideAmbient 高于 0.6 判相关');
ok(!('stripReasoning' in injectMod), 'lib/inject.js 已移除废弃函数 stripReasoning');

// 2) 零事实/零经历库下，关注点独立唤醒（vec_attention 与 bigram 文本兜底两条链路都测）
const binding = { adapter: 'qq', scope: 'group', peerId: 'PEER_G1', conversationKey: 'qq:PEER_G1' };
const baseCfg = {
  routing: {
    high: 0.6, low: 0.42, attentionThreshold: 0.48, attentionSoftBand: 0.05, attentionMargin: 0.03,
    budget: 1000, llmFallback: false, quietEnabled: false, maxWakesPerDay: 20, minWakeIntervalMinutes: 10,
    conversationWindowMinutes: 3, conversationWindowMaxTurns: 4, ambientReplyProbability: 0,
  },
  attention: { enabled: true },
};

const attFtsId = addAttention(db, { kind: 'topic', label: '明晚黑神话Boss开荒', note: '朋友喊开黑', weight: 0.85 });
const rTextAtt = await decideRoute({
  db, cfg: baseCfg, binding, text: '兄弟们黑神话Boss开荒来不来', embedder: null, vecReady: false, now: 1_700_000_000_000,
});
ok(rTextAtt.action === 'wake' && rTextAtt.reason === 'attention-hit', '零事实零经历时文本关注点独立唤醒', JSON.stringify(rTextAtt));
ok(db.prepare('SELECT hits FROM attention WHERE attention_id=?').get(attFtsId).hits === 1, '文本关注点命中计数 +1');

if (vecOk) {
  const DIM = 512;
  const v = new Float32Array(DIM);
  v[7] = 1;
  const attVecId = addAttention(db, { kind: 'topic', label: '周末摄影外拍', note: '手动关注', weight: 0.9 });
  putVector(db, 'vec_attention', attentionRowid(db, attVecId), v);
  const rVecAtt = await decideRoute({
    db, cfg: baseCfg, binding, text: '明天要不要带着相机出门拍几张', embedder: { embed: async () => [v] }, vecReady: true, now: 1_700_000_700_000,
  });
  ok(rVecAtt.action === 'wake' && rVecAtt.reason === 'attention-hit', '零事实零经历时 vec_attention 独立唤醒', JSON.stringify(rVecAtt));
}

// 3) 热聊续接窗口：窗口内跳过冷却与门槛唤醒、不计入每日冷启动上限、上限/超时/设0均退回冷启动
const tWin = 1_700_001_000_000;
appendEvent(db, {
  eventId: 'evt-cold-start', eventType: 'route_decision',
  content: JSON.stringify({ label: 'relevant_ambient', reason: 'attention-hit' }),
  conversationKey: binding.conversationKey, occurredAt: tWin - 20_000,
});
const beforeCount = wakeStats(db, tWin, binding.conversationKey).count;
const rWin = await decideRoute({
  db, cfg: baseCfg, binding, text: '真的假的？',
  activeWindow: { lastSpokenAt: tWin - 15_000, followups: 0 },
  now: tWin,
});
ok(rWin.action === 'wake' && rWin.reason === 'active-conversation' && rWin.detail.activeWindowFollowup === 1, '热聊窗口内免 @ 续接唤醒（不受冷却阻断）', JSON.stringify(rWin));
ok(wakeStats(db, tWin, binding.conversationKey).count === beforeCount, 'active-conversation 不计入每日冷启动发起次数');

const rCapTurns = await decideRoute({
  db, cfg: baseCfg, binding, text: '真的假的？',
  activeWindow: { lastSpokenAt: tWin - 15_000, followups: 4 },
  now: tWin,
});
ok(rCapTurns.reason !== 'active-conversation' && rCapTurns.action === 'reject', '连续续接达上限后退回冷启动拒接', JSON.stringify(rCapTurns));

const rExpired = await decideRoute({
  db, cfg: baseCfg, binding, text: '真的假的？',
  activeWindow: { lastSpokenAt: tWin - 4 * 60_000, followups: 0 },
  now: tWin,
});
ok(rExpired.reason !== 'active-conversation' && rExpired.action === 'reject', '超出窗口时长后退回冷启动', JSON.stringify(rExpired));

const rDisabledWin = await decideRoute({
  db,
  cfg: { ...baseCfg, routing: { ...baseCfg.routing, conversationWindowMinutes: 0 } },
  binding, text: '真的假的？',
  activeWindow: { lastSpokenAt: tWin - 5_000, followups: 0 },
  now: tWin,
});
ok(rDisabledWin.reason !== 'active-conversation' && rDisabledWin.action === 'reject', 'conversationWindowMinutes=0 时完全关闭热聊窗口');

const rQuietWin = await decideRoute({
  db,
  cfg: { ...baseCfg, routing: { ...baseCfg.routing, quietEnabled: true, quietStart: '00:00', quietEnd: '23:59' } },
  binding, text: '真的假的？',
  activeWindow: { lastSpokenAt: tWin - 5_000, followups: 0 },
  now: tWin,
});
ok(rQuietWin.action === 'reject' && rQuietWin.reason === 'quiet-hours', '安静时段优先于热聊窗口');

// 4) POST /tide/api/attention/add + client.js UI 按钮/文案
const addedHooks = [];
const handler = createApiHandler(db, { cfg: baseCfg, onAttentionAdded: (x) => addedHooks.push(x) });
const call = async (method, url, body) => {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, url, headers: { host: '127.0.0.1:53322', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  });
  const res = { statusCode: 0, body: '', headersSent: false, writeHead(c) { this.statusCode = c; this.headersSent = true; }, end(s) { if (s) this.body += s; } };
  await handler(req, res);
  return { status: res.statusCode, data: JSON.parse(res.body || '{}') };
};
const rEmpty = await call('POST', '/tide/api/attention/add', { label: '   ' });
const rBadW = await call('POST', '/tide/api/attention/add', { label: '新游上线', weight: 2 });
// 包含“插件”这种默认屏蔽词时，手动添加（skipBlock=true）仍应成功入库
const rAdd = await call('POST', '/tide/api/attention/add', { label: '开源插件发布', note: '关注更新动态', weight: 0.9 });
ok(rEmpty.status === 400 && rEmpty.data.error === 'missing-label', 'attention/add 拒绝空主题');
ok(rBadW.status === 400 && rBadW.data.error === 'bad-weight', 'attention/add 校验 weight 范围');
ok(rAdd.status === 200 && rAdd.data.ok === true && addedHooks.length === 1 && addedHooks[0].id === rAdd.data.id, 'attention/add 绕过自动抽取屏蔽词并触发向量钩子', JSON.stringify(rAdd));

const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
ok(clientSrc.includes("'/attention/add'") && clientSrc.includes('T.addAttention'), 'client.js 包含添加关注点表单与接口调用');

// 5) 端到端运行时：apply() 内回复开启热聊窗口、stay_silent 立即关窗
const tmpDir = mkdtempSync(join(tmpdir(), 'tide-win-e2e-'));
const prefsFile = join(tmpDir, 'qq-prefs.json');
writeFileSync(prefsFile, JSON.stringify({ sessionIds: { 'qqbot:100:group:PEER_G1': 'group-s1' } }));
process.env.CM_QQ_PREFS = prefsFile;
const { apply } = await import('../lib/index.js');
const hooks = new Map();
const toolSources = [];
const cleanups = [];
const fakeCtx = {
  on(name, fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
  effect(setup) { cleanups.push(setup()); },
  inject() {},
  tools: { include(src) { toolSources.push(src); return () => {}; } },
  get() { return null; },
};
let dbE2E;
try {
  await apply(fakeCtx, {
    scope: { mode: 'follow' },
    features: { routing: true, contextInject: false, statusPage: false, ingest: false, writePipeline: false },
    routing: { ambientReplyProbability: 0, conversationWindowMinutes: 3, conversationWindowMaxTurns: 4 },
    dbFile: join(tmpDir, 'e2e.db'),
    embedding: { enabled: false },
    janitor: { enabled: false },
  });
  const preStep = hooks.get('agent/pre-step')[0];
  const sessionEvents = hooks.get('session/event');
  const emitEvent = (ev) => sessionEvents.forEach((fn) => fn({ id: 'group-s1' }, ev));
  const runPre = (txt) => {
    const msgs = [{ role: 'user', content: [{ type: 'text', text: txt }] }];
    return preStep({ agent: { id: 'group-s1' }, turn: 1, step: 1, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }));
  };

  const dBefore = await runPre('[小明 (OPENID_A)] 随便聊两句');
  ok(dBefore.kind === 'enter' && Array.isArray(dBefore.messages) && dBefore.messages.length === 0, '端到端：未开口前普通消息空 enter 静默退出（不进模型）');

  const dDirect = await runPre('[小明 (OPENID_A)] 你在吗 (@you)');
  ok(dDirect.kind === 'enter' && dDirect.messages.length === 1, '端到端：被 @ 唤醒');
  emitEvent({ type: 'turn/start', data: { turn: 1 } });
  emitEvent({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '在的，怎么了？' }] } } });
  emitEvent({ type: 'turn/end', data: { turn: 1 } });

  const dFollowup = await runPre('[小明 (OPENID_A)] 真的假的？');
  ok(dFollowup.kind === 'enter' && dFollowup.messages.length === 1, '端到端：回复后热聊窗口开启，追问免 @ 进入模型');

  // 调用 stay_silent 后立即退回潜水态
  const staySilent = toolSources[0].get('stay_silent', { id: 'group-s1' });
  await staySilent.execute({ reason: 'not-talking-to-me' }, { agent: { id: 'group-s1' } });
  emitEvent({ type: 'turn/end', data: { turn: 2 } });
  const dAfterSilence = await runPre('[小明 (OPENID_A)] 你们继续');
  ok(dAfterSilence.kind === 'enter' && Array.isArray(dAfterSilence.messages) && dAfterSilence.messages.length === 0, '端到端：stay_silent 立即关闭热聊窗口，退回潜水态');
} finally {
  dbE2E?.close?.();
  for (const fn of cleanups.reverse()) fn?.();
  rmSync(tmpDir, { recursive: true, force: true });
}

db.close();
console.log(fail === 0 ? '\n全部通过' : `\n${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
