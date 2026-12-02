// GET /api/links — list with filters
//   ?search=  ?tags=1,2 (tag ids, ALL must match)  ?chinese=1
//   ?favorite=1  ?watchLater=1  ?unseen=1  ?minRating=4
//   ?sort=recent|rating|random  (default recent)
// POST /api/links — create { url, title, tags: [names], coverKey?, coverUrl?, note?, rating? }
// Tag is required before saving (enforced here and in the frontend).
// Batch 1: covers are returned as 12 h signed URLs; the Chinese filter
// moved into SQL (no more post-LIMIT in-memory filtering); search LIKE
// wildcards are escaped; at most 50 tag ids per request; coverUrl only
// accepts a validated site-local /api/covers/ path (or null).
import {
  ok, fail, validatePublicUrl, setLinkTags, getLinkTags, rowToLinkSigned,
  readJsonBody, escapeLikeTerm, validateCoverKey,
  validateCoverKeyPath,
} from "./_lib.js";

const CHINESE_SQL = `(EXISTS (
    SELECT 1 FROM link_tags lt JOIN tags t ON t.id = lt.tag_id
    WHERE lt.link_id = l.id AND t.name = '中文对白'
  ) OR l.title LIKE '%中文%' ESCAPE '\\' OR l.title LIKE '%国语%' ESCAPE '\\' OR l.title LIKE '%国产%' ESCAPE '\\')`;

export async function onRequestGet(context) {
  const { env } = context;
  const u = new URL(context.request.url);
  const search = (u.searchParams.get("search") || "").trim();
  const tagIds = (u.searchParams.get("tags") || "").split(",").map((s) => Number(s)).filter(Boolean);
  if (tagIds.length > 50) return fail("一次最多筛选 50 个标签");
  const chinese = u.searchParams.get("chinese") === "1";
  const favorite = u.searchParams.get("favorite") === "1";
  const watchLater = u.searchParams.get("watchLater") === "1";
  const unseen = u.searchParams.get("unseen") === "1";
  const minRating = Number(u.searchParams.get("minRating") || 0) || 0;
  const sort = u.searchParams.get("sort") || "recent";

  const where = [];
  const binds = [];
  if (search) {
    const term = `%${escapeLikeTerm(search)}%`;
    where.push("(l.title LIKE ? ESCAPE '\\' OR l.url LIKE ? ESCAPE '\\')");
    binds.push(term, term);
  }
  if (favorite) where.push("l.favorite = 1");
  if (watchLater) where.push("l.watch_later = 1");
  if (unseen) where.push("l.seen = 0");
  if (minRating > 0) { where.push("l.rating >= ?"); binds.push(minRating); }
  if (tagIds.length) {
    where.push(`l.id IN (SELECT link_id FROM link_tags WHERE tag_id IN (${tagIds.map(() => "?").join(",")}) GROUP BY link_id HAVING COUNT(DISTINCT tag_id) = ?)`);
    binds.push(...tagIds, tagIds.length);
  }
  if (chinese) where.push(CHINESE_SQL);
  let order = "l.created_at DESC, l.id DESC";
  if (sort === "rating") order = "l.rating IS NULL, l.rating DESC, l.created_at DESC";
  if (sort === "random") order = "RANDOM()";

  const sql = `SELECT l.* FROM links l ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT 500`;
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  const links = [];
  for (const row of results || []) {
    links.push(await rowToLinkSigned(env, row, await getLinkTags(env, row.id)));
  }
  return ok({ links, count: links.length });
}

function validRating(v) {
  if (v == null) return { ok: true, value: null };
  if (!Number.isInteger(v) || v < 1 || v > 5) return { ok: false };
  return { ok: true, value: v };
}

export async function onRequestPost(context) {
  const { env } = context;
  const body = await readJsonBody(context.request, 256 * 1024);
  if (body && body.__error) return body.__error;
  if (!body || !body.url) return fail("请粘贴链接");
  const v = validatePublicUrl(body.url);
  if (!v.ok) return fail(v.reason);
  const tags = [...new Set((body.tags || []).map((t) => String(t).trim()).filter(Boolean))];
  if (!tags.length) return fail("保存前必须先选至少一个标签");
  if (tags.length > 20) return fail("一次最多 20 个标签");
  if (tags.some((t) => t.length > 30)) return fail("标签名最长 30 个字符");
  const title = String(body.title || v.url).trim();
  if (title.length > 200) return fail("标题最长 200 个字符");
  const note = String(body.note || "");
  if (note.length > 2000) return fail("备注最长 2000 个字符");
  const rating = validRating(body.rating);
  if (!rating.ok) return fail("评分只能是 1 到 5 的整数");
  const existing = await env.DB.prepare("SELECT id FROM links WHERE url = ?").bind(v.url).first();
  if (existing) return fail("这个链接已经在收藏里了", 409);
  // Cover: only a validated site-local /api/covers/ path (or a coverKey
  // already uploaded via /api/upload-cover) is accepted. Remote http(s)
  // image URLs are NOT stored as coverUrl any more — the correct path is
  // coverImageUrl on PATCH / upload-cover, which downloads to R2 first.
  let coverKey = null, coverUrl = null;
  if (body.coverUrl != null && body.coverUrl !== "") {
    const p = validateCoverKeyPath(body.coverUrl);
    if (!p.ok) return fail("封面地址不正确");
    coverKey = p.key;
    coverUrl = `/api/covers/${encodeURIComponent(coverKey)}`;
  }
  if (body.coverKey != null && body.coverKey !== "") {
    const k = validateCoverKey(body.coverKey);
    if (!k.ok) return fail("封面地址不正确");
    if (coverKey && coverKey !== k.key) return fail("封面地址不一致");
    coverKey = k.key;
    coverUrl = `/api/covers/${encodeURIComponent(coverKey)}`;
  }
  if (coverKey) {
    const obj = await env.COVERS.head(coverKey);
    if (!obj) return fail("封面文件不存在，请先上传");
  }
  const r = await env.DB.prepare(
    "INSERT INTO links (url, title, cover_key, cover_url, note, rating) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(v.url, title, coverKey, coverUrl, note, rating.value).run();
  const id = r.meta.last_row_id;
  await setLinkTags(env, id, tags);
  const row = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
  return ok({ link: await rowToLinkSigned(env, row, await getLinkTags(env, id)) }, 201);
}
