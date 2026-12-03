// GET /api/random — one random link
//   ?tags=1,2 (tag ids)  ?chinese=1  — limited to the current filter
// Batch 1 (BUG-01): the Chinese filter moved into SQL WHERE and sampling
// happens after filtering (LIMIT 1), so a filtered random pick can no
// longer return a false 404 when matching entries exist.
// Batch 2 (PERF-02): ORDER BY RANDOM() is gone. The pick is COUNT +
// random offset: count the matches, pick a uniform random offset, fetch
// that one row (ORDER BY id so the offset is stable). The filter stays
// inside WHERE in both queries — never sample-then-filter — so a match
// that exists can always be picked and 404 still means "no match".
import { ok, fail, rowsToLinksSigned } from "./_lib.js";

const CHINESE_SQL = `(EXISTS (
    SELECT 1 FROM link_tags lt JOIN tags t ON t.id = lt.tag_id
    WHERE lt.link_id = l.id AND t.name = '中文对白'
  ) OR l.title LIKE '%中文%' ESCAPE '\\' OR l.title LIKE '%国语%' ESCAPE '\\' OR l.title LIKE '%国产%' ESCAPE '\\')`;

export async function onRequestGet(context) {
  const { env } = context;
  const u = new URL(context.request.url);
  const tagIds = (u.searchParams.get("tags") || "").split(",").map((s) => Number(s)).filter(Boolean);
  if (tagIds.length > 50) return fail("一次最多筛选 50 个标签");
  const chinese = u.searchParams.get("chinese") === "1";
  const where = [];
  const binds = [];
  if (tagIds.length) {
    where.push(`l.id IN (SELECT link_id FROM link_tags WHERE tag_id IN (${tagIds.map(() => "?").join(",")}) GROUP BY link_id HAVING COUNT(DISTINCT tag_id) = ?)`);
    binds.push(...tagIds, tagIds.length);
  }
  if (chinese) where.push(CHINESE_SQL);
  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM links l ${whereSql}`).bind(...binds).first();
  const n = Number(countRow?.n || 0);
  if (n === 0) return fail("当前筛选下没有条目", 404);
  const offset = Math.floor(Math.random() * n);
  const { results } = await env.DB.prepare(
    `SELECT l.* FROM links l ${whereSql} ORDER BY l.id LIMIT 1 OFFSET ?`
  ).bind(...binds, offset).all();
  if (!results || !results.length) return fail("当前筛选下没有条目", 404);
  const links = await rowsToLinksSigned(env, results);
  return ok({ link: links[0] });
}
