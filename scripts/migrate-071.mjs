// 0.7.1 一次性幂等数据迁移脚本：
// 1) 修复未来日期的 active 事件（occurred_at > now + 10min → 回退到有效 observed_at）
// 2) 收口 active 事实的 entity_id（self → 'assistant'，其余 → user_id）
// 3) 当提供/解析出唯一主人 ID 时，把 user_id 为 session-* 的本地会话 active 事实归属到主人（保留 scope='local'）
//
// 默认只读 --dry-run；传 --apply 才会执行，且落库前默认通过 saveBackup 生成已校验快照。
// 用法：
//   node scripts/migrate-071.mjs [--db <path>] [--owner <ownerId>] [--dry-run | --apply] [--json] [--skip-backup]
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { BACKUP_DIRNAME, defaultDbFile } from '../lib/const.js';
import { tx } from '../lib/db.js';
import { normalizeEntityId } from '../lib/facts.js';
import { resolveOwnerIds, singleOwnerId } from '../lib/scope.js';
import { getOverrides } from '../lib/settings.js';
import { MAX_FUTURE_SKEW_MS, clampOccurredAt } from '../lib/time.js';
import { saveBackup } from '../lib/transfer.js';

const factKey = (userId, entityId, canonicalKey, subtype) => `${userId}\0${entityId}\0${canonicalKey}\0${subtype}`;

function resolveUniqueOwner(db, explicitOwner) {
  if (explicitOwner !== undefined && explicitOwner !== null && String(explicitOwner).trim() !== '') {
    return { ownerId: String(explicitOwner).trim(), source: 'cli-flag' };
  }
  try {
    const configured = getOverrides(db)['owner.ids'] ?? '';
    const solo = singleOwnerId(resolveOwnerIds({ configured }));
    if (solo) return { ownerId: solo, source: 'db-settings' };
  } catch {
    /* ignore */
  }
  return { ownerId: null, source: 'none' };
}

