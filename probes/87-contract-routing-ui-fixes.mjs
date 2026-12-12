// 回归探针：Phase 2 & 3 宿主契约、QQ 入站、路由冷却/超时、设置校验与 UI/脚本修复
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../lib/db.js';
import { writeFact, deleteFact } from '../lib/facts.js';
import { appendEvent } from '../lib/events.js';
import { normalizeInbound } from '../lib/qqtext.js';
import { inboundBody, isImageOnly, isMetaText } from '../lib/prefilter.js';
import { dedupeKey } from '../lib/dedupe.js';
import { decideAmbient } from '../lib/route.js';
import { decideRoute, wakeStats } from '../lib/route-decision.js';
import { addAttention, attentionRowid, retireAttention } from '../lib/attention.js';
import { classifyByLlm } from '../lib/llmroute.js';
import { buildInjection, speakerIdsFor } from '../lib/inject.js';
import { setOverride } from '../lib/settings.js';
import { createApiHandler } from '../lib/api.js';
import { loadVec, ensureVecTables, putVector } from '../lib/vec.js';

const CACHE = fileURLToPath(new URL('../.cache/', import.meta.url));
mkdirSync(CACHE, { recursive: true });
const FILE = join(CACHE, 'probe-87-contracts.db');
for (const f of [FILE, FILE + '-wal', FILE + '-shm']) rmSync(f, { force: true });
const db = openDatabase(FILE);
const vecOk = loadVec(db);
if (vecOk) ensureVecTables(db);

let fail = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) fail++;
};

// 1) normalizeInbound & prefilter: dynamicCtx 前置媒体 + 引用 + 历史 (@you) 不误判 + 裸 '<' 不误杀
const imgFirst = '- Image: D:/My Shots/a 1.png\n\n[小明 (OPENID_A)] 这张不错 (@you)';
const n1 = inboundBody(imgFirst);
ok(n1.usable && n1.sender?.id === 'OPENID_A' && n1.mentioned === true, '前置 Image + 发送者 + @ 正确识别', JSON.stringify(n1));
ok(n1.body.includes('- Image: D:/My Shots/a 1.png') && n1.body.includes('这张不错'), '保留图片行与正文');

const complex =
  '[Chat history begins]\n[甲 (OPENID_B)] 小黑在吗 (@you)\n[Chat history ends]\n[Current message]\n' +
  '- Image: D:/My Shots/pure.png\n\n[Quoted message begins]\n引用 (@you)\n[Quoted message ends]\n[Current message]\n[乙 (OPENID_C)] [图片]';
const n2 = normalizeInbound(complex);
ok(n2.sender?.id === 'OPENID_C' && n2.mentioned === false && n2.media.length === 1, '复杂五层信封剥历史/引用后不误判 (@you)', JSON.stringify(n2));
ok(isImageOnly(n2.current) === true, '含空格路径的纯图消息识别为纯图');
ok(isImageOnly('- Image: C:/My Dir/shot 2.png') === true, 'IMAGE_LINE 支持含空格本地路径');
ok(!isMetaText('<3 爱心') && !isMetaText('<div>代码片段</div>') && isMetaText('<system-reminder>\nx'), '放行正常 < 开头的文本并拦截系统标签');

// 2) dedupeKey 区分群内不同发送者
const tWin = 1_700_000_001_000;
const kA = dedupeKey({ adapter: 'qq', peerId: 'PEER_G1', userId: 'OPENID_A', text: '好的', observedAt: tWin });
const kB = dedupeKey({ adapter: 'qq', peerId: 'PEER_G1', userId: 'OPENID_B', text: '好的', observedAt: tWin });
ok(kA !== kB, '不同发送者同短句在同窗口不被误合并');

// 3) decideAmbient 不被双高分记忆互减惩罚 + wakeStats 跨零点冷却 + attention-hit 走冷却 + embed 超时 + retireAttention 保 note 清向量
ok(decideAmbient({ top1: 0.62, top2: 0.615, high: 0.55, low: 0.42, marginThreshold: 0.02 }).label === 'relevant_ambient', 'decideAmbient 不因双记忆高分互减跌入灰区');

const dayStart = new Date();
dayStart.setHours(0, 0, 0, 0);
const yesterdayLast = dayStart.getTime() - 5 * 60_000; // 23:55
const afterMidnight = dayStart.getTime() + 2 * 60_000; // 00:02
appendEvent(db, {
  eventId: 'evt-wake-yday', eventType: 'route_decision',
  content: JSON.stringify({ label: 'relevant_ambient', reason: 'attention-hit' }),
  conversationKey: 'qq:PEER_G1', occurredAt: yesterdayLast,
});
const stMidnight = wakeStats(db, afterMidnight, 'qq:PEER_G1');
ok(stMidnight.count === 0 && stMidnight.lastAt === yesterdayLast, 'wakeStats 每日计数归零但 lastAt 跨零点保留用于冷却', JSON.stringify(stMidnight));

