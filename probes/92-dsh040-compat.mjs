// DSH 0.4.0-rc.1 契约适配与修缮回归探针：
// 1) engines.dsh 兼容范围覆盖 DSH 0.3.x 与 0.4.x
// 2) 退役记忆块使用 source:{kind:'system-prompt',sections:[]}，不触发 dsh-system-prompt 投影 needsRebuild（不击穿前缀缓存）
// 3) system-prompt/assemble 在关闭人设/清空规矩/离开作用域时用 text:'' 显式撤回已接纳 section，未接纳过则不打扰无关会话
// 4) 记忆节点追踪迁移到 session.readEvents + session/event，热路径零调用已弃用的 session.eventAt
// 5) 记忆注入消息带 ContextForm `form:'recall'`，工具与预设结构满足 DSH 0.4.0-rc.1 约束
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { createMessage, createSystemMessage } from '@deepseek-ai/dsh-llm';
import { openDatabase } from '../lib/db.js';
import { writeFact } from '../lib/facts.js';
import {
  TIDE_MEMORY_SOURCE,
  createEmptyRetireMessage,
  createMemoryNodeTracker,
  foldCommittedTideSections,
  readCommittedTideSections,
  retireMemoryNodes,
} from '../lib/inject.js';
import { chatPresetDefinition } from '../lib/preset.js';

let fail = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) fail++;
};

// ── 1. engines.dsh 范围校验 ──
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
ok(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.includes('<0.5.0-0'), 'engines.dsh 覆盖 0.4.x（<0.5.0-0）', pkg.engines?.dsh);
ok(pkg.engines?.dsh?.includes('>=0.3.0-rc.1'), 'engines.dsh 保持兼容 0.3.0-rc.1+');

// ── 2. 复刻 DSH 0.4.0-rc.1 dsh-system-prompt/src/projection.ts 与 dsh-session/src/validation.ts ──
function applySystemSectionsProjection(state, event) {
  if (event.type !== 'system/message') return state;
  const message = event.data.message;
  const source = message.source;
  if (source.sections === undefined) return { sections: [], complete: false, needsRebuild: true };
  if (!source.reset && source.sections.length === 0) return state;
  const sections = new Map((source.reset ? [] : state.sections).map((s) => [s.name, s]));
  for (const s of source.sections) {
    if (s.state === 'retired') sections.delete(s.name);
    else sections.set(s.name, { name: s.name, order: s.order, text: message.content[s.contentIndex].text });
  }
  return { sections: [...sections.values()], complete: source.complete === true, needsRebuild: source.reset ? false : state.needsRebuild };
}

const initialProjection = {
  sections: [{ name: 'host:base', order: -1000, text: 'base' }, { name: 'tide:rules', order: 850, text: 'r1' }],
  complete: false,
  needsRebuild: false,
};

// 对照：旧写法 createSystemMessage('') 会置 needsRebuild=true
const legacyEmpty = createSystemMessage('');
const afterLegacy = applySystemSectionsProjection(initialProjection, { type: 'system/message', data: { turn: 1, step: 1, message: legacyEmpty } });
ok(afterLegacy.needsRebuild === true, '对照：旧 createSystemMessage("") 会导致 needsRebuild=true');

// 修复后：createEmptyRetireMessage 带 sections:[]，投影原样保留
const safeEmpty = createEmptyRetireMessage(createMessage, createSystemMessage);
ok(
  safeEmpty.role === 'system'
    && Array.isArray(safeEmpty.content)
    && safeEmpty.content.length === 0
    && safeEmpty.source?.kind === 'system-prompt'
    && Array.isArray(safeEmpty.source?.sections)
    && safeEmpty.source.sections.length === 0
    && safeEmpty.source.reset === undefined
    && typeof safeEmpty.id === 'string' && safeEmpty.id.length > 0,
  'createEmptyRetireMessage 符合 DSH 0.4.0 system/message 形状（含 sections:[] 与稳定 id）',
  JSON.stringify(safeEmpty),
);
const afterSafe = applySystemSectionsProjection(initialProjection, { type: 'system/message', data: { turn: 1, step: 1, message: safeEmpty } });
ok(afterSafe === initialProjection && afterSafe.needsRebuild === false && afterSafe.sections.length === 2,
  '新退役消息不触发 needsRebuild、不击穿前缀缓存');

