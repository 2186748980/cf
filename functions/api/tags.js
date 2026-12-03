// GET /api/tags — all tags with counts
// POST /api/tags — create { name }
import { ok, fail, readJsonBody } from "./_lib.js";

export async function onRequestGet(context) {
  const { results } = await context.env.DB.prepare(
    `SELECT t.id, t.name, COUNT(lt.link_id) AS count FROM tags t
     LEFT JOIN link_tags lt ON lt.tag_id = t.id
     GROUP BY t.id, t.name ORDER BY t.id`
  ).all();
  return ok({ tags: (results || []).map((r) => ({ id: r.id, name: r.name, count: Number(r.count) })) });
}

export async function onRequestPost(context) {
  const body = await readJsonBody(context.request, 256 * 1024);
  if (body && body.__error) return body.__error;
  const name = String(body && body.name || "").trim();
  if (!name) return fail("标签名不能为空");
  if (name.length > 30) return fail("标签名最长 30 个字符");
  const existing = await context.env.DB.prepare("SELECT id, name FROM tags WHERE name = ?").bind(name).first();
  if (existing) return ok({ tag: existing });
  // Batch 2 (DB-04, same class as the duplicate-URL race): a concurrent
  // create of the same new name hits the UNIQUE constraint — re-check
  // and return the existing tag instead of surfacing a 500.
  try {
    const r = await context.env.DB.prepare("INSERT INTO tags (name) VALUES (?)").bind(name).run();
    return ok({ tag: { id: r.meta.last_row_id, name } }, 201);
  } catch (e) {
    if (/UNIQUE constraint failed: tags\.name/i.test(String((e && e.message) || e))) {
      const row = await context.env.DB.prepare("SELECT id, name FROM tags WHERE name = ?").bind(name).first();
      if (row) return ok({ tag: row });
    }
    throw e;
  }
}