/** 只读扫描并生成 0.7.1 迁移计划（不改库）。 */
export function planMigration071(db, { ownerId = null, now = Date.now() } = {}) {
  const soloOwner = ownerId && String(ownerId).trim() ? String(ownerId).trim() : null;

  // 1) 未来日期 active 事件
  const futureRows = db
    .prepare(
      `SELECT event_id AS eventId, event_type AS eventType, occurred_at AS occurredAt, observed_at AS observedAt, scope
         FROM event
        WHERE status = 'active'
          AND event_type IN ('observation', 'conversation')
          AND occurred_at > ?
        ORDER BY occurred_at DESC`,
    )
    .all(now + MAX_FUTURE_SKEW_MS);

  const futureEvents = futureRows.map((row) => {
    const safeObserved =
      Number.isFinite(row.observedAt) && row.observedAt > 0 && row.observedAt <= now + MAX_FUTURE_SKEW_MS
        ? Math.round(row.observedAt)
        : now;
    const nextOccurredAt = clampOccurredAt(row.occurredAt, { observedAt: safeObserved, kind: 'event', allowNull: false });
    return {
      eventId: row.eventId,
      eventType: row.eventType,
      scope: row.scope,
      fromOccurredAt: row.occurredAt,
      toOccurredAt: nextOccurredAt,
    };
  });

  // 2) active 事实的 entity_id 归一 + local session-* 归属迁移（统一在目标键空间做碰撞检查）
  const activeFacts = db
    .prepare(
      `SELECT fact_id AS factId, user_id AS userId, entity_id AS entityId, canonical_key AS canonicalKey,
              subtype, scope, asserted_by AS assertedBy, subject_id AS subjectId, updated_at AS updatedAt
         FROM fact
        WHERE status = 'active'
        ORDER BY updated_at DESC, fact_id ASC`,
    )
    .all();

  // 先登记不需要移动的既有 active 键，保证移动项不会撞上已有记录
  const occupied = new Map();
  const candidates = [];
  for (const row of activeFacts) {
    const migrateLocal = Boolean(soloOwner && String(row.userId ?? '').startsWith('session-'));
    const nextUserId = migrateLocal ? soloOwner : row.userId;
    const nextEntityId = normalizeEntityId({ userId: nextUserId, entityId: row.entityId, subtype: row.subtype });
    const needsEntity = nextEntityId !== row.entityId;
    if (!migrateLocal && !needsEntity) {
      occupied.set(factKey(row.userId, row.entityId, row.canonicalKey, row.subtype), row.factId);
      continue;
    }
    candidates.push({
      ...row,
      nextUserId,
      nextEntityId,
      migrateLocal,
      needsEntity,
    });
  }

  const factUpdates = [];
  const conflicts = [];
  for (const cand of candidates) {
    const targetKey = factKey(cand.nextUserId, cand.nextEntityId, cand.canonicalKey, cand.subtype);
    if (occupied.has(targetKey)) {
      conflicts.push({
        factId: cand.factId,
        canonicalKey: cand.canonicalKey,
        subtype: cand.subtype,
        from: { userId: cand.userId, entityId: cand.entityId },
        to: { userId: cand.nextUserId, entityId: cand.nextEntityId },
        conflictsWith: occupied.get(targetKey),
      });
      continue;
    }
    occupied.set(targetKey, cand.factId);
    factUpdates.push({
      factId: cand.factId,
      canonicalKey: cand.canonicalKey,
      subtype: cand.subtype,
      scope: cand.scope,
      fromUserId: cand.userId,
      toUserId: cand.nextUserId,
      fromEntityId: cand.entityId,
      toEntityId: cand.nextEntityId,
      migrateLocal: cand.migrateLocal,
      needsEntity: cand.needsEntity,
    });
  }

  const localSessionsRemaining = soloOwner
    ? 0
    : activeFacts.filter((r) => String(r.userId ?? '').startsWith('session-')).length;

  return {
    ownerId: soloOwner,
    futureEvents,
    factUpdates,
    conflicts,
    counts: {
      futureEvents: futureEvents.length,
      entityNormalized: factUpdates.filter((u) => u.needsEntity).length,
      localOwnerMigrated: factUpdates.filter((u) => u.migrateLocal).length,
      totalFactUpdates: factUpdates.length,
      conflicts: conflicts.length,
      localSessionsPendingOwner: localSessionsRemaining,
    },
  };
}

/** 在单个事务内应用 0.7.1 迁移，并对每条改动写 tombstone 审计（幂等）。 */
export function applyMigration071(db, { ownerId = null, now = Date.now() } = {}) {
  const plan = planMigration071(db, { ownerId, now });
  if (plan.futureEvents.length === 0 && plan.factUpdates.length === 0) {
    return { applied: false, ...plan };
  }

  const stamp = now;
  const updEvent = db.prepare('UPDATE event SET occurred_at = ? WHERE event_id = ?');
  const updFact = db.prepare(
    `UPDATE fact
        SET user_id = ?,
            entity_id = ?,
            asserted_by = CASE WHEN asserted_by = user_id THEN ? ELSE asserted_by END,
            subject_id = CASE
              WHEN subtype = 'self' THEN 'assistant'
              WHEN subject_id = user_id OR subject_id = entity_id THEN ?
              ELSE subject_id
            END,
            updated_at = ?
      WHERE fact_id = ?`,
  );
  const addAudit = db.prepare(
    'INSERT OR IGNORE INTO tombstone(target_type, target_id, created_at, reason) VALUES (?,?,?,?)',
  );

  tx(db, () => {
    for (const ev of plan.futureEvents) {
      updEvent.run(ev.toOccurredAt, ev.eventId);
      addAudit.run(
        'event_migrate',
        `${ev.eventId}#071`,
        stamp,
        `migrate-071:clamp-occurred-at:${ev.fromOccurredAt}->${ev.toOccurredAt}`,
      );
    }
    for (const u of plan.factUpdates) {
      updFact.run(u.toUserId, u.toEntityId, u.toUserId, u.toEntityId, stamp, u.factId);
      const tags = [];
      if (u.migrateLocal) tags.push('local-owner');
      if (u.needsEntity) tags.push('entity-id');
      addAudit.run(
        'fact_migrate',
        `${u.factId}#071`,
        stamp,
        `migrate-071:${tags.join('+')}`,
      );
    }
  });

  return { applied: true, ...plan };
}

