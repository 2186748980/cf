// GET /api/export — backup in the Space export format:
//   { exportedAt, links: [{ url, title, tags: [names], rating, note,
//     favorite, watchLater, seen, seenAt, createdAt, coverBlobKey, coverUrl,
//     coverFetchUrl, coverData? }] }
// ?covers=1 adds coverData (base64 data URL) for links that have a cover.
import { ok, getLinkTags, rowToLink } from "./_lib.js";

export async function onRequestGet(context) {
  const { env } = context;
  const withCovers = new URL(context.request.url).searchParams.get("covers") === "1";
  const { results } = await env.DB.prepare("SELECT * FROM links ORDER BY created_at ASC, id ASC").all();
  const links = [];
  for (const row of results || []) {
    const tags = await getLinkTags(env, row.id);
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