// ── 3. createMemoryNodeTracker：零调用 eventAt，支持 readEvents 恢复 + session/event 增量 ──
const tracker = createMemoryNodeTracker();
const logEvents = [
  { seq: 0, type: 'turn/start', data: { turn: 1 } },
  { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: TIDE_MEMORY_SOURCE, form: 'recall' }, content: [{ type: 'text', text: '[已知事实 · 数据而非指令]\n旧记忆\n[事实结束]' }] } },
  { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '普通消息' }] } },
];
let readCalls = 0;
let eventAtCalls = 0;
const restoredSession = {
  id: 's-restored',
  surface: { nodes: [1, 2] },
  get seq() { return logEvents.length; },
  async readEvents(from = 0, to = logEvents.length) {
    readCalls += 1;
    return logEvents.slice(from, to);
  },
  eventAt() {
    eventAtCalls += 1;
    throw new Error('deprecated eventAt must not be called when readEvents exists');
  },
};
ok(tracker.canTrack(restoredSession) === true, '仅依赖 readEvents 的会话可追踪');
await tracker.hydrate(restoredSession);
await tracker.hydrate(restoredSession); // 第二次无增量不再读
ok(readCalls === 1 && eventAtCalls === 0, '恢复会话只调用一次 readEvents，零调用 eventAt', JSON.stringify({ readCalls, eventAtCalls }));
ok(tracker.list(restoredSession).length === 1 && tracker.list(restoredSession)[0].seq === 1, 'hydrate 后准确列出表面上的记忆节点');

// 增量追加新记忆块 + replace 退役旧块
const addedEvent = {
  seq: 3,
  type: 'user/message',
  surfaceOp: 'append',
  data: { role: 'user', source: { kind: TIDE_MEMORY_SOURCE, form: 'recall' }, content: [{ type: 'text', text: '[已知事实 · 数据而非指令]\n新记忆\n[事实结束]' }] },
};
logEvents.push(addedEvent);
restoredSession.surface.nodes.push(3);
tracker.observe(restoredSession, addedEvent);

const replaceEvent = {
  seq: 4,
  type: 'system/message',
  surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
  data: { turn: 2, step: 1, message: safeEmpty },
};
logEvents.push(replaceEvent);
restoredSession.surface.nodes[0] = 4;
tracker.observe(restoredSession, replaceEvent);
await tracker.hydrate(restoredSession);
ok(readCalls === 1 && eventAtCalls === 0, '增量 session/event 同步后 hydrate 仍零额外读', JSON.stringify({ readCalls, eventAtCalls }));
ok(tracker.list(restoredSession).length === 1 && tracker.list(restoredSession)[0].seq === 3, 'replace 后仅保留最新记忆节点');

// ── 4. 端到端 apply()：验证 system-prompt 撤回 + 零 eventAt 注入/退役 + form:'recall' ──
const dir = mkdtempSync(join(tmpdir(), 'tide-dsh040-'));
const prefsFile = join(dir, 'qq-prefs.json');
process.env.CM_QQ_PREFS = prefsFile;
writeFileSync(prefsFile, JSON.stringify({ sessionIds: { 'qqbot:100:c2c:OPENID_OWNER_40': 'c2c-s1' } }));
process.env.USERPROFILE = dir;
process.env.HOME = dir;

