// 配置导入导出与整库备份。
// 导入只改设置和规矩，不导入聊天记忆、历史审计或原始日志。

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { DEFAULTS } from './schema.js';
import { DB_FILENAME, defaultBackupsDir } from './const.js';
import { getOverrides, setOverride, isKnownKey } from './settings.js';
import { editFact, writeFact } from './facts.js';
import { scrubIdentifiers } from './scrub.js';

const RULE_SCOPES = new Set(['any', 'group', 'private', 'local']);

/** 校验一份导入文件是不是我们认识的形状。 */
export function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'not-an-object' };
  const kind = raw.kind;
  if (kind !== undefined && kind !== 'tide-config') return { ok: false, error: 'wrong-kind' };
  if (kind === 'tide-config' && raw.version !== undefined && raw.version > 1) {
    return { ok: false, error: 'newer-format' };
  }
  const settings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  const rules = Array.isArray(raw.rules) ? raw.rules : [];
  const unknownKeys = Object.keys(settings).filter((k) => !isKnownKey(k));
  return { ok: true, settings, rules, unknownKeys };
}

/** 只看差异：哪些设置会变、哪些规矩是新增的。 */
export function planImport(db, raw) {
  const norm = normalizeConfig(raw);
  if (!norm.ok) return norm;
  const current = getOverrides(db);
  const settings = [];
  for (const [key, value] of Object.entries(norm.settings)) {
    if (!isKnownKey(key)) continue; // 旧版本或别的插件留下的键，跳过
    const from = Object.prototype.hasOwnProperty.call(current, key) ? current[key] : DEFAULTS[key];
    if (String(from) === String(value)) continue;
    settings.push({ key, from, to: value });
  }
  const existing = new Map();
  const activeRules = db.prepare(
    `SELECT f.fact_id AS factId, f.canonical_key AS key, f.applies_to AS appliesTo, v.value FROM fact f
           JOIN fact_version v ON v.fact_id=f.fact_id AND v.version=f.current_version
          WHERE f.status='active' AND f.subtype='rule'`,
  ).all();
  for (const rule of activeRules) {
    const matches = existing.get(rule.key) ?? [];
    matches.push(rule);
    existing.set(rule.key, matches);
  }
  const rules = { added: [], updated: [], same: 0 };
  const changedKeys = new Set();
  const unchangedKeys = new Set();
  for (const r of norm.rules) {
    const key = String(r?.key ?? '').trim();
    if (!key) continue;
    const value = scrubIdentifiers(r.value);
    const appliesTo = String(r?.appliesTo ?? 'any');
    if (!RULE_SCOPES.has(appliesTo)) return { ok: false, error: 'invalid-rule-scope', key };
    const matches = existing.get(key) ?? [];
    if (matches.some((rule) => (rule.value === r.value || rule.value === value) && rule.appliesTo === appliesTo)) {
      if (changedKeys.has(key)) return { ok: false, error: 'ambiguous-rule-key', key };
      unchangedKeys.add(key);
      rules.same += 1;
      continue;
    }
    if (matches.length > 1 || changedKeys.has(key) || unchangedKeys.has(key)) {
      return { ok: false, error: 'ambiguous-rule-key', key };
    }
    changedKeys.add(key);
    const [currentRule] = matches;
    const item = { key, value: currentRule?.value === r.value ? r.value : value, appliesTo };
    if (currentRule) rules.updated.push({ ...item, factId: currentRule.factId });
    else rules.added.push(item);
  }
  return { ok: true, kind: 'tide-import-plan', settings, rules, skippedKeys: norm.unknownKeys };
}

/**
 * 应用导入。已有规矩沿用原来的事实 ID、归属和证据等级。
 */