function parseArgs(argv) {
  const out = {
    dbFile: process.env.MEMORY_DB ?? defaultDbFile(),
    owner: null,
    apply: false,
    json: false,
    skipBackup: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.apply = false;
    else if (a === '--json') out.json = true;
    else if (a === '--skip-backup') out.skipBackup = true;
    else if (a === '--db' && argv[i + 1]) out.dbFile = argv[++i];
    else if (a === '--owner' && argv[i + 1]) out.owner = argv[++i];
  }
  return out;
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(args.dbFile)) {
    const err = { ok: false, error: 'db-not-found', dbFile: args.dbFile };
    console.error(args.json ? JSON.stringify(err, null, 2) : `数据库不存在: ${args.dbFile}`);
    process.exit(1);
  }

  const db = new DatabaseSync(args.dbFile, { readOnly: !args.apply });
  try {
    const owner = resolveUniqueOwner(db, args.owner);
    if (!args.apply) {
      const plan = planMigration071(db, { ownerId: owner.ownerId });
      const report = {
        ok: true,
        mode: 'dry-run',
        dbFile: args.dbFile,
        ownerSource: owner.source,
        ownerResolved: Boolean(owner.ownerId),
        counts: plan.counts,
        futureEvents: plan.futureEvents,
        conflicts: plan.conflicts,
        sampleFactUpdates: plan.factUpdates.slice(0, 10).map((u) => ({
          factId: u.factId,
          canonicalKey: u.canonicalKey,
          subtype: u.subtype,
          migrateLocal: u.migrateLocal,
          needsEntity: u.needsEntity,
        })),
      };
      if (args.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`模式: dry-run（只读，未修改数据库）`);
        console.log(`库文件: ${args.dbFile}`);
        console.log(`唯一主人来源: ${owner.source}${owner.ownerId ? '（已解析）' : '（未解析，本地会话归属项将跳过，可用 --owner <id> 指定）'}`);
        console.log('计划改动:', JSON.stringify(plan.counts));
        if (plan.futureEvents.length) console.log('未来日期事件:', JSON.stringify(plan.futureEvents));
        if (plan.conflicts.length) console.log('键冲突（将跳过）:', JSON.stringify(plan.conflicts));
      }
      process.exit(0);
    }

    let backup = null;
    if (!args.skipBackup) {
      const backupDir = join(dirname(args.dbFile), BACKUP_DIRNAME);
      backup = saveBackup(db, { dir: backupDir, label: 'pre-migrate-071' });
      if (!backup.ok) {
        console.error(args.json ? JSON.stringify({ ok: false, error: backup.error }, null, 2) : `迁移前备份失败，已中止: ${backup.error}`);
        process.exit(1);
      }
    }

    const result = applyMigration071(db, { ownerId: owner.ownerId });
    const report = {
      ok: true,
      mode: 'apply',
      dbFile: args.dbFile,
      ownerSource: owner.source,
      ownerResolved: Boolean(owner.ownerId),
      backup: backup ? { path: backup.path, size: backup.size, sha256: backup.sha256 } : null,
      applied: result.applied,
      counts: result.counts,
      conflicts: result.conflicts,
    };
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      if (backup) console.log(`已生成迁移前备份: ${backup.path} (${backup.size} bytes, sha256=${backup.sha256.slice(0, 12)}…)`);
      console.log(`迁移结果: applied=${result.applied}`, JSON.stringify(result.counts));
      if (result.conflicts.length) console.log('跳过冲突:', JSON.stringify(result.conflicts));
    }
  } finally {
    db.close();
  }
}
