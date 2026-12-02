// /api/tags/:id
// PATCH  — rename { name }
// DELETE — delete the tag (its link_tags rows cascade; links themselves stay)
import { ok, fail } from "../_lib.js";

export async function onRequestPatch(context) {
  const id = Number(context.params.id);
  const body = await context.request.json().catch(() => null);
  const name = String(body && body.name || "").trim();
  if (!name) return fail("标签名不能为空");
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
  await context.env.DB.prepare("DELETE FROM tags WHERE id = ?").bind(id).run();
  return ok({ deleted: id });
}
