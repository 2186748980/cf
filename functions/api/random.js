// GET /api/random — one random link
//   ?tags=1,2 (tag ids)  ?chinese=1  — limited to the current filter
import { ok, fail, getLinkTags, rowToLink, CHINESE_TITLE_RE } from "./_lib.js";

export async function onRequestGet(context) {
  const { env } = context;
  const u = new URL(context.request.url);
  const tagIds = (u.searchParams.get("tags") || "").split(",").map((s) => Number(s)).filter(Boolean);
  const chinese = u.searchParams.get("chinese") === "1";
  let sql = "SELECT l.* FROM links l";
  const binds = [];
  if (tagIds.length) {
    sql += ` WHERE l.id IN (SELECT link_id FROM link_tags WHERE tag_id IN (${tagIds.map(() => "?").join(",")}) GROUP BY link_id HAVING COUNT(DISTINCT tag_id) = ?)`;
    binds.push(...tagIds, tagIds.length);
  }
  sql += " ORDER BY RANDOM() LIMIT 10";
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  let pool = [];
  for (const row of results || []) pool.push(rowToLink(row, await getLinkTags(env, row.id)));
  if (chinese) pool = pool.filter((l) => l.tags.some((t) => t.name === "中文对白") || CHINESE_TITLE_RE.test(l.title || ""));
  if (!pool.length) return fail("当前筛选下没有条目", 404);
  return ok({ link: pool[0] });
}