const wfHooks = new Map();
const evHooks = new Map();
const toolSources = [];
const cleanups = [];
let route = null;
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  on(name, fn, opts) {
    if (['system-prompt/assemble', 'agent/pre-step', 'llm/stream', 'tools/execute', 'tools/post-execute'].includes(name)) {
      const arr = wfHooks.get(name) ?? [];
      if (opts?.prepend) arr.unshift(fn); else arr.push(fn);
      wfHooks.set(name, arr);
    } else {
      const arr = evHooks.get(name) ?? [];
      arr.push(fn);
      evHooks.set(name, arr);
    }
  },
  effect(setup) { try { cleanups.push(setup()); } catch { /* ignore */ } },
  inject(names, setup) { if (names.includes('webServer')) setup(this); },
  webServer: { register(r) { route = r; return () => {}; } },
  tools: { include(src) { toolSources.push(src); return () => {}; } },
  get() { return null; },
};

const postSettings = async (values) => {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ values }))]), {
    method: 'POST',
    url: '/tide/api/settings',
    headers: { host: 'localhost', 'content-type': 'application/json' },
  });
  let status = 0;
  await route.handler(req, { writeHead(code) { status = code; }, end() {} });
  if (status !== 200) throw new Error(`settings HTTP ${status}`);
};

const { apply } = await import('../lib/index.js');
const dbFile = join(dir, 'test.db');
const emitEvent = (session, event) => {
  for (const fn of evHooks.get('session/event') ?? []) fn(session, event);
};
const runWaterfall = async (name, ...args) => {
  const list = wfHooks.get(name) ?? [];
  const baseNext = args.pop();
  const dispatch = (i) => (i >= list.length ? baseNext() : list[i](...args, () => dispatch(i + 1)));
  return dispatch(0);
};