if (vecOk) {
  const DIM = 512;
  const v0 = new Float32Array(DIM);
  v0[0] = 1;
  const attId = addAttention(db, { kind: 'topic', label: '模型发布会', note: '值得关注的原有备注', weight: 0.9 });
  putVector(db, 'vec_attention', attentionRowid(db, attId), v0);
  const f = writeFact(db, {
    userId: 'OPENID_A', entityId: 'OPENID_A', assertedBy: 'OPENID_A', subjectId: 'OPENID_A',
    canonicalKey: 'owner.topic', subtype: 'preference', value: '发布会日程', provenanceTier: 'human_explicit',
  });
  putVector(db, 'vec_fact', f.versionRowid, v0);
  const rCool = await decideRoute({
    db, binding: { adapter: 'qq', scope: 'group', peerId: 'PEER_G1', conversationKey: 'qq:PEER_G1' },
    cfg: { routing: { high: 0.5, low: 0.3, attentionThreshold: 0.48, minWakeIntervalMinutes: 10, maxWakesPerDay: 20, budget: 1000, llmFallback: false, quietEnabled: false }, attention: { enabled: true } },
    text: '发布会几点开始', embedder: { embed: async () => [v0] }, vecReady: true, now: afterMidnight,
  });
  ok(rCool.action === 'reject' && rCool.reason === 'cooldown', 'attention-hit 同样受跨零点冷却约束', JSON.stringify(rCool));
  ok(db.prepare('SELECT hits FROM attention WHERE attention_id=?').get(attId).hits === 0, '冷却拦截时不误加 attention.hits');

  const rTimeout = await decideRoute({
    db, binding: { adapter: 'qq', scope: 'group', peerId: 'PEER_G1', conversationKey: 'qq:PEER_G1' },
    cfg: { routing: { high: 0.5, low: 0.3, budget: 1000, llmFallback: false, embedTimeoutMs: 40, quietEnabled: false }, attention: { enabled: false } },
    text: '会超时的一句', embedder: { embed: () => new Promise(() => {}) }, vecReady: true, now: afterMidnight,
  });
  ok(rTimeout.detail.embedError === true && rTimeout.action === 'reject', 'embedder 挂起时按 embedTimeoutMs 超时降级', JSON.stringify(rTimeout.detail));

  const ridAtt = attentionRowid(db, attId);
  retireAttention(db, attId, 'expired');
  const aRow = db.prepare('SELECT status, note FROM attention WHERE attention_id=?').get(attId);
  const vRow = db.prepare('SELECT rowid FROM vec_attention WHERE rowid=?').get(BigInt(ridAtt));
  ok(aRow.status === 'retired' && aRow.note === '值得关注的原有备注' && !vRow, 'retireAttention 不覆盖原 note 且清理 vec_attention');
}

// 4) llmroute 截断保留最新尾部上下文 & inject eventRelatedReserve 在 unifySessions:false 下生效 & speakerIdsFor GROUP BY
let capturedPrompt = '';
await classifyByLlm({
  complete: async (msgs) => { capturedPrompt = msgs[1].content; return 'uncertain'; },
  text: 'hi',
  context: 'OLD_HEADER_LINE\n' + 'x'.repeat(700) + '\nNEWEST_TAIL_LINE',
  maxChars: 120,
});
ok(capturedPrompt.includes('NEWEST_TAIL_LINE') && !capturedPrompt.includes('OLD_HEADER_LINE'), 'classifyByLlm 截取上下文尾部保留最新内容');

for (let i = 0; i < 6; i++) {
  appendEvent(db, { eventId: `recent-noise-${i}`, eventType: 'observation', content: `普通日常事件 ${i}`, conversationKey: 'qq:GROUP_INJ', scope: 'group', occurredAt: tWin + 1000 + i });
}
appendEvent(db, { eventId: 'same-hit', eventType: 'observation', content: '群里之前约定周六去露营', conversationKey: 'qq:GROUP_INJ', scope: 'group', occurredAt: tWin });
const inj = buildInjection({
  db,
  binding: { adapter: 'qq', scope: 'group', peerId: 'GROUP_INJ', conversationKey: 'qq:GROUP_INJ' },
  query: { text: '露营要带什么', userId: 'OPENID_A' },
  cfg: { unifySessions: false, recentDays: 365, eventLimit: 5, eventRelatedReserve: 2, eventMaxChars: 800 },
  now: tWin + 10_000,
});
ok(inj.events.some((e) => e.eventId === 'same-hit'), 'unifySessions:false 时 eventRelatedReserve 仍可预留给同会话命中');

