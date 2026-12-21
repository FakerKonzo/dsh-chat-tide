// 插件设置页的 JSON API（只认本机）：给客户端插件读/写设置与概览
import { effectiveView, applyOverrides, setOverride, clearOverride, getOverrides } from './settings.js';
import { readQqBindings } from './scope.js';
import { planImport, applyImport, createBackup, saveBackup } from './transfer.js';
import { GROUPS } from './schema.js';
import { createStatusHandler } from './status-page.js';
import { listRecentSessions } from './sessions.js';
import { editFact, deleteFact } from './facts.js';
import { deleteEvent } from './events.js';
import { addAttention, attentionRowid, retireAttention } from './attention.js';
import { measureRuleBudgets } from './prompt.js';
import { ROUTE, API_BASE, BACKUP_DIRNAME, apiUrl, dataDir, defaultBackupsDir, LOG_CLIENT_LOAD } from './const.js';
import { createReadStream, openSync, readSync, closeSync, rmSync, statSync } from 'node:fs';
import { pipeline } from 'node:stream';
import { join, dirname } from 'node:path';

/**
 * 最近一次注入的时间。注入日志只在「有增量」时追加，所以它同时说明了
 * 「规则或事实有变化」和「注入了什么」。只读文件尾部，避免整份读进内存。
 */
function readLastInjectAt() {
  try {
    const p = join(dataDir(), 'inject.log');
    const size = statSync(p).size;
    if (!size) return null;
    const take = Math.min(size, 4096);
    const fd = openSync(p, 'r');
    const buf = Buffer.alloc(take);
    readSync(fd, buf, 0, take, size - take);
    closeSync(fd);
    const lines = buf.toString('utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const at = JSON.parse(lines[i]).at;
        if (at) return Date.parse(at) || null;
      } catch {
        /* 半行，跳过 */
      }
    }
    return null;
  } catch {
    return null;
  }
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

function count(db, sql, ...args) {
  try {
    return db.prepare(sql).get(...args)?.c ?? 0;
  } catch {
    return 0;
  }
}

function parseLimit(raw, fallback = 30, max = 200) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(n), max));
}

// Host/Origin 解析与请求体上限集中到 http-local.js（避免与 status-page.js 循环依赖）
import { MAX_BODY_BYTES, isLocalHostHeader, sameOrigin } from './http-local.js';
export { MAX_BODY_BYTES, parseHostName, isLocalHostName } from './http-local.js';

/**
 * 读一个 JSON 请求体，硬上限 MAX_BODY_BYTES（1 MiB）。
 * 超限抛 code='too-large' 的错误（路由层转 413）；JSON 解析失败抛普通错误（转 400）。
 */
export async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('too-large');
      err.code = 'too-large';
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  return JSON.parse(text);
}

