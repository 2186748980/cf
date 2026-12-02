// /api/links/:id
// GET    — one link + related entries sharing a tag (max 8)
// PATCH  — { title, note, rating (null clears), favorite, watchLater, seen, tags: [names],
//            coverKey (R2 key from /api/upload-cover; null clears the cover),
//            coverImageUrl (remote image URL, downloaded server-side to R2) }
// DELETE — remove the link (its link_tags rows cascade)
// Batch 1: covers returned as signed URLs; PATCH validates title/note
// lengths, integer ratings and tag limits; coverKey validated via
// validateCoverKey (decode + normalise) with R2 existence check.
import {
  ok, fail, getLinkTags, setLinkTags, rowToLinkSigned, downloadCoverToR2,
  readJsonBody, validateCoverKey,
} from "../_lib.js";

async function load(env, id) {
  const row = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
  if (!row) return null;
  return rowToLinkSigned(env, row, await getLinkTags(env, id));
}

export async function onRequestGet(context) {
  const id = Number(context.params.id);
  const link = await load(context.env, id);
  if (!link) return fail("找不到这条链接", 404);
  const { results } = await context.env.DB.prepare(
    `SELECT DISTINCT l.* FROM links l JOIN link_tags lt ON lt.link_id = l.id
     WHERE lt.tag_id IN (SELECT tag_id FROM link_tags WHERE link_id = ?) AND l.id != ?
     ORDER BY l.created_at DESC LIMIT 8`
  ).bind(id, id).all();
  const related = [];
  for (const row of results || []) related.push(await rowToLinkSigned(context.env, row, await getLinkTags(context.env, row.id)));
  return ok({ link, related });
}

export async function onRequestPatch(context) {
  const { env } = context;
  const id = Number(context.params.id);
  const body = await readJsonBody(context.request, 256 * 1024);
  if (body && body.__error) return body.__error;
  if (!body) return fail("没有要修改的内容");
  const row = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
  if (!row) return fail("找不到这条链接", 404);
  if (body.title !== undefined) {
    const title = String(body.title).trim() || row.title;
    if (title.length > 200) return fail("标题最长 200 个字符");
    await env.DB.prepare("UPDATE links SET title = ? WHERE id = ?").bind(title, id).run();
  }
  if (body.note !== undefined) {
    const note = String(body.note || "");
    if (note.length > 2000) return fail("备注最长 2000 个字符");
    await env.DB.prepare("UPDATE links SET note = ? WHERE id = ?").bind(note, id).run();
  }
  if (body.rating !== undefined) {
    const r = body.rating == null ? null : body.rating;
    if (r != null && (!Number.isInteger(r) || r < 1 || r > 5)) return fail("评分只能是 1 到 5 的整数");
    await env.DB.prepare("UPDATE links SET rating = ? WHERE id = ?").bind(r, id).run();
  }
  if (body.favorite !== undefined) await env.DB.prepare("UPDATE links SET favorite = ? WHERE id = ?").bind(body.favorite ? 1 : 0, id).run();
  if (body.watchLater !== undefined) await env.DB.prepare("UPDATE links SET watch_later = ? WHERE id = ?").bind(body.watchLater ? 1 : 0, id).run();
  if (body.seen !== undefined) {
    await env.DB.prepare("UPDATE links SET seen = ?, seen_at = ? WHERE id = ?").bind(body.seen ? 1 : 0, body.seen ? new Date().toISOString() : null, id).run();
  }
  if (Array.isArray(body.tags)) {
    const names = [...new Set(body.tags.map((t) => String(t).trim()).filter(Boolean))];
    if (names.length > 20) return fail("一次最多 20 个标签");
    if (names.some((t) => t.length > 30)) return fail("标签名最长 30 个字符");
    await setLinkTags(env, id, names);
  }
  // Set / replace / clear the cover. coverKey must be an R2 key already
  // uploaded via /api/upload-cover; its existence is checked so a link
  // never points at a cover that isn't there. coverImageUrl is a remote
  // image URL, downloaded server-side to R2 like upload-cover's imageUrl.
  if (body.coverKey !== undefined || body.coverImageUrl !== undefined) {
    if (body.coverKey === null && body.coverImageUrl === undefined) {
      await env.DB.prepare("UPDATE links SET cover_key = NULL, cover_url = NULL WHERE id = ?").bind(id).run();
    } else if (typeof body.coverKey === "string" && body.coverKey.trim()) {
      const k = validateCoverKey(body.coverKey.trim());
      if (!k.ok) return fail("封面地址不正确");
      const obj = await env.COVERS.head(k.key);
      if (!obj) return fail("封面文件不存在，请先上传");
      await env.DB.prepare("UPDATE links SET cover_key = ?, cover_url = ? WHERE id = ?")
        .bind(k.key, `/api/covers/${encodeURIComponent(k.key)}`, id).run();
    } else if (typeof body.coverImageUrl === "string" && body.coverImageUrl.trim()) {
      const d = await downloadCoverToR2(env, body.coverImageUrl.trim(), row.url);
      if (!d.ok) return fail("封面下载失败：" + d.reason);
      await env.DB.prepare("UPDATE links SET cover_key = ?, cover_url = ? WHERE id = ?")
        .bind(d.coverKey, d.coverUrl, id).run();
    }
  }
  return ok({ link: await load(env, id) });
}

export async function onRequestDelete(context) {
  const id = Number(context.params.id);
  const row = await context.env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
  if (!row) return fail("找不到这条链接", 404);
  await context.env.DB.prepare("DELETE FROM links WHERE id = ?").bind(id).run();
  // Cover blobs in R2 are intentionally left in place (no delete API call
  // here) so a mistaken delete does not destroy stored covers.
  return ok({ deleted: id });
}
