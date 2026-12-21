// 0.7.1 回归探针：occurredAt 钳制、entityId 收口与读兼容、本地会话唯一主人归属、
// 受控备份落盘端点、规矩预算与告警可观测性、0.7.1 一次性幂等迁移脚本。
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../lib/db.js';
import { clampOccurredAt, normalizeTimestampMs, MAX_FUTURE_SKEW_MS, MAX_EVENT_PAST_MS } from '../lib/time.js';
import { appendEvent, appendRawLog } from '../lib/events.js';
import { writeFact, getCandidates, normalizeEntityId } from '../lib/facts.js';
import { extractItems } from '../lib/extract.js';
import { runRepairExtractions } from '../lib/repair.js';
import { parseSender, singleOwnerId } from '../lib/scope.js';
import { buildInjection } from '../lib/inject.js';
import { measureRuleBudgets, renderRuleSection } from '../lib/prompt.js';
import { saveBackup } from '../lib/transfer.js';
import { createApiHandler } from '../lib/api.js';
import { renderStatusHtml } from '../lib/status-page.js';
import { setOverride } from '../lib/settings.js';
import { apply } from '../lib/index.js';
import { planMigration071, applyMigration071 } from '../scripts/migrate-071.mjs';

const CACHE = fileURLToPath(new URL('../.cache/probe-v071/', import.meta.url));
rmSync(CACHE, { recursive: true, force: true });
mkdirSync(CACHE, { recursive: true });

let fail = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) fail++;
};

function nodeReq({ method = 'GET', url = '/', host = '127.0.0.1:53322', origin, contentType, body } = {}) {
  const headers = { host };
  if (origin !== undefined) headers.origin = origin;
  if (contentType !== undefined) headers['content-type'] = contentType;
  const req = { method, url, headers };
  req[Symbol.asyncIterator] = async function* () {
    if (body === undefined || body === null) return;
    yield Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  };
  return req;
}

function nodeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(code, hdrs) {
      this.statusCode = code;
      this.headers = hdrs || {};
      this.headersSent = true;
      return this;
    },
    end(chunk) {
      if (chunk != null) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      return this;
    },
    destroy() {},
  };
}

const NOW = Date.UTC(2026, 11, 21, 5, 0, 0);
const FUTURE_2027 = Date.UTC(2027, 0, 17, 2, 0, 0);
const OLD_2025 = NOW - 300 * 86_400_000;
const TOO_OLD_EVENT = NOW - 400 * 86_400_000;
const OLD_1999 = Date.UTC(1999, 5, 1, 0, 0, 0);

// ── 1. clampOccurredAt & normalizeTimestampMs ──
const secStamp = Math.floor((NOW - 3600_000) / 1000);
ok(normalizeTimestampMs(secStamp) === secStamp * 1000, '秒级时间戳自动换算为毫秒');
ok(normalizeTimestampMs(-5) === null && normalizeTimestampMs(0) === null && normalizeTimestampMs('bad') === null, '非法或非正时间戳返回 null');
ok(clampOccurredAt(NOW + 5 * 60_000, { observedAt: NOW, kind: 'event' }) === NOW + 5 * 60_000, '10 分钟容忍内的时间不被钳制');
let clampedReason = null;
const futureClamped = clampOccurredAt(FUTURE_2027, { observedAt: NOW, kind: 'event', onClamped: (i) => { clampedReason = i.reason; } });
ok(futureClamped === NOW && clampedReason === 'future', '未来日期事件回退到 observedAt', JSON.stringify({ futureClamped, clampedReason }));
ok(clampOccurredAt(OLD_2025, { observedAt: NOW, kind: 'event' }) === OLD_2025, '366 天内的历史事件保留原时间');
ok(clampOccurredAt(TOO_OLD_EVENT, { observedAt: NOW, kind: 'event' }) === NOW, '早于 366 天的事件回退到 observedAt');
ok(clampOccurredAt(Date.UTC(2023, 10, 14), { observedAt: NOW, kind: 'fact' }) === Date.UTC(2023, 10, 14), '事实保留 2000 年后的旧日期');
ok(clampOccurredAt(OLD_1999, { observedAt: NOW, kind: 'fact' }) === NOW, '早于 2000 年的异常事实时间回退到 observedAt');
ok(clampOccurredAt(FUTURE_2027, { observedAt: NOW, kind: 'fact' }) === NOW, '未来事实时间回退到 observedAt');