export function applyImport(db, plan, { assertRule = assertRuleInput } = {}) {
  if (!plan?.ok) return plan;
  const applied = { settings: 0, rules: 0, rejected: [] };
  for (const item of plan.settings) {
    const r = setOverride(db, item.key, item.to);
    if (r.ok) applied.settings += 1;
    else applied.rejected.push({ key: item.key, error: r.error });
  }
  for (const item of [...plan.rules.added, ...plan.rules.updated]) {
    const gate = assertRule(item.key, item.value, item.appliesTo);
    if (!gate.ok) {
      applied.rejected.push({ key: item.key, error: gate.error });
      continue;
    }
    if (item.factId) {
      const edit = editFact(db, item.factId, {
        value: item.value,
        appliesTo: item.appliesTo,
        reason: 'config-import',
        maxValueLength: Infinity,
      });
      if (edit.outcome === 'updated') applied.rules += 1;
      else if (edit.outcome !== 'unchanged') applied.rejected.push({ key: item.key, error: edit.error ?? edit.outcome });
      continue;
    }
    const r = writeFact(db, {
      userId: 'system',
      entityId: 'system',
      assertedBy: 'import',
      subjectId: 'system',
      canonicalKey: item.key,
      subtype: 'rule',
      value: item.value,
      appliesTo: item.appliesTo ?? 'any',
      provenanceTier: 'source_verifiable',
    });
    if (r.outcome === 'created' || r.outcome === 'replaced') applied.rules += 1;
    else applied.rejected.push({ key: item.key, error: r.outcome });
  }
  return { ok: applied.rejected.length === 0, ...applied };
}

/** 规矩只接受 rule.* 键、非空内容和已知的适用范围。 */
export function assertRuleInput(key, value, appliesTo = 'any') {
  if (!/^rule\./.test(String(key ?? ''))) return { ok: false, error: 'not-a-rule-key' };
  if (!String(value ?? '').trim()) return { ok: false, error: 'empty-value' };
  if (!RULE_SCOPES.has(appliesTo)) return { ok: false, error: 'invalid-rule-scope' };
  return { ok: true };
}

/**
 * 一致性备份：VACUUM INTO 会把 WAL 里已提交但未合并的内容一起写进快照。
 * 生成后立刻只读打开校验完整性和条数，通过才交出去。
 */
export function createBackup(db, { dir } = {}) {
  const base = dir ?? tmpdir();
  const workDir = mkdtempSync(join(base, 'tide-backup-'));
  const out = join(workDir, DB_FILENAME);
  try {
    db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  } catch (err) {
    rmSync(workDir, { recursive: true, force: true });
    return { ok: false, error: `vacuum-failed:${String(err?.message ?? err)}` };
  }
  let check;
  let copy = null;
  try {
    copy = new DatabaseSync(out, { readOnly: true });
    const integrity = copy.prepare('PRAGMA integrity_check').get();
    const facts = copy.prepare("SELECT count(*) c FROM fact WHERE status='active'").get().c;
    const events = copy.prepare("SELECT count(*) c FROM event WHERE status='active'").get().c;
    check = { integrity: Object.values(integrity ?? {})[0], facts, events };
  } catch (err) {
    try {
      copy?.close();
    } catch {
      /* 已关闭 */
    }
    rmSync(workDir, { recursive: true, force: true });
    return { ok: false, error: `verify-failed:${String(err?.message ?? err)}` };
  }
  try {
    copy?.close();
  } catch {
    /* 已关闭 */
  }
  if (String(check.integrity) !== 'ok') {
    rmSync(workDir, { recursive: true, force: true });
    return { ok: false, error: `integrity:${check.integrity}` };
  }
  const size = statSync(out).size;
  if (!size) {
    rmSync(workDir, { recursive: true, force: true });
    return { ok: false, error: 'empty-backup' };
  }
  return { ok: true, path: out, dir: workDir, size, facts: check.facts, events: check.events };
}

const BACKUP_FILE_RE = /^tide-backup-.*\.db$/;

