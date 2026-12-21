// 事实层：证据分级、时间仲裁、CAS 写入、插入竞态重试、冲突标记。
import { indexFact, unindexFact } from './fts.js';
import { scrubIdentifiers } from './scrub.js';
import { clampOccurredAt, normalizeTimestampMs } from './time.js';

/** 删掉某个事实所有版本的向量（删除事实时用）。 */
export function pruneVectorsForFact(db, factId) {
  try {
    const rows = db.prepare('SELECT rowid FROM fact_version WHERE fact_id = ?').all(factId);
    for (const r of rows) {
      try {
        db.prepare('DELETE FROM vec_fact WHERE rowid = ?').run(BigInt(r.rowid));
      } catch {
        /* 向量表不存在则跳过 */
      }
    }
  } catch {
    /* ignore */
  }
}

/** 删掉某一版本的向量（覆盖写时用，避免旧值继续参与 KNN）。 */
export function pruneVectorForVersion(db, factId, version) {
  try {
    const row = db.prepare('SELECT rowid FROM fact_version WHERE fact_id = ? AND version = ?').get(factId, version);
    if (row) db.prepare('DELETE FROM vec_fact WHERE rowid = ?').run(BigInt(row.rowid));
  } catch {
    /* ignore */
  }
}
import { tx } from './db.js';

export const TIER_RANK = { human_explicit: 3, source_verifiable: 2, agent_inferred: 1 };
export const MAX_ATTEMPTS = 3;

const now = () => Date.now();

/** 事实的实体归属归一：除 self / assistant 外一律锚定到 userId，避免模型自由串绕过唯一键。 */
export function normalizeEntityId({ userId, entityId, subtype } = {}) {
  if (subtype === 'self' || entityId === 'assistant') return 'assistant';
  return userId ?? entityId ?? null;
}

function readActive(db, { userId, entityId, canonicalKey, subtype }) {
  return db
    .prepare(
      `SELECT * FROM fact
        WHERE user_id = ? AND entity_id = ? AND canonical_key = ? AND subtype = ? AND status = 'active'
        LIMIT 1`,
    )
    .get(userId, entityId, canonicalKey, subtype);
}

/**
 * 冲突裁决（§4.4）：先比来源层级，同层级再比 occurred_at。
 * 返回 'replace'（新事实胜）或 'conflict'（裁决不了，进 pending）。
 */
export function adjudicate(candidate, current) {
  if (!current) return 'replace';
  const ct = TIER_RANK[candidate.provenanceTier] ?? 0;
  const et = TIER_RANK[current.provenance_tier] ?? 0;
  if (ct > et) return 'replace';
  if (ct < et) return 'conflict'; // 低层级不得覆盖高层级，但先按冲突保留
  const cAt = candidate.occurredAt ?? candidate.observedAt ?? now();
  const eAt = current.occurred_at ?? current.observed_at ?? 0;
  if (cAt > eAt) return 'replace';
  if (cAt < eAt) return 'conflict';
  return 'conflict';
}

function factSearchText(cand) {
  const evidence = cand.surface ?? cand.evidence;
  return evidence && evidence !== cand.value ? `${cand.value} ${scrubIdentifiers(evidence)}` : cand.value;
}

