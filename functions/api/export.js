// GET /api/export — backup in the Space export format:
//   { format, version, exportedAt, total,
//     links: [{ url, title, tags: [names], rating, note,
//       favorite, watchLater, seen, seenAt, createdAt, coverBlobKey, coverUrl,
//       coverFetchUrl, coverData? }] }
// ?covers=1 adds coverData (base64 data URL) for links that have a cover.
//
// Batch 3 (P2-06): the export carries a format version (1) so a future
// format change can be detected on import instead of silently
// mis-importing; exports without a version field (pre-Batch 3 / Space)
// still import fine. D1 reads are paginated in chunks of 100 rows
// (LIMIT/OFFSET) instead of one unbounded SELECT, so a large library
// does not blow the response; the tag fetch stays one batched query
// (Batch 2, DB-01) and the response contract for the current library
// is unchanged apart from the three added top-level fields.
import { ok, fail, getTagsForLinks, rowToLink, EXPORT_FORMAT_VERSION } from "./_lib.js";

const EXPORT_PAGE_SIZE = 100;

export async function onRequestGet(context) {
  const { env } = context;
  const withCovers = new URL(context.request.url).searchParams.get("covers") === "1";
  // Batch 1 (SEC-07): cover packing is capped — exporting covers for more
  // than 200 links would buffer the whole set in memory. Split the export.
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM links").first();
  const total = Number(countRow?.n || 0);
  if (withCovers && total > 200) {
    return fail("封面打包上限 200 条，请分批导出", 400);
  }
  // Paginated D1 reads: 100 rows per page, in stable created_at/id order.
  // The page loop re-reads `total` rows at most; a concurrent insert
  // mid-export can shift OFFSET windows by one row, which is acceptable
  // for a backup (the count above is a snapshot, not a transaction).
  const rows = [];
  for (let offset = 0; offset < total; offset += EXPORT_PAGE_SIZE) {
    const { results } = await env.DB.prepare(
      "SELECT * FROM links ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?"
    ).bind(EXPORT_PAGE_SIZE, offset).all();
    if (!results || !results.length) break;
    rows.push(...results);
  }
  // Batch 2 (DB-01): tags in ONE batched query, not one per row.
  const tagsByLink = await getTagsForLinks(env, rows.map((r) => r.id));
  const links = [];
  for (const row of rows) {
    const tags = tagsByLink.get(row.id) || [];
    const l = rowToLink(row, tags);
    const out = {
      url: l.url, title: l.title, tags: l.tags.map((t) => t.name),
      rating: l.rating, note: l.note, favorite: l.favorite, watchLater: l.watchLater,
      seen: l.seen, seenAt: l.seenAt, createdAt: l.createdAt,
      coverBlobKey: l.coverBlobKey, coverUrl: l.coverUrl,
      coverFetchUrl: l.coverUrl || null,
    };
    if (withCovers && l.coverBlobKey) {
      const obj = await env.COVERS.get(l.coverBlobKey);
      if (obj) {
        const bytes = new Uint8Array(await obj.arrayBuffer());
        let bin = "";
        for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
        out.coverData = `data:${obj.httpMetadata?.contentType || "image/jpeg"};base64,${btoa(bin)}`;
      }
    }
    links.push(out);
  }
  return ok({
    format: "link-collection-backup",
    version: EXPORT_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    total,
    links,
  });
}
