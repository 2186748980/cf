// GET /api/export — backup in the Space export format:
//   { exportedAt, links: [{ url, title, tags: [names], rating, note,
//     favorite, watchLater, seen, seenAt, createdAt, coverBlobKey, coverUrl,
//     coverFetchUrl, coverData? }] }
// ?covers=1 adds coverData (base64 data URL) for links that have a cover.
import { ok, fail, getTagsForLinks, rowToLink } from "./_lib.js";

export async function onRequestGet(context) {
  const { env } = context;
  const withCovers = new URL(context.request.url).searchParams.get("covers") === "1";
  // Batch 1 (SEC-07): cover packing is capped — exporting covers for more
  // than 200 links would buffer the whole set in memory. Split the export.
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM links").first();
  if (withCovers && Number(countRow?.n || 0) > 200) {
    return fail("封面打包上限 200 条，请分批导出", 400);
  }
  const { results } = await env.DB.prepare("SELECT * FROM links ORDER BY created_at ASC, id ASC").all();
  // Batch 2 (DB-01): tags in ONE batched query, not one per row.
  // Export is 3 D1 reads (count + links + tags) however many links
  // there are — was 2 + N before.
  const tagsByLink = await getTagsForLinks(env, (results || []).map((r) => r.id));
  const links = [];
  for (const row of results || []) {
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
  return ok({ exportedAt: new Date().toISOString(), links });
}
