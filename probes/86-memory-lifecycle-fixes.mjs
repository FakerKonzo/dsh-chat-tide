// 回归探针：Phase 1 核心存储 / 抽取重试 / 静音状态机 / 作用域生命周期修复
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../lib/db.js';
import { writeFact, confirmFact, editFact, deleteFact, getCurrentFact } from '../lib/facts.js';
import { appendEvent, appendRawLog, deleteEvent } from '../lib/events.js';
import { backfillVectors, runJanitor } from '../lib/janitor.js';
import { resolveConflict } from '../lib/conflict.js';
import { mergeCandidates } from '../lib/merge.js';
import { extractItems, parseExtraction } from '../lib/extract.js';
import { findMissedExtractions, runRepairExtractions } from '../lib/repair.js';
import { createEgress } from '../lib/egress.js';
import { loadVec, ensureVecTables, putVector } from '../lib/vec.js';
import { addAlias } from '../lib/people.js';

const CACHE = fileURLToPath(new URL('../.cache/', import.meta.url));
mkdirSync(CACHE, { recursive: true });
const FILE = join(CACHE, 'probe-86-lifecycle.db');
for (const f of [FILE, FILE + '-wal', FILE + '-shm']) rmSync(f, { force: true });
const db = openDatabase(FILE);
const vecOk = loadVec(db);
if (vecOk) ensureVecTables(db);

let fail = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) fail++;
};

const DIM = 512;
const mkVec = (i) => {
  const v = new Float32Array(DIM);
  v[i] = 1;
  return v;
};

// 1) editFact: 旧版本置 superseded + 清旧向量 + 规则不设 pending + duplicate-key 拦截
const f1 = writeFact(db, {
  userId: 'OPENID_A', entityId: 'OPENID_A', assertedBy: 'OPENID_A', subjectId: 'OPENID_A',
  canonicalKey: 'owner.drink', subtype: 'preference', value: '美式咖啡', provenanceTier: 'human_explicit',
});
if (vecOk) putVector(db, 'vec_fact', f1.versionRowid, mkVec(0));
const ed1 = editFact(db, f1.factId, { value: '手冲咖啡' });
ok(ed1.outcome === 'updated' && ed1.version === 2, 'editFact 写新版本');
const v1 = db.prepare('SELECT status, valid_to FROM fact_version WHERE fact_id=? AND version=1').get(f1.factId);
const v2 = db.prepare('SELECT rowid, status, embedding_pending FROM fact_version WHERE fact_id=? AND version=2').get(f1.factId);
ok(v1.status === 'superseded' && v1.valid_to > 0, 'editFact 将旧版本置 superseded 并写 valid_to', JSON.stringify(v1));
ok(v2.status === 'active' && v2.embedding_pending === 1, 'editFact 对非规则新版本置 embedding_pending=1');
if (vecOk) {
  const oldVec = db.prepare('SELECT rowid FROM vec_fact WHERE rowid=?').get(BigInt(f1.versionRowid));
  ok(!oldVec, 'editFact 删除旧版本向量');
}

// rule 改值（appliesTo 未传）不得置 embedding_pending=1
const r1 = writeFact(db, {
  userId: 'OPENID_A', entityId: 'OPENID_A', assertedBy: 'OPENID_A', subjectId: 'OPENID_A',
  canonicalKey: 'rule.tone', subtype: 'rule', value: '简洁回答', provenanceTier: 'human_explicit', appliesTo: 'group',
});
const rEd = editFact(db, r1.factId, { value: '保持简洁' });
const rv2 = db.prepare('SELECT embedding_pending FROM fact_version WHERE fact_id=? AND version=2').get(r1.factId);
ok(rEd.outcome === 'updated' && rv2.embedding_pending === 0, 'editFact 编辑 rule 不置 embedding_pending=1');

