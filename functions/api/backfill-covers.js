// POST /api/backfill-covers — re-run fetch-metadata for links with no cover.
// Returns { attempted, filled, failed: [{id, url, reason}] }.
import { ok, fetchMetadataForUrl } from "./_lib.js";

export async function onRequestPost(context) {
  const { results } = await context.env.DB.prepare(
    "SELECT id, url FROM links WHERE cover_key IS NULL OR cover_key = '' ORDER BY id"
  ).all();
  const rows = results || [];
  const failed = [];
  let filled = 0;
  for (const row of rows) {
    const r = await fetchMetadataForUrl(context.env, row.url);
    if (r.ok && r.coverKey) {
      await context.env.DB.prepare("UPDATE links SET cover_key = ?, cover_url = ? WHERE id = ?")
        .bind(r.coverKey, r.coverUrl, row.id).run();
      filled++;
    } else {
      failed.push({ id: row.id, url: row.url, reason: (r && r.reason) || "没有抓到封面" });
    }
  }
  return ok({ attempted: rows.length, filled, failed });
}
