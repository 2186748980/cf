// POST /api/backfill-covers { limit?, afterId?, concurrency? } — re-run
// fetch-metadata for links with no cover.
// Returns { attempted, filled, failed: [{id, url, reason}], skipped,
//   totalMissing, nextCursor, hasMore, remainingMissing }.
//
// Batch 3 (P2-03): batched + resumable. Each run processes at most
// `limit` still-coverless links (default 10, clamped to 1–50) with a
// worker pool of at most `concurrency` fetches in flight (default 3,
// clamped to 1–5) — never Promise.all over the whole set, so a large
// library cannot blow the request time limit or hammer upstream.
// Resume: pass nextCursor back as afterId; the next run continues
// after the last id this run attempted. `hasMore` tells the caller
// whether coverless links remain beyond the cursor. A single link's
// failure is recorded in `failed` and never aborts the run; failed
// links stay coverless, so a fresh run without afterId retries them.
// `skipped` counts links whose metadata fetch succeeded but found no
// cover (title only) — those are not failures.
import { ok, readJsonBody, fetchMetadataForUrl } from "./_lib.js";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DEFAULT_CONCURRENCY = 3;
const MAX_CONCURRENCY = 5;

function clampInt(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export async function onRequestPost(context) {
  const { env } = context;
  const body = await readJsonBody(context.request, 256 * 1024);
  if (body && body.__error) return body.__error;
  const limit = clampInt(body?.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
  const concurrency = clampInt(body?.concurrency, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY);
  const afterId = clampInt(body?.afterId, 0, 0, Number.MAX_SAFE_INTEGER);

  const totalRow = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM links WHERE cover_key IS NULL OR cover_key = ''"
  ).first();
  const totalMissing = Number(totalRow?.n || 0);

  const { results } = await env.DB.prepare(
    "SELECT id, url FROM links WHERE (cover_key IS NULL OR cover_key = '') AND id > ? ORDER BY id LIMIT ?"
  ).bind(afterId, limit).all();
  const rows = results || [];
  const failed = [];
  let filled = 0;
  let skipped = 0;

  // Bounded worker pool: at most `concurrency` fetchMetadataForUrl
  // calls in flight. Each worker pulls the next row until none remain;
  // a throw inside one row is caught per-row and never kills the pool.
  let next = 0;
  async function worker() {
    while (next < rows.length) {
      const row = rows[next++];
      try {
        const r = await fetchMetadataForUrl(env, row.url);
        if (r.ok && r.coverKey) {
          await env.DB.prepare("UPDATE links SET cover_key = ?, cover_url = ? WHERE id = ?")
            .bind(r.coverKey, r.coverUrl, row.id).run();
          filled++;
        } else if (r.ok) {
          skipped++;
        } else {
          failed.push({ id: row.id, url: row.url, reason: r.reason || "没有抓到封面" });
        }
      } catch (e) {
        failed.push({ id: row.id, url: row.url, reason: String((e && e.message) || e) });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, () => worker()));

  const nextCursor = rows.length ? rows[rows.length - 1].id : afterId;
  const remainingRow = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM links WHERE (cover_key IS NULL OR cover_key = '') AND id > ?"
  ).bind(nextCursor).first();
  const remainingMissing = Number(remainingRow?.n || 0);
  return ok({
    attempted: rows.length,
    filled,
    failed,
    skipped,
    totalMissing,
    nextCursor,
    hasMore: remainingMissing > 0,
    remainingMissing,
  });
}
