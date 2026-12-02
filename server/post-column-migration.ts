import type { Database as SqliteDatabase } from "better-sqlite3";

/** Nullable columns added for dated vs evergreen missed-slot handling. */
export const DATED_POST_COLUMN_MIGRATIONS = [
  { name: "occasion_date", ddl: "ALTER TABLE posts ADD COLUMN occasion_date TEXT;" },
  { name: "expires_at", ddl: "ALTER TABLE posts ADD COLUMN expires_at TEXT;" },
  { name: "is_evergreen", ddl: "ALTER TABLE posts ADD COLUMN is_evergreen INTEGER;" },
] as const;

/**
 * Additive only. Adds missing columns and does not update or rewrite existing rows.
 * Safe to run on every deploy; a second run is a no-op.
 */
export function applyDatedPostColumnMigration(sqlite: SqliteDatabase): string[] {
  const existing = new Set(
    (sqlite.prepare("PRAGMA table_info(posts)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  const added: string[] = [];
  for (const column of DATED_POST_COLUMN_MIGRATIONS) {
    if (existing.has(column.name)) continue;
    sqlite.exec(column.ddl);
    added.push(column.name);
  }
  return added;
}