// ── 2. 写入边界（extractItems / appendEvent / writeFact / repair）+ entityId 收口 ──
const db = openDatabase(join(CACHE, 'core.db'));

// 2a. extractItems 忽略模型自填 entityId='owner' 且钳制未来日期
const ext = await extractItems({
  now: NOW,
  userId: 'OPENID_OWNER_01',
  subjectId: 'OPENID_OWNER_01',
  assertedBy: 'OPENID_OWNER_01',
  sourceRecordId: 'raw-1',
  isOwner: true,
  text: '我每天都要写日报，另外昨天吃了牛肉面',
  complete: async () => JSON.stringify({
    facts: [
      { canonicalKey: 'todo.owner.daily_report', subtype: 'todo', value: '每天写日报', entityId: 'owner', occurredAt: FUTURE_2027, evidence: '我每天都要写日报' },
      { canonicalKey: 'self.persona', subtype: 'self', value: '喜欢蓝色', entityId: 'OPENID_OWNER_01', evidence: '我每天都要写日报' },
    ],
    events: [
      { content: '昨天吃了牛肉面', occurredAt: FUTURE_2027 },
    ],
    attention: [],
  }),
});
const todoFact = ext.facts.find((f) => f.canonicalKey === 'todo.owner.daily_report');
const selfFact = ext.facts.find((f) => f.canonicalKey === 'self.persona');
ok(todoFact?.entityId === 'OPENID_OWNER_01', '非 self 事实忽略模型填写的 owner，锚定到 uid', todoFact?.entityId);
ok(todoFact?.provenanceTier === 'human_explicit', '锚定后不再误降级 provenanceTier', todoFact?.provenanceTier);
ok(todoFact?.occurredAt === NOW, '抽取事实的未来 occurredAt 被钳制到 now', String(todoFact?.occurredAt));
ok(selfFact?.entityId === 'assistant' && selfFact?.subjectId === 'assistant', 'self 事实固定 entityId/subjectId=assistant');
ok(ext.events[0]?.occurredAt === NOW, '抽取事件的未来 occurredAt 被钳制到 now', String(ext.events[0]?.occurredAt));
ok(ext.clampedDates?.length === 2, 'clampedDates 记录被钳制条数', String(ext.clampedDates?.length));

// 2b. appendEvent 与 writeFact 底层写入边界也钳制
appendEvent(db, {
  eventId: 'evt-direct-future',
  eventType: 'observation',
  content: '直接写入未来日期事件',
  conversationKey: 'local:s1',
  occurredAt: FUTURE_2027,
  observedAt: NOW,
});
const directEv = db.prepare("SELECT occurred_at FROM event WHERE event_id='evt-direct-future'").get();
ok(directEv?.occurred_at === NOW, 'appendEvent 边界钳制未来日期', String(directEv?.occurred_at));

const wf1 = writeFact(db, {
  userId: 'OPENID_OWNER_01',
  entityId: 'owner',
  canonicalKey: 'owner.coffee',
  subtype: 'preference',
  value: '喝美式',
  provenanceTier: 'human_explicit',
  occurredAt: FUTURE_2027,
  observedAt: NOW,
});
const wf2 = writeFact(db, {
  userId: 'OPENID_OWNER_01',
  entityId: 'OPENID_OWNER_01',
  canonicalKey: 'owner.coffee',
  subtype: 'preference',
  value: '喝手冲',
  provenanceTier: 'human_explicit',
  occurredAt: NOW + 1000,
  observedAt: NOW + 1000,
});
const coffeeRows = db.prepare("SELECT fact_id, entity_id, occurred_at FROM fact WHERE canonical_key='owner.coffee' AND status='active'").all();
ok(wf1.outcome === 'created' && wf2.outcome === 'replaced' && coffeeRows.length === 1, 'entityId 收口后 owner 与 uid 落到同一条 active 事实', JSON.stringify({ wf1: wf1.outcome, wf2: wf2.outcome, count: coffeeRows.length }));
ok(coffeeRows[0]?.entity_id === 'OPENID_OWNER_01', '落库 entity_id 为 uid');

