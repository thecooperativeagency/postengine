/**
 * Fill posts.media_hashes from local /media/generated files.
 *
 * Dry-run unless --apply is passed. --apply writes only media_hashes.
 * It does not change status, captions, or schedules. Remote URLs that are
 * not on this machine stay null and keep matching by normalized URL.
 *
 * A backfill is optional. Publish-time checks already hash a local file
 * when the column is empty, and they fall back to the URL when no file
 * is on disk. Run this once after deploy if you want hashes stored before
 * the next publish check.
 *
 *   npx tsx script/backfill-media-hashes.ts
 *   npx tsx script/backfill-media-hashes.ts --apply
 */
import { fillLocalMediaHashes } from "../server/media-hash";
import { storage } from "../server/storage";

const apply = process.argv.includes("--apply");
const posts = storage.getPosts();
let wouldWrite = 0;
let wrote = 0;

for (const post of posts) {
  const filled = fillLocalMediaHashes(post);
  if (!filled.changed) continue;
  wouldWrite += 1;
  const mediaHashes = JSON.stringify(filled.hashes);
  if (!apply) {
    console.log(`#${post.id} would store ${filled.hashes.filter(Boolean).length} hash(es)`);
    continue;
  }
  storage.updatePost(post.id, { mediaHashes });
  wrote += 1;
}

if (!apply) {
  console.log(`Dry run. ${wouldWrite} post(s) have a local image that can be hashed. No rows were written.`);
  console.log("Pass --apply to store those hashes. Status and captions stay as they are.");
} else {
  console.log(`Stored media hashes on ${wrote} post(s). No other columns were changed.`);
}