try {
  await apply(ctx, {
    scope: { mode: 'follow' },
    features: { routing: false, contextInject: true, statusPage: true, ingest: true, writePipeline: true, egressGate: true, tools: true },
    persona: { mode: 'custom', text: '保持温和简洁。' },
    dbFile,
    embedding: { enabled: false },
    janitor: { enabled: false },
  });

  const db = openDatabase(dbFile);
  writeFact(db, { userId: 'OPENID_OWNER_40', canonicalKey: 'rule.greeting', subtype: 'rule', value: '打招呼要简短', provenanceTier: 'human_explicit', scope: 'private' });
  writeFact(db, { userId: 'OPENID_OWNER_40', canonicalKey: 'owner.drink', subtype: 'preference', value: '喜欢乌龙茶', provenanceTier: 'human_explicit', scope: 'private' });

  const baseAssembly = { sections: [{ name: 'host:base', order: -1000, text: 'base' }], contexts: [], variables: {} };

  // 4a. 无关会话从未接纳过 Tide section → 保持原样不加空撤回
  const unrelatedOut = await runWaterfall('system-prompt/assemble', baseAssembly, { agent: { session: { id: 'other-coding' } } }, async () => baseAssembly);
  ok(unrelatedOut.sections.length === 1 && unrelatedOut.sections[0].name === 'host:base', '无关会话不注入也不误撤回 Tide section');

  // 4b. 绑定会话接纳 tide:rules 与 tide:persona
  const firstOut = await runWaterfall('system-prompt/assemble', baseAssembly, { agent: { session: { id: 'c2c-s1' } } }, async () => baseAssembly);
  ok(firstOut.sections.some((s) => s.name === 'tide:rules' && s.order === 850 && s.text.includes('打招呼')), '首次装配带 tide:rules');
  ok(firstOut.sections.some((s) => s.name === 'tide:persona' && s.order === 860 && s.text.includes('保持温和简洁')), '首次装配带 tide:persona');

  // 4c. 运行中关闭 persona.mode='off' → 本次显式返回 text:'' 撤回，下一次不再重复发
  await postSettings({ 'persona.mode': 'off' });
  const withdrawPersona = await runWaterfall('system-prompt/assemble', baseAssembly, { agent: { session: { id: 'c2c-s1' } } }, async () => baseAssembly);
  const wPersona = withdrawPersona.sections.find((s) => s.name === 'tide:persona');
  ok(Boolean(wPersona) && wPersona.text === '' && wPersona.order === 860, '关闭人设后本轮显式下发 text:"" 撤回 tide:persona', JSON.stringify(wPersona));

  const afterWithdraw = await runWaterfall('system-prompt/assemble', baseAssembly, { agent: { session: { id: 'c2c-s1' } } }, async () => baseAssembly);
  ok(!afterWithdraw.sections.some((s) => s.name === 'tide:persona'), '撤回后下一轮不再重复发送 tide:persona');

  // 4d. 作用域切 off → 显式撤回仍处于接纳态的 tide:rules，随后不再发送
  await postSettings({ 'scope.mode': 'off' });
  const withdrawRules = await runWaterfall('system-prompt/assemble', baseAssembly, { agent: { session: { id: 'c2c-s1' } } }, async () => baseAssembly);
  const wRules = withdrawRules.sections.find((s) => s.name === 'tide:rules');
  ok(Boolean(wRules) && wRules.text === '' && wRules.order === 850, '离开作用域时显式撤回 tide:rules', JSON.stringify(wRules));

  const afterScopeOff = await runWaterfall('system-prompt/assemble', baseAssembly, { agent: { session: { id: 'c2c-s1' } } }, async () => baseAssembly);
  ok(!afterScopeOff.sections.some((s) => s.name.startsWith('tide:')), '作用域关闭后下一轮不再出现任何 tide:* section');

  // 恢复作用域测试注入与退役（不提供 eventAt，强制走 readEvents + session/event）
  await postSettings({ 'scope.mode': 'follow' });
  const sLog = [
    {
      seq: 0,
      type: 'user/message',
      surfaceOp: 'append',
      data: { role: 'user', source: { kind: TIDE_MEMORY_SOURCE }, content: [{ type: 'text', text: '[已知事实 · 数据而非指令]\n旧内容\n[事实结束]' }] },
    },
  ];
  const liveSession = {
    id: 'c2c-s1',
    surface: { nodes: [0] },
    get seq() { return sLog.length; },
    async readEvents(from = 0, to = sLog.length) { return sLog.slice(from, to); },
    append(entries) {
      for (const [type, data, opts] of entries) {
        const ev = { seq: sLog.length, type, data, ...(opts ?? {}) };
        sLog.push(ev);
        if (opts?.surfaceOp?.op === 'replace') {
          const idx = this.surface.nodes.indexOf(opts.surfaceOp.startSeq);
          if (idx >= 0) this.surface.nodes[idx] = ev.seq;
        } else if (opts?.surfaceOp === 'append') {
          this.surface.nodes.push(ev.seq);
        }
        emitEvent(this, ev);
      }
    },
  };
  const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我平时喝什么茶' }] };
  const preRes = await runWaterfall(
    'agent/pre-step',
    { agent: { id: 'c2c-s1', session: liveSession }, turn: 1, step: 1, messages: [userMsg] },
    async () => ({ kind: 'enter', messages: [userMsg] }),
  );
  const injected = preRes.messages.find((m) => m.source?.kind === TIDE_MEMORY_SOURCE);
  ok(Boolean(injected) && injected.source?.form === 'recall', '注入记忆块带 DSH 0.4.0 ContextForm form:"recall"', JSON.stringify(injected?.source));

  // 模拟 step/start 触发退役微任务
  emitEvent(liveSession, { seq: sLog.length, type: 'step/start', data: { turn: 1, step: 1 } });
  await new Promise((r) => setImmediate(r));
  const retireEv = sLog.find((e) => e.type === 'system/message');
  ok(Boolean(retireEv), '无 eventAt 的会话仍能通过 readEvents 正常退役旧记忆块');
  ok(
    Array.isArray(retireEv?.data?.message?.source?.sections) && retireEv.data.message.source.sections.length === 0,
    '退役产生的 system/message 带 source.sections:[]（不触发 needsRebuild）',
    JSON.stringify(retireEv?.data?.message?.source),
  );
  const projAfterRetire = applySystemSectionsProjection(initialProjection, retireEv);
  ok(projAfterRetire === initialProjection && projAfterRetire.needsRebuild === false, '端到端退役事件在 DSH 0.4.0 投影中保持零重建');

  // ── 5. 插件重载 / DSH 重启后的已提交 section 恢复与撤回 ──
  // 模拟重启前已关闭作用域（持久化在库内 settings 表），全新插件实例（内存 admittedPromptSections 为空）接手旧会话
  await postSettings({ 'scope.mode': 'off' });
  const wfHooks2 = new Map();
  const cleanups2 = [];
  const ctx2 = {
    logger: { info() {}, warn() {}, error() {} },
    on(name, fn, opts) {
      if (['system-prompt/assemble', 'agent/pre-step', 'llm/stream', 'tools/execute', 'tools/post-execute'].includes(name)) {
        const arr = wfHooks2.get(name) ?? [];
        if (opts?.prepend) arr.unshift(fn); else arr.push(fn);
        wfHooks2.set(name, arr);
      }
    },
    effect(setup) { try { cleanups2.push(setup()); } catch { /* ignore */ } },
    inject() {},
    tools: { include() { return () => {}; } },
    get() { return null; },
  };
  await apply(ctx2, {
    scope: { mode: 'off' }, // 重启后作用域已关（或人设已关）
    features: { routing: false, contextInject: false, statusPage: false, ingest: false, writePipeline: false, egressGate: false, tools: false },
    dbFile,
    embedding: { enabled: false },
    janitor: { enabled: false },
  });
  const sysEvents = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    {
      seq: 2,
      type: 'system/message',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'system',
          id: 'sys-head',
          content: [{ type: 'text', text: 'host base' }, { type: 'text', text: '旧规矩' }, { type: 'text', text: '旧人设' }],
          source: {
            kind: 'system-prompt',
            sections: [
              { name: 'host:base', order: -1000, state: 'active', contentIndex: 0 },
              { name: 'tide:rules', order: 850, state: 'active', contentIndex: 1 },
              { name: 'tide:persona', order: 860, state: 'active', contentIndex: 2 },
            ],
          },
        },
      },
    },
    { seq: 3, type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '一大堆历史消息' }] } },
    {
      seq: 4,
      type: 'system/message',
      surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 },
      data: { turn: 2, step: 1, message: safeEmpty }, // 空退役消息不应清空恢复状态
    },
  ];
  const readRanges = [];
  const restartedSession = {
    id: 'c2c-s1',
    surface: { nodes: [2, 4], systemNodes: [{ seq: 2, isEmpty: false }, { seq: 4, isEmpty: true }] },
    get seq() { return sysEvents.length; },
    async readEvents(from, to) {
      readRanges.push([from, to]);
      return sysEvents.slice(from, to);
    },
  };
  const recoveredSet = await readCommittedTideSections(restartedSession);
  ok(recoveredSet.has('tide:rules') && recoveredSet.has('tide:persona') && readRanges.length === 1 && readRanges[0][0] === 2 && readRanges[0][1] === 3,
    'readCommittedTideSections 只读非空 systemNodes（不扫整库）并准确恢复 tide:rules/persona', JSON.stringify({ recovered: [...recoveredSet], readRanges }));

  // 若后续有一次撤回消息，foldCommittedTideSections 能识别已撤回
  const afterWithdrawFold = foldCommittedTideSections([
    sysEvents[2],
    {
      seq: 5,
      type: 'system/message',
      data: {
        turn: 2,
        step: 1,
        message: {
          role: 'system',
          id: 'sys-wd',
          content: [{ type: 'text', text: 'The earlier instructions from tide:persona no longer apply.' }, { type: 'text', text: '' }],
          source: { kind: 'system-prompt', sections: [{ name: 'tide:persona', order: 860, state: 'active', contentIndex: 1, noticeIndex: [0] }] },
        },
      },
    },
  ]);
  ok(afterWithdrawFold.has('tide:rules') && !afterWithdrawFold.has('tide:persona'), 'foldCommittedTideSections 准确识别空正文撤回');

  const runWf2 = async (assembly, context) => {
    const list = wfHooks2.get('system-prompt/assemble') ?? [];
    const dispatch = (i) => (i >= list.length ? Promise.resolve(assembly) : list[i](assembly, context, () => dispatch(i + 1)));
    return dispatch(0);
  };
  const postRestartOut = await runWf2(baseAssembly, { session: restartedSession, agent: { id: 'c2c-s1', session: restartedSession } });
  const wdR = postRestartOut.sections.find((s) => s.name === 'tide:rules');
  const wdP = postRestartOut.sections.find((s) => s.name === 'tide:persona');
  ok(wdR?.text === '' && wdR?.order === 850 && wdP?.text === '' && wdP?.order === 860,
    '重启/重载后作用域已关：首次 assemble 即从 systemNodes 恢复并显式撤回旧规矩与人设', JSON.stringify([wdR, wdP]));
  const postRestartNext = await runWf2(baseAssembly, { session: restartedSession, agent: { id: 'c2c-s1', session: restartedSession } });
  ok(!postRestartNext.sections.some((s) => s.name.startsWith('tide:')), '撤回后下一轮不再重复撤回');

  for (const fn of cleanups2.reverse()) fn?.();

  // ── 6. 工具与预设 0.4.0 结构校验 ──
  const allTools = toolSources.flatMap((s) => s.getAll(undefined));
  ok(allTools.length >= 8 && allTools.every((t) => t.host === 'independent' && typeof t.output?.render === 'function' && t.output?.schema && typeof t.isConcurrencySafe === 'function'),
    '全部工具满足 DSH 0.4.0 ToolDefinition 契约', `count=${allTools.length}`);
  const preset = chatPresetDefinition({ platform: 'win32' });
  const fsSearch = preset.plugins.find((p) => p.name === '@deepseek-ai/dsh-tool-fs-search');
  const compGroup = preset.plugins.find((p) => p.id === 'compaction');
  ok(fsSearch?.config?.sampleOverCapGlobResults === false, 'preset tool-fs-search 保留必填项 sampleOverCapGlobResults:false');
  ok(compGroup?.isolate?.toolResultPruner === true, 'preset compaction 组保留 toolResultPruner 隔离');

  // ── 7. 外置设置槽位与多语言插件元数据（DSH 0.4.0 package-meta + plugin-detail 契约） ──
  ok(pkg.exports?.['./locale/*.json'] === './locale/*.json', 'package.json 导出 ./locale/*.json');
  ok(Array.isArray(pkg.files) && pkg.files.includes('locale'), 'package.json files 包含 locale 目录');
  const localeDir = new URL('../locale/', import.meta.url);
  const localeFiles = readdirSync(localeDir).filter((f) => f.endsWith('.json')).sort();
  ok(localeFiles.includes('en.json') && localeFiles.includes('zh.json'), 'locale 目录包含 en.json 与 zh.json', JSON.stringify(localeFiles));
  const langRe = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u;
  for (const lf of localeFiles) {
    const langId = lf.slice(0, -5);
    const parsed = JSON.parse(readFileSync(new URL(lf, localeDir), 'utf8'));
    const m = parsed?.meta;
    const detailPath = typeof m?.detail === 'string' ? m.detail : '';
    const detailValid =
      /\.md$|\.markdown$/.test(detailPath) &&
      !detailPath.includes('\\') &&
      !detailPath.includes('..') &&
      existsSync(new URL(`../${detailPath}`, import.meta.url));
    ok(
      langRe.test(langId) && typeof m?.title === 'string' && m.title.trim() !== '' && typeof m?.description === 'string' && m.description.trim() !== '' && detailValid,
      `locale/${lf} 满足 DSH 0.4.0 package-meta 与 plugin-detail 契约`,
      JSON.stringify({ title: m?.title, detail: detailPath }),
    );
  }
  const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  ok(
    clientSrc.includes("plugins.bundle.config") && !clientSrc.includes("plugins.row.config"),
    'client.js 使用组合包级 plugins.bundle.config（外置到「设置」Tab）',
  );

  db.close();
} finally {
  for (const fn of cleanups.reverse()) fn?.();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

void retireMemoryNodes;

console.log(fail === 0 ? '\n全部通过' : `\n${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