// 2c. getCandidates 兼容旧传参（entityId='owner' 查已归一库，以及未迁移旧库回退）
ok(getCandidates(db, { userId: 'OPENID_OWNER_01', entityId: 'owner', canonicalKey: 'owner.coffee' }).length === 1, 'getCandidates 兼容传入 entityId=owner 命中已归一事实');
db.prepare(
  `INSERT INTO fact(fact_id,user_id,entity_id,canonical_key,subtype,status,current_version,provenance_tier,observed_at,updated_at)
   VALUES ('fact-legacy-1','OPENID_OWNER_01','legacy_alias','owner.legacy','profile','active',1,'human_explicit',?,?)`,
).run(NOW, NOW);
db.prepare(
  `INSERT INTO fact_version(fact_id,version,value,status,observed_at,created_at) VALUES ('fact-legacy-1',1,'旧库遗留值','active',?,?)`,
).run(NOW, NOW);
ok(getCandidates(db, { userId: 'OPENID_OWNER_01', entityId: 'legacy_alias', canonicalKey: 'owner.legacy' })[0]?.value === '旧库遗留值', '未迁移旧库按原 entityId 回退仍可命中');
ok(normalizeEntityId({ userId: 'U1', entityId: 'owner', subtype: 'profile' }) === 'U1' && normalizeEntityId({ userId: 'U1', entityId: 'U1', subtype: 'self' }) === 'assistant', 'normalizeEntityId 规则正确');

// ── 3. 本地会话唯一主人归属（scope / repair / inject） ──
ok(singleOwnerId(new Set()) === null, '无主人返回 null');
ok(singleOwnerId(new Set(['OPENID_OWNER_01'])) === 'OPENID_OWNER_01', '唯一主人返回 ID');
ok(singleOwnerId(new Set(['OPENID_OWNER_01', 'OPENID_OWNER_02'])) === null, '多主人返回 null（保持隔离）');

const localBinding = { adapter: 'local', peerId: 'session-local-1', scope: 'local', conversationKey: 'local:session-local-1' };
ok(parseSender('明天提醒我开会', localBinding, { ownerIds: new Set(['OPENID_OWNER_01']) }).userId === 'OPENID_OWNER_01', 'parseSender 本地会话唯一主人归主人');
ok(parseSender('明天提醒我开会', localBinding, { ownerIds: new Set(['OPENID_OWNER_01', 'OPENID_OWNER_02']) }).userId === 'session-local-1', 'parseSender 多主人回退会话 ID');
ok(parseSender('明天提醒我开会', localBinding, { ownerIds: new Set() }).userId === 'session-local-1', 'parseSender 无主人回退会话 ID');

// repair 链路：未来日期钳制 + 本地会话归属唯一主人
appendRawLog(db, {
  recordId: 'raw-repair-local-1',
  recordType: 'message',
  adapter: 'local',
  peerId: 'session-local-1',
  userId: 'session-local-1',
  conversationKey: 'local:session-local-1',
  payload: '我每天晚上十点复盘，昨天去了图书馆',
  observedAt: NOW,
  correlationId: 'session-local-1:1',
});
const repairWarns = [];
const rep = await runRepairExtractions(db, {
  now: NOW,
  ownerIds: new Set(['OPENID_OWNER_01']),
  log: (level, kind, detail) => { if (level === 'warn') repairWarns.push({ kind, detail }); },
  complete: async () => JSON.stringify({
    facts: [{ canonicalKey: 'rule.evening.review', subtype: 'rule', value: '晚上十点复盘', evidence: '我每天晚上十点复盘' }],
    events: [{ content: '昨天去了图书馆', occurredAt: FUTURE_2027 }],
  }),
});
const repEvent = db.prepare("SELECT user_id, scope, occurred_at FROM event WHERE event_id='evt-obs-repair-session-local-1:1-0'").get();
const repFact = db.prepare("SELECT user_id, entity_id, scope FROM fact WHERE canonical_key='rule.evening.review' AND status='active'").get();
ok(rep.events === 1 && repEvent?.occurred_at === NOW && repEvent?.user_id === 'OPENID_OWNER_01' && repEvent?.scope === 'local', 'repair 钳制未来事件并归属唯一主人（保留 scope=local）', JSON.stringify(repEvent));
ok(rep.facts === 1 && repFact?.user_id === 'OPENID_OWNER_01' && repFact?.entity_id === 'OPENID_OWNER_01' && repFact?.scope === 'local', 'repair 本地会话唯一主人可写规矩并归属主人', JSON.stringify(repFact));
ok(repairWarns.some((w) => w.kind === 'occurred-at-clamped'), 'repair 钳制事件时记录 occurred-at-clamped 告警');