db.prepare(`INSERT INTO raw_log(record_id,record_type,adapter,peer_id,user_id,conversation_key,dedupe_key,observed_at,payload) VALUES
  ('spk1','message','qq','GROUP_SPK','OPENID_1','qq:GROUP_SPK','d1',100,'a'),
  ('spk2','message','qq','GROUP_SPK','OPENID_1','qq:GROUP_SPK','d2',300,'b'),
  ('spk3','message','qq','GROUP_SPK','OPENID_2','qq:GROUP_SPK','d3',200,'c')`).run();
const spks = speakerIdsFor(db, { scope: 'group', peerId: 'GROUP_SPK', conversationKey: 'qq:GROUP_SPK' });
ok(spks.speakerIds.indexOf('OPENID_1') < spks.speakerIds.indexOf('OPENID_2'), 'speakerIdsFor 按每个发言人 MAX(observed_at) 排序');

// 5) settings.js 空串拒存 0 + api.js 状态码 + client.js 文案清理
ok(setOverride(db, 'routing.maxWakesPerDay', '').ok === false && setOverride(db, 'routing.maxWakesPerDay', '   ').ok === false, '数字配置空串不静默存为 0');
ok(setOverride(db, 'routing.maxWakesPerDay', '0').ok === true, '显式数字 0 仍合法');

const fApi = writeFact(db, { userId: 'OPENID_A', canonicalKey: 'owner.api_test', value: 'v1', provenanceTier: 'human_explicit' });
deleteFact(db, fApi.factId, { reason: 'setup' });
const handler = createApiHandler(db, { cfg: {} });
const call = async (method, url, body) => {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, url, headers: { host: '127.0.0.1:53322', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  });
  const res = { statusCode: 0, body: '', headersSent: false, writeHead(c) { this.statusCode = c; this.headersSent = true; }, end(s) { if (s) this.body += s; } };
  await handler(req, res);
  return { status: res.statusCode, data: JSON.parse(res.body || '{}') };
};
const rMissing = await call('POST', '/tide/api/facts/edit', { factId: 'non-existent', value: 'x' });
const rDeleted = await call('POST', '/tide/api/facts/edit', { factId: fApi.factId, value: 'x' });
const rDelAgain = await call('POST', '/tide/api/facts/delete', { factId: fApi.factId });
ok(rMissing.status === 404 && rMissing.data.ok === false, 'API /facts/edit not-found 返回 404 ok:false');
ok(rDeleted.status === 400 && rDeleted.data.ok === false && rDeleted.data.outcome === 'not-active', 'API /facts/edit not-active 返回 400 ok:false');
ok(rDelAgain.status === 200 && rDelAgain.data.ok === true && rDelAgain.data.outcome === 'already-deleted', 'API /facts/delete 重复删除幂等返回 200 ok:true');

const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
ok(!clientSrc.includes("['\"") && !clientSrc.includes("\"',"), 'client.js 无错位双引号');
ok(clientSrc.includes("'qqbot-allowlist-single'"), 'client.js 包含 qqbot-allowlist-single 文案');

// 6) doctor.mjs 不存在库时报错且不建空库
const tmpDir = mkdtempSync(join(tmpdir(), 'tide-doc-'));
const missingDb = join(tmpDir, 'nope.db');
let docFailed = false;
try {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url))], {
    env: { ...process.env, MEMORY_DB: missingDb }, encoding: 'utf8', stdio: 'pipe',
  });
} catch {
  docFailed = true;
}
ok(docFailed && !existsSync(missingDb), 'doctor.mjs 库不存在时非零退出且不建空库');
rmSync(tmpDir, { recursive: true, force: true });

// 7) index.js 关键契约接线检查
const idxSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
ok(!idxSrc.includes('stripReasoning'), 'index.js 下线空转开关 stripReasoning');
ok(idxSrc.includes('message?.toolCallId') && idxSrc.includes('message?.isError'), 'index.js 按真实 tool/result 契约取 toolCallId 与 isError');
ok(idxSrc.includes("ctx.on('agent/disposed'") && idxSrc.includes("ctx.on('session/disposed'"), 'index.js 监听 agent/disposed 与 session/disposed 清理状态');
ok(idxSrc.includes('presetForSession'), 'index.js 优先从宿主投影读取 agentPreset');
const curateSrc = readFileSync(new URL('../scripts/curate-report.mjs', import.meta.url), 'utf8');
ok(curateSrc.includes('distanceToCosine('), 'curate-report.mjs 使用 distanceToCosine');

// 8) 确认 schema 兼容：未知旧配置键不导致 getOverrides 崩溃
db.prepare("INSERT INTO settings(key, value, updated_at) VALUES ('context.stripReasoning', '1', 1)").run();
const rSettings = await call('GET', '/tide/api/settings');
ok(rSettings.status === 200 && rSettings.data.ok === true, '库中残留旧 context.stripReasoning 键时 /settings 仍正常响应');

db.close();
console.log(fail === 0 ? '\n全部通过' : `\n${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