function sanitizeBackupLabel(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

function verifyBackupFile(filePath) {
  let copy = null;
  try {
    copy = new DatabaseSync(filePath, { readOnly: true });
    const integrity = copy.prepare('PRAGMA integrity_check').get();
    const facts = copy.prepare("SELECT count(*) c FROM fact WHERE status='active'").get().c;
    const events = copy.prepare("SELECT count(*) c FROM event WHERE status='active'").get().c;
    const ok = String(Object.values(integrity ?? {})[0]) === 'ok';
    return { ok, integrity: Object.values(integrity ?? {})[0], facts, events };
  } finally {
    try {
      copy?.close();
    } catch {
      /* 已关闭 */
    }
  }
}

/**
 * 受控落盘备份：固定写进目标备份目录（默认 ~/.dsh/tide/backups/），
 * VACUUM INTO 同目录临时文件 → integrity_check + 计数 + sha256 → 原子重命名 → 滚动保留最近 maxKeep 份。
 * 只清理本函数生成的 tide-backup-*.db，不碰用户手工放置的其他备份文件。
 */
export function saveBackup(db, { dir, maxKeep = 20, label = '' } = {}) {
  const targetDir = dir ?? defaultBackupsDir();
  const keep = Math.max(1, Math.min(100, Math.floor(Number(maxKeep) || 20)));
  const cleanLabel = sanitizeBackupLabel(label);
  try {
    mkdirSync(targetDir, { recursive: true });
  } catch (err) {
    return { ok: false, error: `mkdir-failed:${String(err?.message ?? err)}` };
  }

  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = join(targetDir, `.tide-backup-${nonce}.tmp`);
  const cleanupTmp = () => {
    for (const p of [tmpPath, `${tmpPath}-wal`, `${tmpPath}-shm`]) {
      try {
        rmSync(p, { force: true });
      } catch {
        /* ignore */
      }
    }
  };

  try {
    db.exec(`VACUUM INTO '${tmpPath.replace(/'/g, "''")}'`);
  } catch (err) {
    cleanupTmp();
    return { ok: false, error: `vacuum-failed:${String(err?.message ?? err)}` };
  }

  let check;
  try {
    check = verifyBackupFile(tmpPath);
  } catch (err) {
    cleanupTmp();
    return { ok: false, error: `verify-failed:${String(err?.message ?? err)}` };
  }
  if (!check.ok) {
    cleanupTmp();
    return { ok: false, error: `integrity:${check.integrity}` };
  }

  let size;
  let sha256;
  try {
    size = statSync(tmpPath).size;
    if (!size) {
      cleanupTmp();
      return { ok: false, error: 'empty-backup' };
    }
    sha256 = createHash('sha256').update(readFileSync(tmpPath)).digest('hex');
  } catch (err) {
    cleanupTmp();
    return { ok: false, error: `hash-failed:${String(err?.message ?? err)}` };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = cleanLabel ? `-${cleanLabel}` : '';
  let filename = `tide-backup-${stamp}${suffix}.db`;
  let finalPath = join(targetDir, filename);
  try {
    // 同一毫秒连调两次时加短随机后缀，防止覆盖刚生成的备份
    try {
      statSync(finalPath);
      filename = `tide-backup-${stamp}-${Math.random().toString(36).slice(2, 6)}${suffix}.db`;
      finalPath = join(targetDir, filename);
    } catch {
      /* 目标不存在，直接使用 */
    }
    renameSync(tmpPath, finalPath);
  } catch (err) {
    cleanupTmp();
    return { ok: false, error: `rename-failed:${String(err?.message ?? err)}` };
  }

  let pruned = 0;
  let retained = 1;
  try {
    const entries = readdirSync(targetDir)
      .filter((name) => BACKUP_FILE_RE.test(name))
      .map((name) => {
        const p = join(targetDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(p).mtimeMs;
        } catch {
          /* ignore */
        }
        return { name, path: p, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    for (const old of entries.slice(keep)) {
      try {
        rmSync(old.path, { force: true });
        pruned += 1;
      } catch {
        /* 清理旧文件失败不影响本次已落盘的备份 */
      }
    }
    retained = Math.min(entries.length, keep);
  } catch {
    /* 列目录异常不影响本次结果 */
  }

  return {
    ok: true,
    path: finalPath,
    filename,
    size,
    sha256,
    facts: check.facts,
    events: check.events,
    retained,
    pruned,
  };
}