// inject 链路：全新本地会话（raw_log 为空）也能在唯一主人时注入主人私聊/本地事实
const freshLocal = { adapter: 'local', peerId: 'session-fresh-99', scope: 'local', conversationKey: 'local:session-fresh-99' };
const injOwner = buildInjection({
  db,
  binding: freshLocal,
  payload: { messages: [{ role: 'user', content: [{ type: 'text', text: '我平时喝什么咖啡' }] }] },
  cfg: { maxChars: 1200 },
  ownerIds: new Set(['OPENID_OWNER_01']),
  now: NOW + 2000,
});
const injNoOwner = buildInjection({
  db,
  binding: freshLocal,
  payload: { messages: [{ role: 'user', content: [{ type: 'text', text: '我平时喝什么咖啡' }] }] },
  cfg: { maxChars: 1200 },
  ownerIds: new Set(),
  now: NOW + 2000,
});
ok(injOwner.factBlock.includes('喝手冲'), '全新本地会话在唯一主人时共享主人事实');
ok(!injNoOwner.factBlock.includes('喝手冲'), '无主人时本地会话不混入他人事实');

// ── 4. 规矩预算、状态页与 POST /tide/api/backup/save ──
writeFact(db, { userId: 'OPENID_OWNER_01', canonicalKey: 'rule.alpha', subtype: 'rule', value: '甲'.repeat(45), appliesTo: 'any', provenanceTier: 'human_explicit' });
writeFact(db, { userId: 'OPENID_OWNER_01', canonicalKey: 'rule.beta', subtype: 'rule', value: '乙'.repeat(45), appliesTo: 'local', provenanceTier: 'human_explicit' });
writeFact(db, { userId: 'OPENID_OWNER_01', canonicalKey: 'rule.gamma', subtype: 'rule', value: '丙'.repeat(45), appliesTo: 'group', provenanceTier: 'human_explicit' });
const budget = measureRuleBudgets(db, { maxChars: 120 });
ok(budget.scopes.local.dropped > 0 && budget.scopes.local.status === 'truncated', 'measureRuleBudgets 检出 local 截断', JSON.stringify(budget.scopes.local));
ok(budget.worstStatus === 'truncated', 'worstStatus 反映最严重场景', budget.worstStatus);
const sec = renderRuleSection(db, { scope: 'local' }, { maxChars: 120 });
ok(sec.usedChars > 0 && sec.scope === 'local' && sec.ratio > 0, 'renderRuleSection 返回 usedChars / scope / ratio');

// 受控备份与滚动保留
const backupDir = join(CACHE, 'backups');
mkdirSync(backupDir, { recursive: true });
const manualFile = join(backupDir, 'manual-keep.db');
writeFileSync(manualFile, 'do-not-delete');
const b1 = saveBackup(db, { dir: backupDir, maxKeep: 2, label: 'Tidy Run #1' });
const b2 = saveBackup(db, { dir: backupDir, maxKeep: 2, label: 'tidy-2' });
const b3 = saveBackup(db, { dir: backupDir, maxKeep: 2, label: 'tidy-3' });
ok(b1.ok && b2.ok && b3.ok, 'saveBackup 连续 3 次均成功');
ok(b3.sha256?.length === 64 && b3.size > 0 && b3.facts >= 1, 'saveBackup 返回 sha256 / size / facts', JSON.stringify({ len: b3.sha256?.length, size: b3.size, facts: b3.facts }));
ok(b3.retained === 2 && b3.pruned === 1, '滚动保留 maxKeep=2 清理最老 1 份', JSON.stringify({ retained: b3.retained, pruned: b3.pruned }));
ok(existsSync(manualFile), '滚动清理不误删手工备份文件');
const retainedFiles = readdirSync(backupDir).filter((n) => n.startsWith('tide-backup-') && n.endsWith('.db'));
ok(retainedFiles.length === 2, '磁盘上只剩 2 份 tide-backup-*.db', JSON.stringify(retainedFiles));

// HTTP API：POST /tide/api/backup/save + GET /tide/api/overview + status-page
const dbFile = join(CACHE, 'core.db');
const mockWarns = [{ at: NOW, level: 'warn', kind: 'rule-truncated', detail: { scope: 'local', dropped: 1 } }];
setOverride(db, 'context.ruleMaxChars', '200');
const api = createApiHandler(db, { dbFile, cfg: {}, getRecentWarns: () => ({ total: 3, recent: mockWarns }) });
const callApi = async (opts) => {
  const res = nodeRes();
  await api(nodeReq(opts), res);
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
};

