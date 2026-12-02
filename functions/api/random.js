// GET /api/random — one random link
//   ?tags=1,2 (tag ids)  ?chinese=1  — limited to the current filter
// Batch 1 (BUG-01): the Chinese filter moved into SQL WHERE and sampling
// happens after filtering (LIMIT 1), so a filtered random pick can no
// longer return a false 404 when matching entries exist.
import { ok, fail, getLinkTags, rowToLinkSigned } from "./_lib.js";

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
  const sql = `SELECT l.* FROM links l ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY RANDOM() LIMIT 1`;
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  if (!results || !results.length) return fail("当前筛选下没有条目", 404);
  const row = results[0];
  return ok({ link: await rowToLinkSigned(env, row, await getLinkTags(env, row.id)) });
}
