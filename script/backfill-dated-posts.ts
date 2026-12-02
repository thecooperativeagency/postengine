/**
 * Dry-run report of dated vs evergreen posts.
 *
 * Classifies queued, held, and approved posts and prints which dated rows
 * would expire. It does not update the database. Not invoked on deploy.
 *
 *   npx tsx script/backfill-dated-posts.ts
 */
import { applyDatedPostBackfill } from "../server/dated-post-backfill";
import { storage } from "../server/storage";

if (process.argv.includes("--apply")) {
  console.error("Refusing to write. This script is dry-run only and does not update posts.");
  process.exit(1);
}

const result = applyDatedPostBackfill(storage.getPosts(), { dryRun: true });
console.log(JSON.stringify({
  dryRun: true,
  classified: result.rows.length,
  wouldExpire: result.wouldExpire.length,
  rows: result.rows,
}, null, 2));
console.log(`Dry run only. Classified ${result.rows.length} post(s); ${result.wouldExpire.length} would expire. No rows were written.`);
