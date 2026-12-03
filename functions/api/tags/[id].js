// /api/tags/:id
// PATCH  — rename { name }
// DELETE — delete the tag (its link_tags rows cascade; links themselves stay)
import { ok, fail, readJsonBody } from "../_lib.js";

export async function onRequestPatch(context) {
  const id = Number(context.params.id);
  const body = await readJsonBody(context.request, 256 * 1024);
  if (body && body.__error) return body.__error;
  const name = String(body && body.name || "").trim();
  if (!name) return fail("标签名不能为空");
  if (name.length > 30) return fail("标签名最长 30 个字符");
  const row = await context.env.DB.prepare("SELECT id FROM tags WHERE id = ?").bind(id).first();
  if (!row) return fail("找不到这个标签", 404);
  const clash = await context.env.DB.prepare("SELECT id FROM tags WHERE name = ? AND id != ?").bind(name, id).first();
  if (clash) return fail("已经有同名标签了", 409);
  await context.env.DB.prepare("UPDATE tags SET name = ? WHERE id = ?").bind(name, id).run();
  return ok({ tag: { id, name } });
}

export async function onRequestDelete(context) {
  const id = Number(context.params.id);
  const row = await context.env.DB.prepare("SELECT id FROM tags WHERE id = ?").bind(id).first();
  if (!row) return fail("找不到这个标签", 404);
  // Batch 2: explicit link_tags cleanup in the same batch as the tag
  // delete — same RV-01 reasoning as links/[id].js: D1 enforces
  // ON DELETE CASCADE, so this deletes zero rows when the cascade
  // already ran, and keeps the code correct on a SQLite connection
  // with foreign_keys off.
  await context.env.DB.batch([
    context.env.DB.prepare("DELETE FROM link_tags WHERE tag_id = ?").bind(id),
    context.env.DB.prepare("DELETE FROM tags WHERE id = ?").bind(id),
  ]);
  return ok({ deleted: id });
}
