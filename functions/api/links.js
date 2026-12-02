// GET /api/links — list with filters
//   ?search=  ?tags=1,2 (tag ids, ALL must match)  ?chinese=1
//   ?favorite=1  ?watchLater=1  ?unseen=1  ?minRating=4
//   ?sort=recent|rating|random  (default recent)
// POST /api/links — create { url, title, tags: [names], coverKey?, coverUrl?, note?, rating? }
// Tag is required before saving (enforced here and in the frontend).
import { ok, fail, validatePublicUrl, setLinkTags, getLinkTags, rowToLink, CHINESE_TITLE_RE } from "./_lib.js";

export async function onRequestGet(context) {
  const { env } = context;
  const u = new URL(context.request.url);
  const search = (u.searchParams.get("search") || "").trim();
  const tagIds = (u.searchParams.get("tags") || "").split(",").map((s) => Number(s)).filter(Boolean);
  const chinese = u.searchParams.get("chinese") === "1";
  const favorite = u.searchParams.get("favorite") === "1";
  const watchLater = u.searchParams.get("watchLater") === "1";
  const unseen = u.searchParams.get("unseen") === "1";
  const minRating = Number(u.searchParams.get("minRating") || 0) || 0;
  const sort = u.searchParams.get("sort") || "recent";

  const where = [];
  const binds = [];
  if (search) { where.push("(l.title LIKE ? OR l.url LIKE ?)"); binds.push(`%${search}%`, `%${search}%`); }
  if (favorite) where.push("l.favorite = 1");
  if (watchLater) where.push("l.watch_later = 1");
  if (unseen) where.push("l.seen = 0");
  if (minRating > 0) { where.push("l.rating >= ?"); binds.push(minRating); }
  if (tagIds.length) {
    where.push(`l.id IN (SELECT link_id FROM link_tags WHERE tag_id IN (${tagIds.map(() => "?").join(",")}) GROUP BY link_id HAVING COUNT(DISTINCT tag_id) = ?)`);
    binds.push(...tagIds, tagIds.length);
  }
  let order = "l.created_at DESC, l.id DESC";
  if (sort === "rating") order = "l.rating IS NULL, l.rating DESC, l.created_at DESC";
  if (sort === "random") order = "RANDOM()";

  const sql = `SELECT l.* FROM links l ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT 500`;
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  let links = [];
  for (const row of results || []) {
    links.push(rowToLink(row, await getLinkTags(env, row.id)));
  }
  if (chinese) {
    // "中文" filter: tag name 中文对白 OR title contains 中文/国语/国产
    links = links.filter((l) => l.tags.some((t) => t.name === "中文对白") || CHINESE_TITLE_RE.test(l.title || ""));
  }
  return ok({ links, count: links.length });
}

export async function onRequestPost(context) {
  const { env } = context;
  const body = await context.request.json().catch(() => null);
  if (!body || !body.url) return fail("请粘贴链接");
  const v = validatePublicUrl(body.url);
  if (!v.ok) return fail(v.reason);
  const tags = [...new Set((body.tags || []).map((t) => String(t).trim()).filter(Boolean))];
  if (!tags.length) return fail("保存前必须先选至少一个标签");
  const existing = await env.DB.prepare("SELECT id FROM links WHERE url = ?").bind(v.url).first();
  if (existing) return fail("这个链接已经在收藏里了", 409);
  const rating = body.rating == null ? null : Number(body.rating);
  if (rating != null && (rating < 1 || rating > 5)) return fail("评分只能是 1 到 5 星");
  const r = await env.DB.prepare(
    "INSERT INTO links (url, title, cover_key, cover_url, note, rating) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(v.url, String(body.title || v.url).trim(), body.coverKey || null, body.coverUrl || null, String(body.note || ""), rating).run();
  const id = r.meta.last_row_id;
  await setLinkTags(env, id, tags);
  const row = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
  return ok({ link: rowToLink(row, await getLinkTags(env, id)) }, 201);
}