// writeFact replace 保留/更新 applies_to
const rRep = writeFact(db, {
  userId: 'OPENID_A', entityId: 'OPENID_A', assertedBy: 'OPENID_A', subjectId: 'OPENID_A',
  canonicalKey: 'rule.tone', subtype: 'rule', value: '私聊也简洁', provenanceTier: 'human_explicit', appliesTo: 'private',
  occurredAt: Date.now() + 1000,
});
ok(rRep.outcome === 'replaced' && db.prepare('SELECT applies_to a FROM fact WHERE fact_id=?').get(r1.factId).a === 'private', 'writeFact replace 更新 applies_to');

// editFact 改分类为已存在的 (key, subtype) 不炸 UNIQUE，返回 invalid:duplicate-key
writeFact(db, {
  userId: 'OPENID_A', entityId: 'OPENID_A', assertedBy: 'OPENID_A', subjectId: 'OPENID_A',
  canonicalKey: 'owner.drink', subtype: 'profile', value: '咖啡党', provenanceTier: 'human_explicit',
});
const dupSub = editFact(db, f1.factId, { subtype: 'profile' });
ok(dupSub.outcome === 'invalid' && dupSub.error === 'duplicate-key', 'editFact 冲突分类改写返回 duplicate-key');

// editFact 改成 rule 时清向量与 pending
if (vecOk) putVector(db, 'vec_fact', v2.rowid, mkVec(1));
const toRule = editFact(db, f1.factId, { subtype: 'rule' });
ok(toRule.outcome === 'updated', 'editFact 改成 rule 成功');
if (vecOk) {
  ok(!db.prepare('SELECT rowid FROM vec_fact WHERE rowid=?').get(BigInt(v2.rowid)), 'editFact 改成 rule 时清 vec_fact');
}
ok(db.prepare('SELECT max(embedding_pending) p FROM fact_version WHERE fact_id=?').get(f1.factId).p === 0, 'editFact 改成 rule 时清 embedding_pending');

// 2) janitor: backfillVectors 跳过 rule 并使用 surface，runJanitor 清理 rule 孤儿向量
const fSurf = writeFact(db, {
  userId: 'OPENID_A', entityId: 'OPENID_A', assertedBy: 'OPENID_A', subjectId: 'OPENID_A',
  canonicalKey: 'owner.food', subtype: 'preference', value: '面食', evidence: '我平时特别爱吃兰州拉面', provenanceTier: 'human_explicit',
});
const ruleRowid = db.prepare('SELECT rowid FROM fact_version WHERE fact_id=? AND version=3').get(r1.factId).rowid;
if (vecOk) {
  putVector(db, 'vec_fact', ruleRowid, mkVec(2));
  db.prepare('UPDATE fact_version SET embedding_pending=1 WHERE fact_id=? AND version=3').run(r1.factId);
  const embeddedInputs = [];
  const bf = await backfillVectors(db, {
    embedder: { embed: async (arr) => { embeddedInputs.push(...arr); return [mkVec(3)]; } },
    putVector, table: 'vec_fact',
  });
  ok(bf.done === 2 && !embeddedInputs.some((t) => t.includes('私聊也简洁') || t.includes('手冲咖啡')), 'backfillVectors 跳过 rule 事实', JSON.stringify(bf));
  ok(embeddedInputs.includes('我平时特别爱吃兰州拉面'), 'backfillVectors 使用 surface 文本做嵌入', JSON.stringify(embeddedInputs));
  const jrep = runJanitor(db);
  ok(jrep.orphanVectors.facts >= 1 && !db.prepare('SELECT rowid FROM vec_fact WHERE rowid=?').get(BigInt(ruleRowid)), 'runJanitor 清理 rule 向量');
}

