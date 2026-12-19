// DSH 0.3.0-rc.4 + dsh-qqbot 0.5.6 契约回归探针：
// 1) ctx.tools.include 作用域隔离 + 对象引用稳定 + host:'independent' + 严格 output.schema/无损 JSON
// 2) step=1 静默丢弃返回 { kind:'enter', messages:[] }（避免 qqbot 0.5.6 对 blocked 刷报错）且外层 context-inject 不注入空轮
// 3) step>1 interrupt 插话保护：无关插话不腰斩回合、保留工具上下文；被 @ 插话解除同轮前一步的 stay_silent 静默闸门
// 4) /tide 路由显式 auth:'anonymous'；package.json 顶层 engines.dsh；preset.js 对齐 0.3.0
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../lib/db.js';
import { writeFact } from '../lib/facts.js';
import { chatPresetDefinition } from '../lib/preset.js';

let fail = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) fail++;
};

// 简易 DSH 0.3.0 JSON Schema 校验器（对齐 dsh-tools/src/json-schema.ts 子集：object/array/null/oneOf）
function matchesType(schema, val) {
  if (schema.oneOf) {
    return schema.oneOf.filter((branch) => matchesType(branch, val)).length === 1;
  }
  switch (schema.type) {
    case 'null': return val === null;
    case 'array': return Array.isArray(val);
    case 'object': return val !== null && typeof val === 'object' && !Array.isArray(val);
    case 'string': return typeof val === 'string';
    case 'boolean': return typeof val === 'boolean';
    case 'number': return typeof val === 'number' && Number.isFinite(val);
    case 'integer': return Number.isSafeInteger(val);
    default: return true;
  }
}

function isLosslessJson(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return true;
  if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0);
  if (Array.isArray(v)) return v.every(isLosslessJson);
  if (typeof v === 'object') {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.values(v).every((x) => x !== undefined && isLosslessJson(x));
  }
  return false;
}

const dir = mkdtempSync(join(tmpdir(), 'tide-030-'));
const prefsFile = join(dir, 'qq-prefs.json');
writeFileSync(prefsFile, JSON.stringify({
  sessionIds: { 'qqbot:100:group:PEER_G1': 'group-s1' },
}));
process.env.USERPROFILE = dir;
process.env.HOME = dir;
process.env.CM_QQ_PREFS = prefsFile;

const { apply } = await import('../lib/index.js');
const dbFile = join(dir, 'test.db');

// 模拟真实 Cordis 4 waterfall（含 { prepend: true }）与 dsh-tools.include
const waterfallListeners = new Map();
const emitListeners = new Map();
const toolSources = [];
const cleanups = [];
let registeredRoute = null;

function runWaterfall(eventName, payload, terminal) {
  const list = waterfallListeners.get(eventName) ?? [];
  const dispatch = (i) => (i >= list.length ? terminal() : list[i](payload, () => dispatch(i + 1)));
  return dispatch(0);
}

function runStreamWaterfall(options, terminal) {
  const list = waterfallListeners.get('llm/stream') ?? [];
  const dispatch = (i) => (i >= list.length ? terminal() : list[i](options, () => dispatch(i + 1)));
  return dispatch(0);
}

const ctx = {
  on(name, fn, opts) {
    if (name === 'agent/pre-step' || name === 'llm/stream' || name === 'system-prompt/assemble' || name === 'tools/execute' || name === 'tools/post-execute') {
      const arr = waterfallListeners.get(name) ?? [];
      if (opts?.prepend) arr.unshift(fn);
      else arr.push(fn);
      waterfallListeners.set(name, arr);
    } else {
      emitListeners.set(name, [...(emitListeners.get(name) ?? []), fn]);
    }
  },
  effect(setup) {
    cleanups.push(setup());
  },
  inject(names, setup) {
    if (names.includes('webServer')) setup(this);
  },
  webServer: {
    register(route) {
      registeredRoute = route;
      return () => {};
    },
  },
  tools: {
    include(src) {
      toolSources.push(src);
      return () => {
        const idx = toolSources.indexOf(src);
        if (idx >= 0) toolSources.splice(idx, 1);
      };
    },
    register() {
      throw new Error('0.3.0 宿主提供 include 时不应退回全局 tools.register');
    },
  },
  get() {
    return null;
  },
};

