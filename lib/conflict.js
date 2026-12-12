// 冲突整理：把未解决冲突按人工/整理策略落定，全部写审计。
import { indexFact, unindexFact } from './fts.js';
import { pruneVectorsForFact } from './facts.js';

export function resolveConflict(db, conflictId, { keep, by = 'janitor', now = Date.now() } = {}) {
  const conf = db.prepare('SELECT * FROM fact_conflict WHERE conflict_id = ?').get(conflictId);
  if (!conf) return { ok: false, reason: 'not-found' };
  if (conf.resolved) return { ok: false, reason: 'already-resolved' };

  const a = db.prepare('SELECT fact_id, status FROM fact WHERE fact_id = ?').get(conf.fact_a);
  const b = db.prepare('SELECT fact_id, status FROM fact WHERE fact_id = ?').get(conf.fact_b);
  if (!a || !b) return { ok: false, reason: 'missing-fact' };

  db.exec('BEGIN IMMEDIATE');
  try {
    const pick = keep === 'b' ? b : a;
    const drop = keep === 'b' ? a : b;
    // 先把弃用项让位（包括旧 active），再激活保留项，避免 idx_fact_active 唯一约束冲突
    if (drop.status === 'active' || drop.status === 'pending_confirmation') {
      db.prepare(`UPDATE fact SET status='superseded', updated_at=?, conflicts_with=NULL WHERE fact_id=?`).run(now, drop.fact_id);
      db.prepare(`UPDATE fact_version SET status='superseded', valid_to=COALESCE(valid_to, ?) WHERE fact_id=? AND status IN ('active','pending_confirmation')`).run(
        now,
        drop.fact_id,
      );
      unindexFact(db, drop.fact_id);
      pruneVectorsForFact(db, drop.fact_id);
    }
    if (pick.status === 'pending_confirmation') {
      db.prepare(`UPDATE fact SET status='active', updated_at=?, conflicts_with=NULL WHERE fact_id=?`).run(now, pick.fact_id);
      db.prepare(`UPDATE fact_version SET status='active' WHERE fact_id=? AND version=(SELECT current_version FROM fact WHERE fact_id=?)`).run(
        pick.fact_id,
        pick.fact_id,
      );
      const vRow = db
        .prepare(`SELECT v.value, v.surface FROM fact f JOIN fact_version v ON v.fact_id=f.fact_id AND v.version=f.current_version WHERE f.fact_id=?`)
        .get(pick.fact_id);
      if (vRow) {
        const text = vRow.surface && vRow.surface !== vRow.value ? `${vRow.value} ${vRow.surface}` : vRow.value;
        indexFact(db, pick.fact_id, text);
      }
    } else if (pick.status === 'active') {
      db.prepare(`UPDATE fact SET conflicts_with=NULL WHERE fact_id=?`).run(pick.fact_id);
    }
    db.prepare('UPDATE fact_conflict SET resolved=1, resolved_at=?, resolved_by=? WHERE conflict_id=?').run(now, by, conflictId);
    db.exec('COMMIT');
    return { ok: true, kept: pick.fact_id, dropped: drop.fact_id };
  } catch (err) {
    db.exec('ROLLBACK');
    return { ok: false, reason: 'error', error: String(err?.message ?? err) };
  }
}

/** 把某键下所有未解决冲突列出来，供整理报告。 */
export function listOpenConflicts(db, { limit = 100 } = {}) {
  return db
    .prepare(
      `SELECT c.conflict_id AS conflictId, c.fact_a AS factA, c.fact_b AS factB, c.reason,
              c.created_at AS createdAt, fa.canonical_key AS key, fa.user_id AS userId
         FROM fact_conflict c
         JOIN fact fa ON fa.fact_id = c.fact_a
        WHERE c.resolved = 0
        ORDER BY c.created_at ASC LIMIT ?`,
    )
    .all(limit);
}
