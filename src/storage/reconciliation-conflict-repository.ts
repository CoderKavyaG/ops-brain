import type { StorageEngine } from "./database.js";

export interface ReconciliationConflict {
  id: string;
  pageId: string;
  canonicalTaskId: string;
  conflictType: string;
  sourceTimestamp: string;
  baselineHash: string;
  incomingHash: string;
  baselinePayload: Record<string, unknown>;
  incomingPayload: Record<string, unknown>;
  status: "PENDING_REVIEW" | "RESOLVED" | "IGNORED";
  resolutionNotes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecordConflictParams {
  id?: string;
  pageId: string;
  canonicalTaskId: string;
  conflictType?: string;
  sourceTimestamp: string;
  baselineHash: string;
  incomingHash: string;
  baselinePayload: Record<string, unknown>;
  incomingPayload: Record<string, unknown>;
  status?: "PENDING_REVIEW" | "RESOLVED" | "IGNORED";
  resolutionNotes?: string | null;
  nowIso?: string;
}

export class ReconciliationConflictRepository {
  constructor(private readonly storage: StorageEngine) {}

  /**
   * Persists an equal-source-timestamp conflict record idempotently.
   * If an identical conflict record (pageId + sourceTimestamp + incomingHash) already exists,
   * updates the record's updatedAt timestamp without duplicating.
   */
  recordConflict(params: RecordConflictParams): ReconciliationConflict {
    const now = params.nowIso ?? new Date().toISOString();
    const id = params.id ?? `conflict-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const conflictType = params.conflictType ?? "EQUAL_TIMESTAMP_PAYLOAD_MISMATCH";
    const status = params.status ?? "PENDING_REVIEW";

    const stmt = this.storage.db.prepare(`
      INSERT INTO reconciliation_conflicts (
        id, page_id, canonical_task_id, conflict_type, source_timestamp,
        baseline_hash, incoming_hash, baseline_payload_json, incoming_payload_json,
        status, resolution_notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(page_id, source_timestamp, incoming_hash) DO UPDATE SET
        updated_at = excluded.updated_at,
        resolution_notes = COALESCE(excluded.resolution_notes, reconciliation_conflicts.resolution_notes);
    `);

    stmt.run(
      id,
      params.pageId,
      params.canonicalTaskId,
      conflictType,
      params.sourceTimestamp,
      params.baselineHash,
      params.incomingHash,
      JSON.stringify(params.baselinePayload),
      JSON.stringify(params.incomingPayload),
      status,
      params.resolutionNotes ?? null,
      now,
      now
    );

    const row = this.storage.db.prepare(`
      SELECT * FROM reconciliation_conflicts
      WHERE page_id = ? AND source_timestamp = ? AND incoming_hash = ?;
    `).get(params.pageId, params.sourceTimestamp, params.incomingHash) as any;

    return this.mapRowToConflict(row);
  }

  getConflictById(id: string): ReconciliationConflict | null {
    const stmt = this.storage.db.prepare(`SELECT * FROM reconciliation_conflicts WHERE id = ?;`);
    const row = stmt.get(id) as any;
    return row ? this.mapRowToConflict(row) : null;
  }

  getConflictsForTask(canonicalTaskId: string): ReconciliationConflict[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM reconciliation_conflicts
      WHERE canonical_task_id = ?
      ORDER BY source_timestamp DESC, created_at DESC;
    `);
    const rows = stmt.all(canonicalTaskId) as any[];
    return rows.map((r) => this.mapRowToConflict(r));
  }

  getConflictsForPage(pageId: string): ReconciliationConflict[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM reconciliation_conflicts
      WHERE page_id = ?
      ORDER BY source_timestamp DESC, created_at DESC;
    `);
    const rows = stmt.all(pageId) as any[];
    return rows.map((r) => this.mapRowToConflict(r));
  }

  getPendingConflicts(limit = 100): ReconciliationConflict[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM reconciliation_conflicts
      WHERE status = 'PENDING_REVIEW'
      ORDER BY created_at ASC
      LIMIT ?;
    `);
    const rows = stmt.all(limit) as any[];
    return rows.map((r) => this.mapRowToConflict(r));
  }

  resolveConflict(id: string, resolutionNotes: string, nowIso?: string): boolean {
    const now = nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE reconciliation_conflicts
      SET status = 'RESOLVED',
          resolution_notes = ?,
          updated_at = ?
      WHERE id = ?;
    `);
    const res = stmt.run(resolutionNotes, now, id);
    return Number(res.changes) > 0;
  }

  private mapRowToConflict(row: any): ReconciliationConflict {
    return {
      id: row.id,
      pageId: row.page_id,
      canonicalTaskId: row.canonical_task_id,
      conflictType: row.conflict_type,
      sourceTimestamp: row.source_timestamp,
      baselineHash: row.baseline_hash,
      incomingHash: row.incoming_hash,
      baselinePayload: JSON.parse(row.baseline_payload_json || "{}"),
      incomingPayload: JSON.parse(row.incoming_payload_json || "{}"),
      status: row.status,
      resolutionNotes: row.resolution_notes ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