async function postSettings(values) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ values }))]), {
    method: 'POST',
    url: '/tide/api/settings',
    headers: { host: 'localhost', 'content-type': 'application/json' },
  });
  let status = 0;
  await registeredRoute.handler(req, { writeHead(c) { status = c; }, end() {} });
  assert.equal(status, 200);
}

let db;
try {
  await apply(ctx, {
    scope: { mode: 'follow' },
    features: { routing: true, contextInject: true, statusPage: true, ingest: true, writePipeline: true, egressGate: true },
    routing: { ambientReplyProbability: 0, conversationWindowMinutes: 0 },
    dbFile,
    embedding: { enabled: false },
    janitor: { enabled: false },
  });

  // 写入一条群聊事实，确保 context-inject 有内容可注
  db = openDatabase(dbFile);
  writeFact(db, {
    userId: 'OPENID_A',
    entityId: 'OPENID_A',
    assertedBy: 'OPENID_A',
    subjectId: 'OPENID_A',
    provenanceTier: 'human_explicit',
    canonicalKey: 'other.favorite_drink',
    subtype: 'preference',
    value: '乌龙茶',
    scope: 'group',
  });

  // ── 1) P0-4：webServer.register 显式 auth: 'anonymous' ──
  ok(registeredRoute?.path === '/tide' && registeredRoute?.auth === 'anonymous', 'P0-4：/tide 路由声明 auth: anonymous');

  // ── 2) P0-1：ctx.tools.include 作用域隔离 + 引用稳定 + host:'independent' + schema ──
  ok(toolSources.length === 1, 'P0-1：通过 ctx.tools.include 挂载工具源');
  const src = toolSources[0];
  const unscoped = src.getAll(undefined);
  const codingAgent = { id: 'session-coding-unrelated' };
  const groupAgent = { id: 'group-s1' };
  const presetScope = {};

  ok(unscoped.length >= 6, 'unscoped 目录可见所有已启用工具', String(unscoped.length));
  ok(unscoped.every((t) => t.host === 'independent' && !('when' in t)), '全部工具声明 host: independent 且不含废弃 when');
  ok(src.getAll(codingAgent).length === 0 && src.get('stay_silent', codingAgent) === undefined, '非受管编码会话拿不到任何 Tide 工具');
  ok(src.getAll(presetScope).length === 0 && src.get('memory_search', presetScope) === undefined, 'preset 匿名 scope 拿不到任何 Tide 工具');

  const groupTools = src.getAll(groupAgent);
  ok(groupTools.length === unscoped.length, '受管群聊 Agent 拿到全部 Tide 工具');
  ok(groupTools.every((t) => src.get(t.name, groupAgent) === t), 'get() 与 getAll() 返回完全一致的对象引用（满足 ToolStep.declares）');

  // 动态关闭 routing：route_policy_set 立刻从该 Agent 消失，其余保留
  await postSettings({ 'features.routing': false });
  ok(src.get('route_policy_set', groupAgent) === undefined && src.get('stay_silent', groupAgent) !== undefined, '关闭 routing 后 route_policy_set 即时隐藏');
  await postSettings({ 'features.routing': true });
  ok(src.get('route_policy_set', groupAgent) !== undefined, '重新开启 routing 后 route_policy_set 即时恢复');

  // 严格校验 output.schema 与无损 JSON（含 null、array、out-of-scope guard 对象）
  const memGet = src.get('memory_get', groupAgent);
  const memGetMiss = await memGet.execute({ factId: 'non-existent' }, { agent: groupAgent });
  ok(memGetMiss === null && matchesType(memGet.output.schema, memGetMiss) && isLosslessJson(memGetMiss), 'memory_get 未命中返回 null 通过 output.schema 校验');

  const factGet = src.get('fact_get', groupAgent);
  const fgOk = await factGet.execute({ userId: 'OPENID_A', entityId: 'OPENID_A', canonicalKey: 'other.favorite_drink' }, { agent: groupAgent });
  const fgGuard = await factGet.execute({ userId: 'OPENID_A', entityId: 'OPENID_A', canonicalKey: 'other.favorite_drink' }, { agent: codingAgent });
  ok(Array.isArray(fgOk) && matchesType(factGet.output.schema, fgOk) && isLosslessJson(fgOk), 'fact_get 正常数组返回通过 output.schema 与无损 JSON 校验');
  ok(fgGuard?.ok === false && matchesType(factGet.output.schema, fgGuard) && isLosslessJson(fgGuard), 'fact_get 越界兜底对象通过 output.schema 校验');

  const memResolve = src.get('memory_resolve', groupAgent);
  const mrOk = await memResolve.execute({ keys: [{ userId: 'OPENID_A', entityId: 'OPENID_A', canonicalKey: 'other.favorite_drink' }] }, { agent: groupAgent });
  const mrGuard = await memResolve.execute({ keys: [] }, { agent: codingAgent });
  ok(Array.isArray(mrOk) && matchesType(memResolve.output.schema, mrOk) && isLosslessJson(mrOk), 'memory_resolve 正常数组返回通过 output.schema 与无损 JSON 校验');
  ok(mrGuard?.ok === false && matchesType(memResolve.output.schema, mrGuard) && isLosslessJson(mrGuard), 'memory_resolve 越界兜底对象通过 output.schema 校验');

  // ── 3) P0-2：step=1 静默丢弃返回空 enter，且外层 context-inject 不塞记忆块 ──
  const fakeSession = { id: 'group-s1', surface: { nodes: [] }, eventAt: () => undefined };
  const agentWithSession = { id: 'group-s1', session: fakeSession };
  const mkUser = (text, id = 'm1') => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  const runtimeCtxMsg = { id: 'rc1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<runtime>' }] };

  const step1Ambient = await runWaterfall(
    'agent/pre-step',
    { agent: agentWithSession, turn: 1, step: 1, messages: [mkUser('[小明 (OPENID_A)] 今天天气不错')] },
    async () => ({ kind: 'enter', messages: [mkUser('[小明 (OPENID_A)] 今天天气不错'), runtimeCtxMsg] }),
  );
  ok(step1Ambient.kind === 'enter' && step1Ambient.messages.length === 0, 'P0-2：step 1 无关闲聊返回空 enter（零模型调用、不触发 blocked、外层不塞记忆块）', JSON.stringify(step1Ambient));

  const step1Image = await runWaterfall(
    'agent/pre-step',
    { agent: agentWithSession, turn: 2, step: 1, messages: [mkUser('- Image: /tmp/a.png\n\n[小明 (OPENID_A)] [图片]')] },
    async () => ({ kind: 'enter', messages: [mkUser('- Image: /tmp/a.png\n\n[小明 (OPENID_A)] [图片]'), runtimeCtxMsg] }),
  );
  ok(step1Image.kind === 'enter' && step1Image.messages.length === 0, 'P0-2：step 1 纯图片未 @ 返回空 enter（不触发 blocked）');

  const step1DirectMsg = mkUser('[小明 (OPENID_A)] 我喜欢喝什么 (@you)', 'm-direct');
  const step1Direct = await runWaterfall(
    'agent/pre-step',
    { agent: agentWithSession, turn: 3, step: 1, messages: [step1DirectMsg] },
    async () => ({ kind: 'enter', messages: [step1DirectMsg] }),
  );
  ok(
    step1Direct.kind === 'enter' && step1Direct.messages.length === 2 && step1Direct.messages.some((m) => m.source?.kind === 'tide-memory'),
    'P0-2 对照：step 1 被 @ 正常放行并注入记忆块',
  );

  // ── 4) P0-3：qqbot 0.5.6 interrupt 模式（step > 1 steer） ──
  const toolCtxMsg = { id: 'tc1', role: 'user', source: { kind: 'tool-context' }, content: [{ type: 'text', text: 'tool context' }] };
  const steeredAmbient = mkUser('[小红 (OPENID_B)] 哈哈哈哈哈', 'm-steer-1');
  const step2Mixed = await runWaterfall(
    'agent/pre-step',
    { agent: agentWithSession, turn: 3, step: 2, messages: [toolCtxMsg, steeredAmbient] },
    async () => ({ kind: 'enter', messages: [toolCtxMsg, steeredAmbient] }),
  );
  ok(
    step2Mixed.kind === 'enter'
      && step2Mixed.messages.some((m) => m.id === 'tc1')
      && !step2Mixed.messages.some((m) => m.id === 'm-steer-1'),
    'P0-3：step > 1 无关插话不腰斩进行中的回合，只剔除无关人话并保留工具上下文',
    JSON.stringify(step2Mixed.messages.map((m) => m.id ?? m.source?.kind)),
  );

  const step2AmbientOnly = await runWaterfall(
    'agent/pre-step',
    { agent: agentWithSession, turn: 3, step: 2, messages: [steeredAmbient] },
    async () => ({ kind: 'enter', messages: [steeredAmbient, runtimeCtxMsg] }),
  );
  ok(
    step2AmbientOnly.kind === 'enter' && step2AmbientOnly.messages.length === 0,
    'P0-3：step > 1 纯无关插话被剔空后外层不塞记忆块（允许已结回合干净退出）',
  );

  const step2ToolContinue = await runWaterfall(
    'agent/pre-step',
    { agent: agentWithSession, turn: 3, step: 2, messages: [] },
    async () => ({ kind: 'enter', messages: [] }),
  );
  ok(
    step2ToolContinue.kind === 'enter' && step2ToolContinue.messages.some((m) => m.source?.kind === 'tide-memory'),
    'P0-3 对照：step > 1 普通工具续跑（payload.messages 为空）仍正常刷新记忆块',
  );

  // 同轮前一步调了 stay_silent，竞态到达一条 @ 插话唤醒 step 2 → 必须解除 silent 闸门，不能吞掉新回答
  const emitSession = (ev) => (emitListeners.get('session/event') ?? []).forEach((fn) => fn(fakeSession, ev));
  emitSession({ type: 'turn/start', data: { turn: 4 } });
  const staySilent = src.get('stay_silent', groupAgent);
  await staySilent.execute({ reason: 'skip-first' }, { agent: groupAgent });

  const steerMention = mkUser('[小明 (OPENID_A)] 等等，帮我查一下 (@you)', 'm-steer-mention');
  const step2Wake = await runWaterfall(
    'agent/pre-step',
    { agent: agentWithSession, turn: 4, step: 2, messages: [steerMention] },
    async () => ({ kind: 'enter', messages: [steerMention] }),
  );
  ok(step2Wake.kind === 'enter' && step2Wake.messages.some((m) => m.id === 'm-steer-mention'), 'P0-3：step > 1 被 @ 插话正常放行');

  const chunksOut = [];
  for await (const c of runStreamWaterfall({ sessionId: 'group-s1' }, () => (async function* () {
    yield { type: 'text-delta', index: 0, text: '好，这就查。' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '好，这就查。' } };
  })())) {
    chunksOut.push(c);
  }
  const repliedText = chunksOut.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
  ok(repliedText === '好，这就查。', 'P0-3：被 @ 插话解除同轮前一步的 stay_silent 静默闸门，正文正常出站', repliedText);
  emitSession({ type: 'turn/end', data: { turn: 4 } });

  // ── 5) P1-1 & P1-2：package.json 顶层 engines.dsh + preset.js ──
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  ok(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.includes('0.3.0'), 'P1-1：package.json 顶层 engines.dsh 已声明 0.3.x 范围', pkg.engines?.dsh);
  ok(!('engines' in (pkg.dsh ?? {})), 'P1-1：已移除无效的 dsh.engines 字段');

  const preset = chatPresetDefinition({ platform: 'win32' });
  const comp = preset.plugins.find((p) => p.id === 'compaction');
  const fsSearch = preset.plugins.find((p) => p.id === 'tool-fs-search');
  ok(
    comp?.isolate?.toolResultPruner === true
      && comp?.config?.some((c) => c.name === '@deepseek-ai/dsh-compaction-tool-result-pruner'),
    'P1-2：tide-chat 预设已补齐 tool-result-pruner',
  );
  ok(!('sampleOverCapGlobPaths' in (fsSearch?.config ?? {})), 'P1-2：tide-chat 预设已清理废弃字段 sampleOverCapGlobPaths');
} finally {
  db?.close();
  for (const fn of cleanups.reverse()) fn?.();
  rmSync(dir, { recursive: true, force: true });
}

console.log(fail === 0 ? '\n全部通过' : `\n${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
