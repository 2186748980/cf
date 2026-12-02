// /api/links/:id
// GET    — one link + related entries sharing a tag (max 8)
// PATCH  — { title, note, rating (null clears), favorite, watchLater, seen, tags: [names] }
// DELETE — remove the link (its link_tags rows cascade)
import { ok, fail, getLinkTags, setLinkTags, rowToLink } from "../_lib.js";

async function load(env, id) {
  const row = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
  if (!row) return null;
  return rowToLink(row, await getLinkTags(env, id));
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
  for (const row of results || []) related.push(rowToLink(row, await getLinkTags(context.env, row.id)));
  return ok({ link, related });
}

export async function onRequestPatch(context) {
  const { env } = context;
  const id = Number(context.params.id);
  const body = await context.request.json().catch(() => null);
  if (!body) return fail("没有要修改的内容");
  const row = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
  if (!row) return fail("找不到这条链接", 404);
  if (body.title !== undefined) await env.DB.prepare("UPDATE links SET title = ? WHERE id = ?").bind(String(body.title).trim() || row.title, id).run();
  if (body.note !== undefined) await env.DB.prepare("UPDATE links SET note = ? WHERE id = ?").bind(String(body.note || ""), id).run();
  if (body.rating !== undefined) {
    const r = body.rating == null ? null : Number(body.rating);
    if (r != null && (r < 1 || r > 5)) return fail("评分只能是 1 到 5 星");
    await env.DB.prepare("UPDATE links SET rating = ? WHERE id = ?").bind(r, id).run();
  }
  if (body.favorite !== undefined) await env.DB.prepare("UPDATE links SET favorite = ? WHERE id = ?").bind(body.favorite ? 1 : 0, id).run();
  if (body.watchLater !== undefined) await env.DB.prepare("UPDATE links SET watch_later = ? WHERE id = ?").bind(body.watchLater ? 1 : 0, id).run();
  if (body.seen !== undefined) {
    await env.DB.prepare("UPDATE links SET seen = ?, seen_at = ? WHERE id = ?").bind(body.seen ? 1 : 0, body.seen ? new Date().toISOString() : null, id).run();
  }
  if (Array.isArray(body.tags)) await setLinkTags(env, id, body.tags);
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
