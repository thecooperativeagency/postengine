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
  }
  return added;
}
