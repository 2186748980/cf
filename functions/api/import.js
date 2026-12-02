// POST /api/import { mode: "merge" | "replace", links: [...] }
// Accepts exactly the Space export format:
//   { url, title, tags: [names], rating, note, favorite, watchLater,
//     seen, seenAt, createdAt, coverBlobKey, coverUrl, coverFetchUrl, coverData? }
// - merge:   skip URLs already in the DB (counted as skipped)
// - replace: wipe links + link_tags first (tags table is kept; needed tags
//            are recreated). Use with care — there is no undo.
// - coverData (base64 data URL) is uploaded to R2 and stored.
// - coverBlobKey / coverFetchUrl from the old Space are "./blobs/..." paths
//   that do NOT exist on this host, so they are NOT fetched and NOT stored;
//   those links get no cover here — run 补抓封面 afterwards.
// Returns { imported, skipped, errors: [...] }.
import { ok, fail, validatePublicUrl, getOrCreateTag } from "./_lib.js";

export async function onRequestPost(context) {
  const { env } = context;
  const body = await context.request.json().catch(() => null);
  if (!body || !Array.isArray(body.links)) return fail("备份文件里没有 links 数组");
  const mode = body.mode === "replace" ? "replace" : "merge";
  if (mode === "replace") {
    await env.DB.prepare("DELETE FROM link_tags").run();
    await env.DB.prepare("DELETE FROM links").run();
  }
  let imported = 0, skipped = 0;
  const errors = [];
  for (const item of body.links) {
    try {
      if (!item || !item.url) { skipped++; continue; }
      const v = validatePublicUrl(item.url);
      if (!v.ok) { errors.push({ url: item.url, reason: v.reason }); skipped++; continue; }
      const existing = await env.DB.prepare("SELECT id FROM links WHERE url = ?").bind(v.url).first();
      if (existing) { skipped++; continue; }
      // Cover: only coverData (inline base64) is usable. Old Space
      // coverBlobKey/coverFetchUrl are relative ./blobs/ paths — ignore them.
      let coverKey = null, coverUrl = null;
      if (item.coverData && typeof item.coverData === "string") {
        const m = item.coverData.match(/^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/);
        if (m) {
          const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
          if (bytes.byteLength > 0 && bytes.byteLength <= 5 * 1024 * 1024) {
            const ext = m[1].split("/")[1].replace("jpeg", "jpg");
            coverKey = `covers/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
            await env.COVERS.put(coverKey, bytes, { httpMetadata: { contentType: m[1] } });
            coverUrl = `/api/covers/${encodeURIComponent(coverKey)}`;
          }
        }
      }
      const rating = item.rating == null ? null : Number(item.rating);
      const r = await env.DB.prepare(
        `INSERT INTO links (url, title, note, rating, favorite, watch_later, seen, seen_at, created_at, cover_key, cover_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        v.url, String(item.title || v.url), String(item.note || ""),
        rating != null && rating >= 1 && rating <= 5 ? rating : null,
        item.favorite ? 1 : 0, item.watchLater ? 1 : 0,
        item.seen ? 1 : 0, item.seenAt || null,
        item.createdAt || new Date().toISOString(), coverKey, coverUrl
      ).run();
      const linkId = r.meta.last_row_id;
      const names = [...new Set((item.tags || []).map((t) => String(t).trim()).filter(Boolean))];
      for (const name of names) {
        const tag = await getOrCreateTag(env, name);
        if (tag) await env.DB.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, ?)").bind(linkId, tag.id).run();
      }
      imported++;
    } catch (e) {
      errors.push({ url: item && item.url, reason: String(e && e.message || e) });
      skipped++;
    }
  }
  return ok({ imported, skipped, errors });
}
