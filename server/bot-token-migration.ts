import type { Database as SqliteDatabase } from "better-sqlite3";

/**
 * Additive bot-token schema. Safe to run on every boot; a second run is a no-op.
 * Tokens are stored as SHA-256 hashes. This migration never writes a token value.
 */
export function applyBotTokenMigration(sqlite: SqliteDatabase): string[] {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS bot_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      post_id INTEGER,
      action TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  const added: string[] = [];
  const postColumns = new Set(
    (sqlite.prepare("PRAGMA table_info(posts)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!postColumns.has("approved_via")) {
    sqlite.exec("ALTER TABLE posts ADD COLUMN approved_via TEXT;");
    added.push("posts.approved_via");
    postColumns.add("approved_via");
  }
  backfillLegacyApprovalRecords(sqlite, postColumns);
  return added;
}

/**
 * Approved rows from before this column existed often have a null approved_by
 * or approved_at. The publish gate refuses those. Fill only the missing fields
 * and mark approved_via = 'legacy' so the poller can still publish them.
 * A later run does not touch rows that already have both fields.
 */
export function backfillLegacyApprovalRecords(
  sqlite: SqliteDatabase,
  columns?: Set<string>,
  nowIso = new Date().toISOString(),
): number {
  const names = columns ?? new Set(
    (sqlite.prepare("PRAGMA table_info(posts)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!names.has("status") || !names.has("approved_at") || !names.has("approved_by") || !names.has("approved_via")) {
    return 0;
  }
  const result = sqlite.prepare(`
    UPDATE posts
    SET
      approved_by = CASE
        WHEN approved_by IS NULL OR trim(approved_by) = '' THEN 'legacy'
        ELSE approved_by
      END,
      approved_at = CASE
        WHEN approved_at IS NULL OR trim(approved_at) = '' THEN ?
        ELSE approved_at
      END,
      approved_via = 'legacy'
    WHERE status = 'approved'
      AND (
        approved_at IS NULL OR trim(approved_at) = ''
        OR approved_by IS NULL OR trim(approved_by) = ''
      )
  `).run(nowIso);
  return Number(result.changes);
}
