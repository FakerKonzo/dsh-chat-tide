// DSH 0.3.0 的 PromptSection 要求 order:number；Tide 往 system-prompt/assemble 里加的 section
// 缺 order 会以 undefined 进 system/message 的 source.sections，宿主 snapshotJsonValue 判
// 「non-JSON-serializable data」→ 整个 turn 报错（session-d0dcdbf0 turn 13/14 的现场）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../lib/db.js';
import { writeFact } from '../lib/facts.js';

const dir = mkdtempSync(join(tmpdir(), 'tide-section-order-'));
const prefsFile = join(dir, 'qq-prefs.json');
process.env.CM_QQ_PREFS = prefsFile;
writeFileSync(prefsFile, JSON.stringify({ sessionIds: { 'qqbot:100:group:PEER_G1': 'group-s1' } }));
process.env.USERPROFILE = dir;
process.env.HOME = dir;

let fail = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) fail++;
};
const hasUndefined = (v) => {
  if (v === null || typeof v !== 'object') return v === undefined;
  if (Array.isArray(v)) return v.some(hasUndefined);
  return Object.keys(v).some((k) => v[k] === undefined || hasUndefined(v[k]));
};

const waterfallListeners = new Map();
const ctx = {
  on(name, fn, opts) {
    if (name === 'system-prompt/assemble' || name === 'agent/pre-step' || name === 'llm/stream') {
      const arr = waterfallListeners.get(name) ?? [];
      if (opts?.prepend) arr.unshift(fn); else arr.push(fn);
      waterfallListeners.set(name, arr);
    }
  },
  effect(setup) { try { setup(); } catch { /* ignore */ } },
  inject(names, setup) { if (names.includes('webServer')) setup(this); },
  webServer: { register() { return () => {}; } },
  tools: { include() { return () => {}; }, register() { throw new Error('unexpected register'); } },
  get() { return null; },
};

const { apply } = await import('../lib/index.js');
const dbFile = join(dir, 'test.db');
try {
  await apply(ctx, {
    scope: { mode: 'follow' },
    features: { routing: true, contextInject: true, statusPage: false, ingest: true, writePipeline: true, egressGate: true },
    routing: { ambientReplyProbability: 0, conversationWindowMinutes: 0 },
    dbFile,
    embedding: { enabled: false },
    janitor: { enabled: false },
  });

  const db = openDatabase(dbFile);
  const base = { userId: 'system', entityId: 'system', assertedBy: 't', subjectId: 'system', provenanceTier: 'source_verifiable', subtype: 'rule' };
  writeFact(db, { ...base, canonicalKey: 'rule.order_probe', value: '这是 0.7.2 的 order 探针规矩。' });

  const listeners = waterfallListeners.get('system-prompt/assemble') ?? [];
  ok(listeners.length >= 1, '挂上了 system-prompt/assemble 监听');

  const downstream = { sections: [{ name: 'host:base', order: -1000, text: 'host prompt' }], contexts: [], variables: {} };
  let out = downstream;
  if (listeners.length) {
    out = await listeners[0](downstream, { agent: { session: { id: 'group-s1' } } }, async () => downstream);
  }
  const secs = out?.sections ?? [];
  const rules = secs.find((s) => s.name === 'tide:rules');
  ok(Boolean(rules), '返回的 sections 里有 tide:rules');
  ok(rules && typeof rules.order === 'number' && Number.isFinite(rules.order), 'tide:rules 带数值 order', JSON.stringify(rules?.order));
  ok(!hasUndefined(secs), '返回 sections 没有 undefined 字段（可 JSON 序列化）', hasUndefined(secs) ? JSON.stringify(secs).slice(0, 200) : '');
  ok(secs.every((s) => typeof s.order === 'number'), '所有 section 都有数值 order');
  db.close();
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows 上 sqlite 句柄关闭后偶尔仍短暂占用，不影响断言结果 */
  }
}

console.log(fail === 0 ? '\n全部通过' : `\n${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