// 3) deleteFact / deleteEvent 幂等 & resolveConflict(keep:'b') & mergeCandidates 过滤 superseded
ok(deleteFact(db, fSurf.factId, { reason: 'r1' }).outcome === 'deleted', 'deleteFact 首次删除');
ok(deleteFact(db, fSurf.factId, { reason: 'r2' }).outcome === 'already-deleted', 'deleteFact 重复删除幂等不撞墓碑主键');
const ev1 = appendEvent(db, { eventId: 'ev-del-1', eventType: 'observation', content: '测试删除事件', conversationKey: 'qq:PEER_G1', occurredAt: Date.now() });
ok(deleteEvent(db, ev1, { reason: 'e1' }).outcome === 'deleted', 'deleteEvent 首次删除');
ok(deleteEvent(db, ev1, { reason: 'e2' }).outcome === 'already-deleted', 'deleteEvent 重复删除幂等');

const tBase = Date.now();
const ca = writeFact(db, {
  userId: 'OPENID_B', entityId: 'OPENID_B', assertedBy: 'OPENID_B', subjectId: 'OPENID_B',
  canonicalKey: 'other.city', subtype: 'profile', value: '成都', provenanceTier: 'human_explicit', occurredAt: tBase,
});
const cb = writeFact(db, {
  userId: 'OPENID_B', entityId: 'OPENID_B', assertedBy: 'OPENID_B', subjectId: 'OPENID_B',
  canonicalKey: 'other.city', subtype: 'profile', value: '重庆', provenanceTier: 'agent_inferred', occurredAt: tBase + 10,
});
ok(cb.outcome === 'conflicted', '造出待确认冲突');
const rc = resolveConflict(db, `conf-${cb.factId}`, { keep: 'b', by: 'test' });
ok(rc.ok === true && getCurrentFact(db, ca.factId).status === 'superseded' && getCurrentFact(db, cb.factId).status === 'active', 'resolveConflict(keep:b) 正确让位旧 active 并晋升 b');
const merged = mergeCandidates([getCurrentFact(db, ca.factId), getCurrentFact(db, cb.factId)]);
ok(merged.primary?.value === '重庆' && merged.alternatives.length === 0, 'mergeCandidates 过滤 superseded');

// 4) extractItems refKey + throwOnError + repair graceMs / fail-skip / rule skip
const pe = parseExtraction(JSON.stringify({ attention: [{ label: '毕业论文', refKey: 'owner.thesis', weight: 0.8 }] }));
ok(pe.attention[0]?.refKey === 'owner.thesis', 'normalizeAttention 保留 refKey');

let threw = false;
try {
  await extractItems({ complete: async () => { throw new Error('net'); }, text: '我喜欢喝美式咖啡', userId: 'OPENID_A', throwOnError: true });
} catch {
  threw = true;
}
ok(threw === true, 'extractItems(throwOnError:true) 抛出调用失败');
const nonThrow = await extractItems({ complete: async () => { throw new Error('net'); }, text: '我喜欢喝美式咖啡', userId: 'OPENID_A' });
ok(nonThrow.failed === true && nonThrow.facts.length === 0, 'extractItems 默认失败返回 failed:true 且不抛');

const oldTs = Date.now() - 120_000;
const freshTs = Date.now();
appendRawLog(db, { recordId: 'rep-old', recordType: 'message', adapter: 'qq', peerId: 'PEER_G1', userId: 'OPENID_A', conversationKey: 'qq:PEER_G1', payload: '我喜欢下象棋啊', observedAt: oldTs, correlationId: 's-old:1' });
appendRawLog(db, { recordId: 'rep-new', recordType: 'message', adapter: 'qq', peerId: 'PEER_G1', userId: 'OPENID_A', conversationKey: 'qq:PEER_G1', payload: '我喜欢喝乌龙茶啊', observedAt: freshTs, correlationId: 's-new:1' });
const missedWithGrace = findMissedExtractions(db, { graceMs: 60_000, now: freshTs });
ok(missedWithGrace.some((m) => m.correlationId === 's-old:1') && !missedWithGrace.some((m) => m.correlationId === 's-new:1'), 'findMissedExtractions 遵守 graceMs 宽限期');

const repFail = await runRepairExtractions(db, { complete: async () => { throw new Error('503'); }, graceMs: 60_000, now: freshTs });
ok(repFail.attempted === 1 && db.prepare("SELECT count(*) c FROM event WHERE event_type='memory_extract' AND correlation_id='s-old:1'").get().c === 0, 'repair 模型失败时不写 memory_extract');