function insertVersion(db, factId, version, value, status, cand, t = now()) {
  // surface：证据原句，用于中文语义召回（canonical_key 是英文，单独不可检索）
  const surface = cand.surface ?? cand.evidence ?? null;
  db.prepare(
    `INSERT INTO fact_version(fact_id,version,value,status,valid_from,valid_to,occurred_at,observed_at,created_at,
                              embedding_model_version,embedding_pending,surface)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    factId,
    version,
    value,
    status,
    cand.validFrom ?? null,
    cand.validTo ?? null,
    cand.occurredAt ?? null,
    cand.observedAt ?? t,
    t,
    cand.embeddingModelVersion ?? null,
    cand.embeddingPending ? 1 : 0,
    surface,
  );
  return db.prepare('SELECT rowid FROM fact_version WHERE fact_id = ? AND version = ?').get(factId, version).rowid;
}

function newFactId() {
  return `fact-${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 写入一个事实候选。
 * @returns {{factId,status,version,outcome,versionRowid,conflictWith?}}
 * outcome: created | replaced | conflicted | skipped
 */
export function writeFact(db, rawCand) {
  const t0 = now();
  const observedAt = normalizeTimestampMs(rawCand.observedAt) ?? t0;
  const occurredAt =
    rawCand.occurredAt === null || rawCand.occurredAt === undefined
      ? null
      : clampOccurredAt(rawCand.occurredAt, { observedAt, kind: 'fact', allowNull: false });
  const subtype = rawCand.subtype ?? 'profile';
  const entityId = normalizeEntityId({ userId: rawCand.userId, entityId: rawCand.entityId, subtype });
  const cand = {
    ...rawCand,
    value: scrubIdentifiers(rawCand.value),
    subtype,
    entityId,
    observedAt,
    occurredAt,
  };
  const base = {
    userId: cand.userId,
    entityId,
    canonicalKey: cand.canonicalKey,
    subtype,
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const current = readActive(db, base);
    const verdict = adjudicate(cand, current);

    if (!current) {
      // 插入竞态：唯一约束冲突 → 重读后重试
      try {
        return tx(db, () => {
          const factId = newFactId();
          db.prepare(
            `INSERT INTO fact(fact_id,user_id,entity_id,canonical_key,subtype,status,current_version,
                              asserted_by,subject_id,attribution,provenance_tier,valid_from,valid_to,
                              occurred_at,observed_at,updated_at,source_record_id,scope,applies_to)
             VALUES (?,?,?,?,?, 'active', 1, ?,?,?,?,?,?,?,?,?,?,?,?)`,
          ).run(
            factId,
            base.userId,
            base.entityId,
            base.canonicalKey,
            base.subtype,
            cand.assertedBy ?? null,
            cand.subjectId ?? base.userId,
            cand.attribution ?? null,
            cand.provenanceTier,
            cand.validFrom ?? null,
            cand.validTo ?? null,
            cand.occurredAt ?? null,
            cand.observedAt ?? t0,
            t0,
            cand.sourceRecordId ?? null,
            cand.scope ?? 'unknown',
            cand.appliesTo ?? 'any',
          );
          const rowid = insertVersion(db, factId, 1, cand.value, 'active', cand, t0);
          indexFact(db, factId, factSearchText(cand));
          return { factId, status: 'active', version: 1, outcome: 'created', versionRowid: rowid };
        });
      } catch (err) {
        if (/UNIQUE/.test(String(err?.message))) continue;
        throw err;
      }
    }

    if (verdict === 'replace') {
      return tx(db, () => {
        const nextVersion = current.current_version + 1;
        const prevValue = db
          .prepare('SELECT value FROM fact_version WHERE fact_id=? AND version=?')
          .get(current.fact_id, current.current_version)?.value;
        db.prepare(`UPDATE fact_version SET status='superseded', valid_to=? WHERE fact_id=? AND version=?`).run(
          cand.validFrom ?? t0,
          current.fact_id,
          current.current_version,
        );
        // 旧事实的有效区间截止到新事实生效点
        pruneVectorForVersion(db, current.fact_id, current.current_version);
        const rowid = insertVersion(db, current.fact_id, nextVersion, cand.value, 'active', cand, t0);
        db.prepare(
          `UPDATE fact SET status='active', current_version=?, updated_at=?, asserted_by=?, subject_id=?,
                            attribution=?, provenance_tier=?, valid_from=?, valid_to=?, occurred_at=?,
                            observed_at=?, source_record_id=?, scope=?, applies_to=COALESCE(?, applies_to), conflicts_with=NULL
            WHERE fact_id=?`,
        ).run(
          nextVersion,
          t0,
          cand.assertedBy ?? current.asserted_by,
          cand.subjectId ?? current.subject_id,
          cand.attribution ?? current.attribution,
          cand.provenanceTier,
          cand.validFrom ?? null,
          cand.validTo ?? null,
          cand.occurredAt ?? null,
          cand.observedAt ?? t0,
          cand.sourceRecordId ?? null,
          cand.scope ?? current.scope ?? 'unknown',
          cand.appliesTo ?? null,
          current.fact_id,
        );
        indexFact(db, current.fact_id, factSearchText(cand));
        return {
          factId: current.fact_id,
          status: 'active',
          version: nextVersion,
          outcome: 'replaced',
          versionRowid: rowid,
          previousValue: prevValue,
        };
      });
    }

    // conflict：新候选进 pending_confirmation，旧 active 保持，写冲突记录
    return tx(db, () => {
      const factId = newFactId();
      db.prepare(
        `INSERT INTO fact(fact_id,user_id,entity_id,canonical_key,subtype,status,current_version,
                          asserted_by,subject_id,attribution,provenance_tier,valid_from,valid_to,
                          occurred_at,observed_at,updated_at,source_record_id,conflicts_with)
         VALUES (?,?,?,?,?, 'pending_confirmation', 1, ?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        factId,
        base.userId,
        base.entityId,
        base.canonicalKey,
        base.subtype,
        cand.assertedBy ?? null,
        cand.subjectId ?? base.userId,
        cand.attribution ?? null,
        cand.provenanceTier,
        cand.validFrom ?? null,
        cand.validTo ?? null,
        cand.occurredAt ?? null,
        cand.observedAt ?? t0,
        t0,
        cand.sourceRecordId ?? null,
        JSON.stringify([current.fact_id]),
      );
      const rowid = insertVersion(db, factId, 1, cand.value, 'pending_confirmation', cand, t0);
      // 双向标记
      const prev = current.conflicts_with ? JSON.parse(current.conflicts_with) : [];
      db.prepare('UPDATE fact SET conflicts_with = ? WHERE fact_id = ?').run(
        JSON.stringify([...new Set([...prev, factId])]),
        current.fact_id,
      );
      db.prepare(
        `INSERT INTO fact_conflict(conflict_id,fact_a,fact_b,reason,resolved,created_at)
         VALUES (?,?,?,?,0,?)`,
      ).run(`conf-${factId}`, current.fact_id, factId, 'tier/time undecidable', t0);
      return { factId, status: 'pending_confirmation', version: 1, outcome: 'conflicted', versionRowid: rowid, conflictWith: current.fact_id };
    });
  }
  return { outcome: 'skipped', reason: 'insert-race-exhausted' };
}

export function confirmFact(db, factId, value) {
  return tx(db, () => {
    const row = db
      .prepare(
        `SELECT f.*, v.value AS cur_value FROM fact f
           JOIN fact_version v ON v.fact_id=f.fact_id AND v.version=f.current_version
          WHERE f.fact_id=? AND f.status='pending_confirmation'`,
      )
      .get(factId);
    if (!row) return { outcome: 'not-found' };
    const active = readActive(db, {
      userId: row.user_id,
      entityId: row.entity_id,
      canonicalKey: row.canonical_key,
      subtype: row.subtype,
    });
    const nextVersion = row.current_version + 1;
    const t0 = now();
    if (active && active.fact_id !== factId) {
      db.prepare(`UPDATE fact SET status='superseded', updated_at=? WHERE fact_id=?`).run(t0, active.fact_id);
      db.prepare(`UPDATE fact_version SET status='superseded', valid_to=? WHERE fact_id=? AND status='active'`).run(t0, active.fact_id);
      unindexFact(db, active.fact_id);
      pruneVectorsForFact(db, active.fact_id);
    }
    insertVersion(db, factId, nextVersion, value ?? row.cur_value, 'active', {}, t0);
    db.prepare(`UPDATE fact SET status='active', current_version=?, updated_at=?, conflicts_with=NULL WHERE fact_id=?`).run(
      nextVersion,
      t0,
      factId,
    );
    indexFact(db, factId, value ?? row.cur_value);
    return { outcome: 'confirmed', factId, version: nextVersion };
  });
}

/** 允许的分类，与抽取侧保持同一套。 */
export const FACT_SUBTYPES = new Set(['profile', 'preference', 'todo', 'rule', 'relation', 'self']);

/**
 * 人工改一条事实：改值写新版本（旧版本留痕），分类和规矩适用范围直接落库。
 * 归属（user_id / entity_id）**不允许**改——那是「这条是谁的」，改了等于伪造来源。
 */
export function editFact(db, factId, { value, subtype, appliesTo, reason = 'manual', maxValueLength = 2000 } = {}) {
  const wantValue = value === undefined ? undefined : String(value).trim();
  if (wantValue !== undefined && (!wantValue || wantValue.length > maxValueLength)) {
    return { outcome: 'invalid', error: 'value-length' };
  }
  if (subtype !== undefined && !FACT_SUBTYPES.has(String(subtype))) {
    return { outcome: 'invalid', error: 'bad-subtype' };
  }
  return tx(db, () => {
    const row = db
      .prepare(
        `SELECT f.*, v.value AS cur_value FROM fact f
           JOIN fact_version v ON v.fact_id=f.fact_id AND v.version=f.current_version
          WHERE f.fact_id=?`,
      )
      .get(factId);
    if (!row) return { outcome: 'not-found' };
    if (row.status !== 'active') return { outcome: 'not-active', status: row.status };
    const nextSubtype = subtype !== undefined ? String(subtype) : row.subtype;
    if (appliesTo !== undefined && nextSubtype !== 'rule') return { outcome: 'invalid', error: 'not-a-rule' };
    if (subtype !== undefined && nextSubtype !== row.subtype) {
      const dup = db
        .prepare(
          `SELECT 1 FROM fact
            WHERE user_id = ? AND entity_id = ? AND canonical_key = ? AND subtype = ?
              AND status = 'active' AND fact_id <> ?
            LIMIT 1`,
        )
        .get(row.user_id, row.entity_id, row.canonical_key, nextSubtype, factId);
      if (dup) return { outcome: 'invalid', error: 'duplicate-key' };
    }
    const t0 = now();
    const changed = [];
    let version = row.current_version;
    if (wantValue !== undefined && wantValue !== row.cur_value) {
      version = row.current_version + 1;
      db.prepare(`UPDATE fact_version SET status='superseded', valid_to=? WHERE fact_id=? AND version=?`).run(
        t0,
        factId,
        row.current_version,
      );
      pruneVectorForVersion(db, factId, row.current_version);
      insertVersion(db, factId, version, wantValue, 'active', {}, t0);
      if (nextSubtype !== 'rule') {
        db.prepare('UPDATE fact_version SET embedding_pending = 1 WHERE fact_id=? AND version=?').run(factId, version);
      }
      db.prepare('UPDATE fact SET current_version=?, updated_at=? WHERE fact_id=?').run(version, t0, factId);
      indexFact(db, factId, wantValue);
      changed.push('value');
    }
    if (subtype !== undefined && nextSubtype !== row.subtype) {
      db.prepare('UPDATE fact SET subtype=?, updated_at=? WHERE fact_id=?').run(nextSubtype, t0, factId);
      if (nextSubtype === 'rule') {
        pruneVectorsForFact(db, factId);
        db.prepare('UPDATE fact_version SET embedding_pending = 0 WHERE fact_id=?').run(factId);
      } else if (row.subtype === 'rule') {
        db.prepare('UPDATE fact_version SET embedding_pending = 1 WHERE fact_id=? AND version=?').run(factId, version);
      }
      changed.push('subtype');
    }
    if (appliesTo !== undefined && appliesTo !== row.applies_to) {
      db.prepare('UPDATE fact SET applies_to=?, updated_at=? WHERE fact_id=?').run(appliesTo, t0, factId);
      changed.push('appliesTo');
    }
    if (changed.length) {
      // 同一事实可能在同一毫秒内多次编辑，审计记录仍各有一个 ID
      db.prepare('INSERT INTO tombstone(target_type, target_id, created_at, reason) VALUES (?,?,?,?)').run(
        'fact_edit',
        `${factId}#${t0}#${Math.random().toString(36).slice(2, 10)}`,
        t0,
        `${reason}:${changed.join('+')}`,
      );
    }
    return { outcome: changed.length ? 'updated' : 'unchanged', factId, version, changed };
  });
}

export function deleteFact(db, factId, { reason = 'manual' } = {}) {
  return tx(db, () => {
    const row = db.prepare('SELECT status, provenance_tier AS tier FROM fact WHERE fact_id=?').get(factId);
    if (!row) return { outcome: 'not-found' };
    if (row.status === 'deleted') return { outcome: 'already-deleted', reason };
    db.prepare(`UPDATE fact SET status='deleted', updated_at=? WHERE fact_id=?`).run(now(), factId);
    db.prepare(`UPDATE fact_version SET status='deleted' WHERE fact_id=?`).run(factId);
    unindexFact(db, factId);
    pruneVectorsForFact(db, factId);
    // 删除审计：为什么删、什么时候删
    db.prepare('INSERT INTO tombstone(target_type, target_id, created_at, reason) VALUES (?,?,?,?)').run('fact', factId, now(), reason);
    return { outcome: 'deleted', reason };
  });
}

/** 读当前有效值（固定一次 join，禁止 N+1）。 */
export function getCurrentFact(db, factId) {
  return db
    .prepare(
      `SELECT f.fact_id AS factId, f.user_id AS userId, f.entity_id AS entityId, f.canonical_key AS canonicalKey,
              f.subtype, f.status, f.current_version AS version, f.provenance_tier AS tier,
              f.valid_from AS validFrom, f.valid_to AS validTo, f.occurred_at AS occurredAt,
              f.conflicts_with AS conflictsWith, v.value
         FROM fact f
         JOIN fact_version v ON v.fact_id = f.fact_id AND v.version = f.current_version
        WHERE f.fact_id = ?`,
    )
    .get(factId);
}

/** 按键取候选（含历史版本），供 fact_get / fact_exists / memory_resolve 返回候选集。 */
export function getCandidates(db, { userId, entityId, canonicalKey, subtype }) {
  const query = db.prepare(
    `SELECT f.fact_id AS factId, f.status, f.current_version AS version, f.provenance_tier AS tier,
            f.valid_from AS validFrom, f.valid_to AS validTo, f.occurred_at AS occurredAt,
            v.value, v.status AS versionStatus
       FROM fact f
       JOIN fact_version v ON v.fact_id = f.fact_id AND v.version = f.current_version
      WHERE f.user_id = ? AND f.entity_id = ? AND f.canonical_key = ? AND (? IS NULL OR f.subtype = ?)
      ORDER BY f.updated_at DESC`,
  );
  const normEntity = normalizeEntityId({ userId, entityId, subtype });
  const rows = query.all(userId, normEntity, canonicalKey, subtype ?? null, subtype ?? null);
  // 兼容未迁移的旧库：若归一查询为空且调用方显式传了不同 entityId，再按原值回退一次
  if (!rows.length && entityId && entityId !== normEntity) {
    return query.all(userId, entityId, canonicalKey, subtype ?? null, subtype ?? null);
  }
  return rows;
}
