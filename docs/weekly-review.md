# Weekly review links

A signed link lets the owner approve one week of dealer posts without the dashboard PIN. Approval marks posts `approved` and clears a hold in the same database transaction. It does not publish. The existing Zernio poller publishes rows that are already `approved` with `approved_at` and `approved_by`, and only when `PUBLISH_ENABLED` is exactly `true`. TikTok is still sent only when `TIKTOK_PUBLISH_ENABLED` is exactly `true`.

Do not merge this into `cursor/railway-postengine-6876` until the owner says so. That branch auto-deploys to production.

## Env var

`REVIEW_LINK_SECRET` — HMAC-SHA256 key for review links. If it is unset, `POST /api/review-links` and `/review/<token>` return a clear disabled error. The batch-approve and coverage routes do not use this secret.

Set it on the Railway web service before minting a link. Unset it to turn the public page off. No schema change is involved.

## Mint a link

Admin dashboard PIN, `X-Cron-Secret`, or `Authorization: Bearer $IMPORT_TOKEN`. A store-scoped PIN is refused.

```bash
curl -s -X POST https://postengine.thecoopbrla.com/api/review-links \
  -H "Content-Type: application/json" \
  -H "X-Dashboard-Password: $PIN" \
  -d '{"from":"2026-12-01","to":"2026-12-07","store":3,"expiresInDays":7}'
```

`from` and `to` are calendar dates in America/Chicago, inclusive. `store` is optional and is the PostEngine dealership id. `expiresInDays` defaults to 7 and cannot be more than 14. The date window itself cannot be more than 31 days.

```json
{
  "url": "https://postengine.thecoopbrla.com/review/<payload>.<signature>",
  "token": "<payload>.<signature>",
  "from": "2026-12-01",
  "to": "2026-12-07",
  "store": 3,
  "exp": 1735689600,
  "expiresAt": "2026-12-08T00:00:00.000Z"
}
```

The payload is base64url JSON `{ "from", "to", "store"?, "exp" }`. `exp` is a unix second timestamp. The signature is HMAC-SHA256 of that payload segment, compared with a timing-safe check. An expired token is rejected even when the signature is valid. Responses send `X-Robots-Tag: noindex, nofollow`.

The page is `https://postengine.thecoopbrla.com/review/<token>` (the host comes from `PUBLIC_APP_URL` when that is set). It lists every post in the window, grouped by Chicago day, with media, the full caption, platforms, Instagram collaborators and user tags when present, the store, the scheduled time in Central Time, and the status. **Approve all** posts to `POST /api/review/<token>/approve`, which uses only that token. The page then shows approved N and skipped M with reasons.

## Batch approve

Same auth as the mint route (admin PIN, cron secret, or import bearer). One SQLite transaction applies every approval.

```bash
curl -s -X POST https://postengine.thecoopbrla.com/api/posts/batch-approve \
  -H "Content-Type: application/json" \
  -H "X-Cron-Secret: $CRON_SECRET" \
  -d '{"ids":[101,102,103]}'
```

A date window can be used instead of, or together with, `ids`:

```bash
curl -s -X POST https://postengine.thecoopbrla.com/api/posts/batch-approve \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $IMPORT_TOKEN" \
  -d '{"from":"2026-12-01","to":"2026-12-07","store":3}'
```

```json
{
  "approved": 1,
  "skipped": 2,
  "results": [
    { "id": 101, "result": "approved" },
    { "id": 102, "result": "already_approved" },
    { "id": 103, "result": "past_due" },
    { "id": 104, "result": "not_found" },
    { "id": 105, "result": "error", "reason": "TikTok caption is required" }
  ]
}
```

`approved` means the row is now `status=approved` with `approved_at`, `approved_by`, and hold columns cleared (`held_at`, `held_reason`, `status_before_hold`). Doing it again is `already_approved` and does not write. A post scheduled at or before the current time is `past_due`: it is not approved, not expired, and not deleted. The missed-slot rescheduler can move `scheduled` and `approved` rows that are past the approval window. It does not move `held` rows, so a held post that is already past due stays held.

A TikTok post still has to pass the existing TikTok checks (one video, own caption, mapped account). Approval does not call Zernio and does not turn on `TIKTOK_PUBLISH_ENABLED`.

## Coverage

```bash
curl -s https://postengine.thecoopbrla.com/api/queue/coverage \
  -H "X-Cron-Secret: $CRON_SECRET"
```

Per store: `approvedFutureCount` (approved posts still in the future), `daysCovered` (distinct Chicago days in the next 14 days, starting today, that have a future approved post), `firstUncoveredDate`, and `nextApprovedAt`.

## What "held" means

A held post has `posts.status = 'held'`, plus `held_at`, `held_reason`, and `status_before_hold` (the status to restore if the hold is released without approving). TikTok posts created from the form use the reason `TikTok post held until approved`. Weekly approve clears those three columns and sets `approved` in one step, instead of restoring the previous status first.

## Rollback

1. Unset `REVIEW_LINK_SECRET`. Minting and the public review page stop. Existing links stop verifying.
2. `POST /api/posts/batch-approve` and `GET /api/queue/coverage` stay available to an admin PIN or the bot secret. Stop calling them.
3. Revert this commit if the routes should disappear. There is no migration to undo.
4. Rows already marked `approved` stay approved. Turn `PUBLISH_ENABLED` off if they must not go out. A mistaken approval can be held again from the dashboard (`POST /api/posts/:id/hold`); the poller does not publish held posts.