export function createApiHandler(db, { cfg = {}, ownerInfo, dbFile, onAttentionAdded, getRecentWarns } = {}) {
  let backupInFlight = false;
  const resolveRuleMaxChars = () => {
    try {
      return Number(applyOverrides(cfg, getOverrides(db))?.context?.ruleMaxChars ?? cfg?.context?.ruleMaxChars ?? 5000);
    } catch {
      return Number(cfg?.context?.ruleMaxChars ?? 5000);
    }
  };
  const readWarns = () => {
    try {
      const info = typeof getRecentWarns === 'function' ? getRecentWarns() : null;
      return {
        total: Number(info?.total ?? 0),
        recent: Array.isArray(info?.recent) ? info.recent.slice(0, 20) : [],
      };
    } catch {
      return { total: 0, recent: [] };
    }
  };
  const handle = async (req, res) => {
    if (!isLocalHostHeader(req.headers?.host)) {
      return json(res, 403, { ok: false, error: 'forbidden' });
    }
    const url = new URL(req.url ?? '/', 'http://localhost');

    // 跨站（CSRF）防护：带 Origin 时校验同源。只对写操作（POST）有意义。
    if (req.method === 'POST') {
      const origin = req.headers?.origin;
      if (origin && !sameOrigin(origin, req.headers.host, req.socket?.encrypted ? 'https:' : 'http:')) {
        return json(res, 403, { ok: false, error: 'cross-origin' });
      }
      // JSON 接口只收 application/json，避免被跨站简单请求/表单混进来。
      // client-loaded 是前端启动自检，可能不带 body/content-type，豁免。
      if (url.pathname !== apiUrl('/client-loaded')) {
        const ctype = String(req.headers?.['content-type'] ?? '').toLowerCase();
        if (!ctype.includes('application/json')) {
          return json(res, 415, { ok: false, error: 'unsupported-media-type' });
        }
      }
    }

    // 客户端加载自检：浏览器端 apply 跑过就会打一条，用来确认前端那一半有没有起来
    if (req.method === 'POST' && url.pathname === apiUrl('/client-loaded')) {
      const chunks = [];
      let size = 0;
      const LIMIT = 16 * 1024;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > LIMIT) {
          // 本地口子也可能被随便一个网页 POST 进来，别让它把内存吃满
          req.destroy();
          return json(res, 413, { ok: false, error: 'too-large' });
        }
        chunks.push(chunk);
      }
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        /* 空体也可以 */
      }
      try {
        const { appendFileSync, mkdirSync } = await import('node:fs');
        const { join } = await import('node:path');
        const dir = dataDir();
        mkdirSync(dir, { recursive: true });
        appendFileSync(
          join(dir, LOG_CLIENT_LOAD),
          `${new Date().toISOString()}\t${String(body.key ?? '')}\t${String(body.id ?? '')}\t${String(body.version ?? '')}\n`,
        );
      } catch {
        /* 记不下来不影响响应 */
      }
      return json(res, 200, { ok: true });
    }

    // 最近会话（供作用域选择用；只读标题、工作区与时间）
    if (req.method === 'GET' && url.pathname === apiUrl('/sessions')) {
      const limit = parseLimit(url.searchParams.get('limit'), 60, 200);
      const sessions = listRecentSessions(limit);
      return json(res, 200, { ok: true, rows: sessions });
    }

    // 概览
    if (req.method === 'GET' && url.pathname === apiUrl('/overview')) {
      const warns = readWarns();
      let ruleBudget = null;
      try {
        ruleBudget = measureRuleBudgets(db, { maxChars: resolveRuleMaxChars() });
      } catch {
        ruleBudget = null;
      }
      return json(res, 200, {
        ok: true,
        schema: (() => {
          try {
            return db.prepare('PRAGMA user_version').get()?.user_version ?? 0;
          } catch {
            return 0;
          }
        })(),
        facts: count(db, "SELECT count(*) c FROM fact WHERE status='active'"),
        rules: count(db, "SELECT count(*) c FROM fact WHERE status='active' AND subtype='rule'"),
        events: count(db, "SELECT count(*) c FROM event WHERE status='active' AND event_type='observation'"),
        attention: count(db, "SELECT count(*) c FROM attention WHERE status='active'"),
        pendingVectors: count(db, 'SELECT count(*) c FROM fact_version WHERE embedding_pending=1'),
        lastIngestAt: (() => {
          try {
            return (
              db.prepare("SELECT max(observed_at) m FROM raw_log WHERE record_type='message'").get()?.m ?? null
            );
          } catch {
            return null;
          }
        })(),
        lastInjectAt: readLastInjectAt(),
        ruleBudget,
        warnCount: warns.total,
        recentWarns: warns.recent,
      });
    }

    // 读设置（含分组清单：页面按它渲染，不硬编码键名）
    if (req.method === 'GET' && url.pathname === apiUrl('/settings')) {
      return json(res, 200, { ok: true, groups: GROUPS, fields: effectiveView(db, cfg) });
    }

    // 写设置：{ values: { key: value } } 或 { clear: [key] }
    if (req.method === 'POST' && url.pathname === apiUrl('/settings')) {
      const body = await readJson(req);
      const applied = [];
      for (const [k, v] of Object.entries(body.values ?? {})) {
        const r = setOverride(db, k, v);
        if (!r.ok) return json(res, 400, { ok: false, error: `${k}:${r.error}` });
        applied.push({ key: k, value: r.value });
      }
      for (const k of body.clear ?? []) {
        clearOverride(db, String(k));
        applied.push({ key: String(k), cleared: true });
      }
      return json(res, 200, { ok: true, applied });
    }

    // 事实列表（可按关键词过滤）
    if (req.method === 'GET' && url.pathname === apiUrl('/facts')) {
      const limit = parseLimit(url.searchParams.get('limit'), 30, 200);
      const q = (url.searchParams.get('q') ?? '').trim();
      const rows = q
        ? db
            .prepare(
              `SELECT f.fact_id AS factId, f.canonical_key AS key, f.subtype, f.scope,
                      f.provenance_tier AS tier, v.value, f.updated_at AS updatedAt
                 FROM fact f JOIN fact_version v ON v.fact_id=f.fact_id AND v.version=f.current_version
                WHERE f.status='active' AND (f.canonical_key LIKE ? OR v.value LIKE ?)
                ORDER BY f.updated_at DESC LIMIT ?`,
            )
            .all(`%${q}%`, `%${q}%`, limit)
        : db
            .prepare(
              `SELECT f.fact_id AS factId, f.canonical_key AS key, f.subtype, f.scope,
                      f.provenance_tier AS tier, v.value, f.updated_at AS updatedAt
                 FROM fact f JOIN fact_version v ON v.fact_id=f.fact_id AND v.version=f.current_version
                WHERE f.status='active' ORDER BY f.updated_at DESC LIMIT ?`,
            )
            .all(limit);
      return json(res, 200, { ok: true, rows });
    }

    // 经历列表
    if (req.method === 'GET' && url.pathname === apiUrl('/events')) {
      const limit = parseLimit(url.searchParams.get('limit'), 30, 200);
      const rows = db
        .prepare(
          `SELECT event_id AS eventId, content, speaker_name AS speaker, scope, occurred_at AS occurredAt
             FROM event WHERE status='active' AND event_type='observation'
            ORDER BY occurred_at DESC LIMIT ?`,
        )
        .all(limit);
      return json(res, 200, { ok: true, rows });
    }

    // 改一条事实（改值写新版本，改分类直接落库，都会留审计）
    if (req.method === 'POST' && url.pathname === apiUrl('/facts/edit')) {
      const body = await readJson(req);
      const r = editFact(db, String(body.factId ?? ''), {
        value: body.value,
        subtype: body.subtype,
        reason: 'manual-ui',
      });
      const status = r.outcome === 'not-found' ? 404 : (r.outcome === 'invalid' || r.outcome === 'not-active') ? 400 : 200;
      const ok = r.outcome === 'updated' || r.outcome === 'unchanged';
      return json(res, status, { ok, ...r });
    }

    // 当前谁算主人（页面显示用）：名单 + 来源
    if (req.method === 'GET' && url.pathname === apiUrl('/owner')) {
      const info = typeof ownerInfo === 'function' ? ownerInfo() : { ids: [], reason: 'unavailable' };
      return json(res, 200, { ok: true, ids: info.ids ?? [], reason: info.reason ?? 'unknown' });
    }

    // ── 导出 / 导入 / 备份 ──
    // 配置导出：只导「非默认」的设置覆盖项，加上规矩。人设在 settings 里，跟着走。
    if (req.method === 'GET' && url.pathname === apiUrl('/export/config')) {
      const overrides = getOverrides(db);
      const rules = db
        .prepare(
          `SELECT f.canonical_key AS key, v.value AS value, f.applies_to AS appliesTo, v.version AS version
             FROM fact f JOIN fact_version v ON v.fact_id = f.fact_id AND v.version = f.current_version
            WHERE f.status = 'active' AND f.subtype = 'rule'
            ORDER BY f.canonical_key`,
        )
        .all();
      return json(res, 200, {
        ok: true,
        kind: 'tide-config',
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: overrides,
        rules: rules.map((r) => ({ key: r.key, value: r.value, appliesTo: r.appliesTo ?? 'any', version: r.version })),
      });
    }

    // 导入预览：只看差异，不落库
    if (req.method === 'POST' && url.pathname === apiUrl('/import/preview')) {
      const body = await readJson(req);
      const plan = planImport(db, body?.config ?? body);
      return json(res, plan.ok ? 200 : 400, plan);
    }

    // 导入应用：设置按键覆盖，规矩按键新增或更新；不导入聊天记忆
    if (req.method === 'POST' && url.pathname === apiUrl('/import/apply')) {
      const body = await readJson(req);
      const plan = planImport(db, body?.config ?? body);
      if (!plan.ok) return json(res, 400, plan);
      const applied = applyImport(db, plan);
      return json(res, applied.ok ? 200 : 400, applied);
    }

    // 整库备份：VACUUM INTO 生成一致快照（含未落盘的 WAL 内容），校验后下载
    if (req.method === 'GET' && url.pathname === apiUrl('/export/backup')) {
      let out;
      try {
        out = createBackup(db, { dir: dbFile ? dirname(dbFile) : undefined });
      } catch (err) {
        return json(res, 500, { ok: false, error: 'backup-threw:' + String(err?.message ?? err) });
      }
      if (!out.ok) return json(res, 500, { ok: false, error: out.error });
      const stat = statSync(out.path);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="tide-backup-${new Date().toISOString().slice(0, 10)}.db"`,
        'content-length': String(stat.size),
        'x-tide-facts': String(out.facts),
        'x-tide-events': String(out.events),
      });
      // pipeline 会在正常结束、客户端断开、传输报错三种情况下都销毁读流；
      // 收尾统一删掉整个临时目录，不在磁盘上留完整数据库副本。
      const cleanup = () => {
        try {
          rmSync(out.dir ?? out.path, { recursive: true, force: true });
        } catch {
          /* 清理失败不影响已完成的下载 */
        }
      };
      pipeline(createReadStream(out.path), res, (err) => {
        cleanup();
        if (err && !res.writableEnded) {
          try {
            res.destroy(err);
          } catch {
            /* 连接已断 */
          }
        }
      });
      return undefined;
    }

    // 受控落盘备份：固定写到数据目录的 backups/ 下并滚动保留，不接受自定义路径；
    // 供定时整理等沙箱任务在 workspace-write 下免提权触发一致性备份。
    if (req.method === 'POST' && url.pathname === apiUrl('/backup/save')) {
      const body = await readJson(req);
      if (body.path !== undefined || body.dir !== undefined) {
        return json(res, 400, { ok: false, error: 'custom-path-not-allowed' });
      }
      let maxKeep = 20;
      if (body.maxKeep !== undefined && body.maxKeep !== null && String(body.maxKeep).trim() !== '') {
        const n = Number(body.maxKeep);
        if (!Number.isInteger(n) || n < 1 || n > 100) {
          return json(res, 400, { ok: false, error: 'bad-max-keep' });
        }
        maxKeep = n;
      }
      const label = body.label === undefined || body.label === null ? '' : String(body.label);
      if (backupInFlight) {
        return json(res, 409, { ok: false, error: 'backup-in-progress' });
      }
      backupInFlight = true;
      try {
        const dir = dbFile ? join(dirname(dbFile), BACKUP_DIRNAME) : defaultBackupsDir();
        const out = saveBackup(db, { dir, maxKeep, label });
        return json(res, out.ok ? 200 : 500, out);
      } catch (err) {
        return json(res, 500, { ok: false, error: 'backup-threw:' + String(err?.message ?? err) });
      } finally {
        backupInFlight = false;
      }
    }

    // 认领主主人：把界面上点选的那个 openid 写进 owner.ids。
    // 只接受当前存在绑定里的 openid，避免调用方凭空指定。
    if (req.method === 'POST' && url.pathname === apiUrl('/owner/adopt')) {
      const body = await readJson(req);
      const openid = String(body.openid ?? '').trim();
      if (!openid) return json(res, 400, { ok: false, error: 'missing-openid' });
      let known = false;
      try {
        for (const b of readQqBindings().values()) {
          if (String(b?.peerId ?? '') === openid) known = true;
        }
      } catch {
        /* 读不到绑定就不放行 */
      }
      if (!known) return json(res, 400, { ok: false, error: 'not-a-known-binding' });
      const current = String(getOverrides(db)['owner.ids'] ?? '').trim();
      const ids = new Set(
        current
          .split(/[,，\s]+/)
          .map((x) => x.trim())
          .filter(Boolean),
      );
      ids.add(openid);
      const r = setOverride(db, 'owner.ids', [...ids].join(','));
      if (!r.ok) return json(res, 400, { ok: false, error: r.error });
      return json(res, 200, { ok: true, ownerIds: [...ids] });
    }

    // 删一条事实（走墓碑审计）
    if (req.method === 'POST' && url.pathname === apiUrl('/facts/delete')) {
      const body = await readJson(req);
      const reason = String(body.reason ?? '').trim() || 'manual-ui';
      const r = deleteFact(db, String(body.factId ?? ''), { reason });
      const ok = r.outcome === 'deleted' || r.outcome === 'already-deleted';
      return json(res, r.outcome === 'not-found' ? 404 : 200, { ok, ...r });
    }

    // 删一条经历（走墓碑审计）
    if (req.method === 'POST' && url.pathname === apiUrl('/events/delete')) {
      const body = await readJson(req);
      const eventId = String(body.eventId ?? '');
      if (!eventId) return json(res, 400, { ok: false, error: 'missing-event-id' });
      const exists = db.prepare("SELECT 1 AS n FROM event WHERE event_id=? AND status='active'").get(eventId);
      if (!exists) return json(res, 404, { ok: false, error: 'not-found' });
      deleteEvent(db, eventId, { reason: String(body.reason ?? '').trim() || 'manual-ui' });
      return json(res, 200, { ok: true, eventId });
    }

    // 关注点列表
    if (req.method === 'GET' && url.pathname === apiUrl('/attention')) {
      const rows = db
        .prepare(
          `SELECT attention_id AS id, label, note, weight, hits, last_hit_at AS lastHitAt
             FROM attention WHERE status='active' ORDER BY weight DESC, created_at DESC LIMIT 200`,
        )
        .all();
      return json(res, 200, { ok: true, rows });
    }

    // 新增一条主动关注点（用户手动设置不受默认屏蔽词拦截）
    if (req.method === 'POST' && url.pathname === apiUrl('/attention/add')) {
      const body = await readJson(req);
      const label = String(body.label ?? '').trim().slice(0, 80);
      if (!label) return json(res, 400, { ok: false, error: 'missing-label' });
      const note = body.note === undefined || body.note === null ? null : String(body.note).trim().slice(0, 200) || null;
      let weight = 0.8;
      if (body.weight !== undefined && body.weight !== null && String(body.weight).trim() !== '') {
        weight = Number(body.weight);
        if (!Number.isFinite(weight) || weight < 0 || weight > 1) {
          return json(res, 400, { ok: false, error: 'bad-weight' });
        }
      }
      const id = addAttention(db, {
        kind: 'topic',
        label,
        note,
        weight,
        ttlDays: cfg.attention?.ttlDays ?? 30,
        skipBlock: true,
      });
      if (!id) return json(res, 400, { ok: false, error: 'invalid-label' });
      try {
        void onAttentionAdded?.({ id, rowid: attentionRowid(db, id), label, note });
      } catch {
        /* 补算失败不影响关注点写入 */
      }
      return json(res, 200, { ok: true, id });
    }

    // 退休一个关注点
    if (req.method === 'POST' && url.pathname === apiUrl('/attention/retire')) {
      const body = await readJson(req);
      const id = String(body.id ?? '');
      if (!id) return json(res, 400, { ok: false, error: 'missing-id' });
      const exists = db.prepare('SELECT 1 FROM attention WHERE attention_id=?').get(id);
      if (!exists) return json(res, 404, { ok: false, error: 'not-found' });
      retireAttention(db, id);
      return json(res, 200, { ok: true, retired: id });
    }

    return json(res, 404, { ok: false, error: 'not-found' });
  };

  // 所有 readJson 调用统一在外层兜住：超限 413，解析失败 400，其余 500。
  return async (req, res) => {
    try {
      return await handle(req, res);
    } catch (err) {
      if (res.headersSent) {
        try {
          res.destroy(err);
        } catch {
          /* 连接可能已断 */
        }
        return undefined;
      }
      if (err?.code === 'too-large') return json(res, 413, { ok: false, error: 'too-large' });
      if (err instanceof SyntaxError) return json(res, 400, { ok: false, error: 'invalid-json' });
      return json(res, 500, { ok: false, error: 'internal-error' });
    }
  };
}

/** 单一路由：/tide 与 /tide/api/* 共用一个前缀处理器。 */
export function createPluginHandler(db, { dbFile, cfg, ownerInfo, onAttentionAdded, getRecentWarns } = {}) {
  const api = createApiHandler(db, { cfg, ownerInfo, dbFile, onAttentionAdded, getRecentWarns });
  const page = createStatusHandler(db, { dbFile, cfg, getRecentWarns });
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === API_BASE || url.pathname.startsWith(API_BASE + '/')) {
      return api(req, res);
    }
    if (url.pathname === ROUTE || url.pathname === ROUTE + '/') {
      return page(req, res);
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  };
}