const ov = await callApi({ method: 'GET', url: '/tide/api/overview' });
ok(ov.status === 200 && ov.body.ruleBudget?.limit === 200 && ov.body.warnCount === 3 && ov.body.recentWarns?.length === 1,
  'GET /tide/api/overview 返回 ruleBudget（读覆盖上限）与 recentWarns', JSON.stringify({ limit: ov.body.ruleBudget?.limit, warnCount: ov.body.warnCount }));

const badPath = await callApi({ method: 'POST', url: '/tide/api/backup/save', contentType: 'application/json', body: JSON.stringify({ path: 'C:/evil.db' }) });
ok(badPath.status === 400 && badPath.body.error === 'custom-path-not-allowed', 'POST /backup/save 拒绝自定义 path', JSON.stringify(badPath));
const badDir = await callApi({ method: 'POST', url: '/tide/api/backup/save', contentType: 'application/json', body: JSON.stringify({ dir: '/tmp' }) });
ok(badDir.status === 400 && badDir.body.error === 'custom-path-not-allowed', 'POST /backup/save 拒绝自定义 dir');
const badKeep = await callApi({ method: 'POST', url: '/tide/api/backup/save', contentType: 'application/json', body: JSON.stringify({ maxKeep: 0 }) });
ok(badKeep.status === 400 && badKeep.body.error === 'bad-max-keep', 'POST /backup/save 拒绝非法 maxKeep');
const crossOrig = await callApi({ method: 'POST', url: '/tide/api/backup/save', origin: 'http://evil.example.com', contentType: 'application/json', body: '{}' });
ok(crossOrig.status === 403, 'POST /backup/save 拒绝跨站 Origin');
const saved = await callApi({ method: 'POST', url: '/tide/api/backup/save', contentType: 'application/json', body: JSON.stringify({ label: 'cron-tidy', maxKeep: 5 }) });
ok(saved.status === 200 && saved.body.ok && existsSync(saved.body.path) && saved.body.filename.includes('cron-tidy'),
  'POST /backup/save 受控落盘成功', JSON.stringify({ status: saved.status, filename: saved.body.filename, size: saved.body.size }));

const html = renderStatusHtml(db, { dbFile, cfg: {}, getRecentWarns: () => ({ total: 3, recent: mockWarns }) });
ok(html.includes('规矩预算') && html.includes('近期告警') && html.includes('rule-truncated') && !html.includes('<script'),
  '状态页展示规矩预算与近期告警且不引入脚本');

db.close();