addAlias(db, 'legacy.chess', 'pref.owner.chess');
const embeddedRepairs = [];
const ownerIds = new Set(['OPENID_A']);
const repOk = await runRepairExtractions(db, {
  ownerIds,
  graceMs: 60_000,
  now: freshTs,
  embedEvent: (rid, t) => embeddedRepairs.push({ rid, t }),
  complete: async () => JSON.stringify({
    facts: [
      { canonicalKey: 'legacy.chess', subtype: 'preference', value: '喜欢下象棋', evidence: '我喜欢下象棋啊' },
      { canonicalKey: 'rule.short', subtype: 'rule', value: '短一点', evidence: '我喜欢下象棋啊' },
    ],
    events: [{ content: '提到喜欢象棋' }],
  }),
});
const repairedFact = db.prepare("SELECT canonical_key, subtype FROM fact WHERE canonical_key='pref.owner.chess'").get();
const repairedRulePending = db.prepare("SELECT fv.embedding_pending p FROM fact f JOIN fact_version fv ON fv.fact_id=f.fact_id WHERE f.canonical_key='rule.short'").get();
ok(repOk.facts === 2 && Boolean(repairedFact) && repairedRulePending?.p === 0 && embeddedRepairs.length === 1, 'repair 走规范键、跳过 rule pending 并补嵌入 observation');

// 5) egress.observe: 离域后 turn/end 仍清 silent generation
let bindNow = true;
const eg = createEgress({ isBindable: () => bindNow, cfg: { holdTextOnSilence: true }, log: () => {} });
eg.observe('sess-1', { type: 'turn/start', data: { turn: 1 } });
eg.declareSilent('sess-1');
bindNow = false;
eg.observe('sess-1', { type: 'turn/end', data: { turn: 1 } });
ok(eg.get('sess-1').silent === false, 'egress.observe 在 !isBindable 时 turn/end 仍清理 silent');

// 6) scope.js: workspace 路径归一 + all/preset 保留 QQ binding + readQqBindings 缓存先于读盘与降级回退 + parseSender 剥媒体前缀
const tmpDir = mkdtempSync(join(tmpdir(), 'tide-scope-'));
const prefsFile = join(tmpDir, 'prefs.json');
writeFileSync(prefsFile, JSON.stringify({ sessionIds: { 'qqbot:100:group:PEER_G1': 'qq-s1' } }));
process.env.CM_QQ_PREFS = prefsFile;
const { resolveSession, parseSender, readQqBindings } = await import('../lib/scope.js');
const bAll = resolveSession({ id: 'qq-s1' }, { mode: 'all' });
const bPre = resolveSession({ id: 'qq-s1', agentPreset: 'tide-chat' }, { mode: 'preset', presets: ['tide-chat'] });
ok(bAll?.adapter === 'qq' && bPre?.adapter === 'qq', 'all 与 preset 模式保留 QQ binding');
const wsWin = resolveSession({ id: 'local-w1', cwd: 'D:\\Projects\\Demo\\' }, { mode: 'workspace', cwd: 'd:/projects/demo' });
if (process.platform === 'win32') ok(wsWin?.adapter === 'local', 'Windows workspace 忽略大小写和斜杠差异');
else ok(true, '非 Windows 跳过大小写测试');
const psImg = parseSender('- Image: C:/shot 1.png\n\n[小明 (OPENID_A)] 看看', { scope: 'group', peerId: 'PEER_G1' });
ok(psImg.userId === 'OPENID_A' && psImg.attribution === 'sender', 'parseSender 剥掉前置 - Image 行后认出发送者');
ok(readQqBindings().get('qq-s1')?.peerId === 'PEER_G1', 'readQqBindings 读入缓存');

db.close();
rmSync(tmpDir, { recursive: true, force: true });
console.log(fail === 0 ? '\n全部通过' : `\n${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