// ── 5. 端到端 apply()：验证进程内 recentWarns + 本地会话唯一主人 + 读兼容 ──
const e2eDbFile = join(CACHE, 'e2e.db');
const handlers = new Map();
let pluginRoute = null;
const mockCtx = {
  logger: { info() {}, warn() {}, error() {} },
  effect() {},
  inject(deps, fn) {
    if (deps.includes('webServer')) {
      fn({
        effect(f) { f(); },
        webServer: { register(opts) { pluginRoute = opts; return () => {}; } },
      });
    }
  },
  on(name, fn) {
    const list = handlers.get(name) ?? [];
    list.push(fn);
    handlers.set(name, list);
  },
  get(service) {
    if (service === 'sessions') return { get: (id) => ({ id, header: { cwd: CACHE } }) };
    return null;
  },
  tools: { include() {} },
};
await apply(mockCtx, {
  dbFile: e2eDbFile,
  scope: { mode: 'sessions', sessionIds: 'session-local-e2e' },
  owner: { ids: 'OPENID_OWNER_E2E' },
  embedding: { enabled: false },
  janitor: { enabled: false },
  features: { statusPage: true, tools: true, ingest: true, writePipeline: false, contextInject: false, routing: false },
});
// 触发一次会话事件写入本地消息，确认 raw_log.user_id 归属唯一主人
for (const h of handlers.get('session/event') ?? []) {
  h(
    { id: 'session-local-e2e' },
    { type: 'user/message', seq: 1, time: NOW, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天要上线 0.7.1' }] } },
  );
}
const e2eDb = new DatabaseSync(e2eDbFile, { readOnly: true });
const rawRow = e2eDb.prepare("SELECT user_id, conversation_key FROM raw_log WHERE record_id='raw-session-local-e2e-1'").get();
e2eDb.close();
ok(rawRow?.user_id === 'OPENID_OWNER_E2E' && rawRow?.conversation_key === 'local:session-local-e2e',
  'apply() 本地会话入站归属唯一主人且保留 local:<sessionId>', JSON.stringify(rawRow));

// 验证 /tide/api/overview 通过真实插件路由返回 ruleBudget 与 warnCount
const e2eRes = nodeRes();
await pluginRoute.handler(nodeReq({ method: 'GET', url: '/tide/api/overview' }), e2eRes);
const e2eOv = JSON.parse(e2eRes.body || '{}');
ok(e2eRes.statusCode === 200 && e2eOv.ruleBudget && typeof e2eOv.warnCount === 'number' && Array.isArray(e2eOv.recentWarns),
  'apply() 注册的 /tide/api/overview 带 ruleBudget / warnCount / recentWarns');

// ── 6. 0.7.1 一次性幂等迁移脚本（函数 + CLI） ──
const migFile = join(CACHE, 'migrate.db');
const mdb = openDatabase(migFile);
// 插入 1 条未来日期事件
mdb.prepare(
  `INSERT INTO event(event_id,user_id,conversation_key,event_type,content,occurred_at,observed_at,status,indexed,scope)
   VALUES ('evt-future-1','OPENID_OWNER_M','local:s1','observation','2026-11-26 的旧事',?,?,'active',1,'local')`,
).run(FUTURE_2027, NOW - 86_400_000);
// 插入 1 条 entity_id='owner' 的非 self 事实
mdb.prepare(
  `INSERT INTO fact(fact_id,user_id,entity_id,canonical_key,subtype,status,current_version,asserted_by,subject_id,provenance_tier,observed_at,updated_at,scope)
   VALUES ('fact-ent-1','OPENID_OWNER_M','owner','owner.hobby','profile','active',1,'OPENID_OWNER_M','owner','source_verifiable',?,?,'private')`,
).run(NOW, NOW);
mdb.prepare(`INSERT INTO fact_version(fact_id,version,value,status,observed_at,created_at) VALUES ('fact-ent-1',1,'喜欢摄影','active',?,?)`).run(NOW, NOW);
// 插入 1 条 self 但 entity_id 不是 assistant 的事实
mdb.prepare(
  `INSERT INTO fact(fact_id,user_id,entity_id,canonical_key,subtype,status,current_version,asserted_by,subject_id,provenance_tier,observed_at,updated_at,scope)
   VALUES ('fact-self-1','OPENID_OWNER_M','OPENID_OWNER_M','self.color','self','active',1,'OPENID_OWNER_M','OPENID_OWNER_M','agent_inferred',?,?,'private')`,
).run(NOW, NOW);
mdb.prepare(`INSERT INTO fact_version(fact_id,version,value,status,observed_at,created_at) VALUES ('fact-self-1',1,'蓝色','active',?,?)`).run(NOW, NOW);
// 插入 1 条 local session-* 事实
mdb.prepare(
  `INSERT INTO fact(fact_id,user_id,entity_id,canonical_key,subtype,status,current_version,asserted_by,subject_id,provenance_tier,observed_at,updated_at,scope)
   VALUES ('fact-loc-1','session-abc-1','owner','todo.owner.ship','todo','active',1,'session-abc-1','owner','human_explicit',?,?,'local')`,
).run(NOW, NOW);
mdb.prepare(`INSERT INTO fact_version(fact_id,version,value,status,observed_at,created_at) VALUES ('fact-loc-1',1,'发布 0.7.1','active',?,?)`).run(NOW, NOW);
// 插入 1 对会冲突的 local + owner 事实（必须跳过冲突而不崩溃）
mdb.prepare(
  `INSERT INTO fact(fact_id,user_id,entity_id,canonical_key,subtype,status,current_version,asserted_by,subject_id,provenance_tier,observed_at,updated_at,scope)
   VALUES ('fact-dup-owner','OPENID_OWNER_M','OPENID_OWNER_M','owner.city','profile','active',1,'OPENID_OWNER_M','OPENID_OWNER_M','human_explicit',?,?,'private')`,
).run(NOW, NOW);
mdb.prepare(`INSERT INTO fact_version(fact_id,version,value,status,observed_at,created_at) VALUES ('fact-dup-owner',1,'杭州','active',?,?)`).run(NOW, NOW);
mdb.prepare(
  `INSERT INTO fact(fact_id,user_id,entity_id,canonical_key,subtype,status,current_version,asserted_by,subject_id,provenance_tier,observed_at,updated_at,scope)
   VALUES ('fact-dup-local','session-abc-2','session-abc-2','owner.city','profile','active',1,'session-abc-2','session-abc-2','human_explicit',?,?,'local')`,
).run(NOW - 1000, NOW - 1000);
mdb.prepare(`INSERT INTO fact_version(fact_id,version,value,status,observed_at,created_at) VALUES ('fact-dup-local',1,'北京','active',?,?)`).run(NOW - 1000, NOW - 1000);

const plan1 = planMigration071(mdb, { ownerId: 'OPENID_OWNER_M', now: NOW });
ok(plan1.counts.futureEvents === 1 && plan1.counts.totalFactUpdates === 3 && plan1.counts.conflicts === 1,
  'planMigration071 精准规划 1 条事件 + 3 条事实 + 1 条冲突跳过', JSON.stringify(plan1.counts));
mdb.close();

// CLI --dry-run 不改库
const migScript = fileURLToPath(new URL('../scripts/migrate-071.mjs', import.meta.url));
const dry = spawnSync(process.execPath, [migScript, '--db', migFile, '--owner', 'OPENID_OWNER_M', '--dry-run', '--json'], { encoding: 'utf8' });
const dryJson = JSON.parse(dry.stdout || '{}');
ok(dry.status === 0 && dryJson.mode === 'dry-run' && dryJson.counts?.futureEvents === 1, 'CLI --dry-run 退出 0 并输出计划', dry.stderr);

// CLI --apply 自动备份并落库
const runApply = spawnSync(process.execPath, [migScript, '--db', migFile, '--owner', 'OPENID_OWNER_M', '--apply', '--json'], { encoding: 'utf8' });
const appJson = JSON.parse(runApply.stdout || '{}');
ok(runApply.status === 0 && appJson.applied === true && existsSync(appJson.backup?.path),
  'CLI --apply 先备份后迁移成功', JSON.stringify({ status: runApply.status, counts: appJson.counts, backup: Boolean(appJson.backup?.path) }));

// 验证落库结果 + 幂等再跑
const mdb2 = openDatabase(migFile);
const fixedEv = mdb2.prepare("SELECT occurred_at FROM event WHERE event_id='evt-future-1'").get();
const fixedEnt = mdb2.prepare("SELECT user_id, entity_id, subject_id FROM fact WHERE fact_id='fact-ent-1'").get();
const fixedSelf = mdb2.prepare("SELECT entity_id, subject_id FROM fact WHERE fact_id='fact-self-1'").get();
const fixedLoc = mdb2.prepare("SELECT user_id, entity_id, scope FROM fact WHERE fact_id='fact-loc-1'").get();
const audits = mdb2.prepare("SELECT count(*) c FROM tombstone WHERE reason LIKE 'migrate-071:%'").get().c;
ok(fixedEv.occurred_at === NOW - 86_400_000, '未来事件已修正为 observed_at', String(fixedEv.occurred_at));
ok(fixedEnt.entity_id === 'OPENID_OWNER_M' && fixedEnt.subject_id === 'OPENID_OWNER_M', 'entity_id 与 subject_id 已收口');
ok(fixedSelf.entity_id === 'assistant' && fixedSelf.subject_id === 'assistant', 'self 事实已修正为 assistant');
ok(fixedLoc.user_id === 'OPENID_OWNER_M' && fixedLoc.entity_id === 'OPENID_OWNER_M' && fixedLoc.scope === 'local', 'local 会话事实已归属主人且保留 scope=local');
ok(audits === 4, '4 条迁移改动全部写进 tombstone 审计', String(audits));

const second = applyMigration071(mdb2, { ownerId: 'OPENID_OWNER_M', now: NOW });
ok(second.applied === false && second.counts.futureEvents === 0 && second.counts.totalFactUpdates === 0 && second.counts.conflicts === 1,
  '迁移脚本完全幂等（重跑 0 改动）', JSON.stringify(second.counts));
mdb2.close();

void MAX_FUTURE_SKEW_MS;
void MAX_EVENT_PAST_MS;

console.log(fail === 0 ? '\n全部通过' : `\n${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
