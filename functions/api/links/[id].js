// /api/links/:id
// GET    — one link + related entries sharing a tag (max 8)
// PATCH  — { title, note, rating (null clears), favorite, watchLater, seen, tags: [names],
//            coverKey (R2 key from /api/upload-cover; null clears the cover),
//            coverImageUrl (remote image URL, downloaded server-side to R2) }
// DELETE — remove the link (its link_tags rows cascade)
// Batch 1: covers returned as signed URLs; PATCH validates title/note
// lengths, integer ratings and tag limits; coverKey validated via
// validateCoverKey (decode + normalise) with R2 existence check.
// Batch 2: PATCH validates EVERYTHING before writing anything, then
// applies the single UPDATE + the tag replacement in ONE batch() —
// a bad field can no longer leave half the changes written (DB-02).
// Related entries use one batched tag query instead of one per row.
// Batch 3: after a successful cover change, the OLD R2 file is deleted
// ONLY if no other link still references it (recycleCoverIfUnreferenced
// re-checks D1 after the D1 write lands); re-setting the same key never
// deletes anything. DELETE still leaves cover blobs in place.
// DELETE removes link_tags explicitly in the same batch as the link row:
// D1 enforces foreign keys including ON DELETE CASCADE (RV-01, see
// schema.sql), so the explicit delete is belt-and-braces — it deletes
// zero rows when the cascade already ran, and keeps the code correct
// even on a SQLite connection with foreign_keys off (e.g. local dev).
import {
  ok, fail, getLinkTags, rowToLinkSigned, rowsToLinksSigned,
  ensureTagIds, buildLinkTagStatements, downloadCoverToR2,
  readJsonBody, validateCoverKey, recycleCoverIfUnreferenced,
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
  // Batch 2 (DB-01): one batched tag query for all related rows.
  const related = await rowsToLinksSigned(context.env, results || []);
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

  // Phase 1 — validate everything, write NOTHING yet. (Batch 1 wrote
  // each field as it validated it, so a later bad field left earlier
  // fields already changed. Any failure below returns before any D1
  // write happens.)
  const sets = [];   // "col = ?" fragments for the single UPDATE
  const binds = [];  // values, in the same order as `sets`
  if (body.title !== undefined) {
    const title = String(body.title).trim() || row.title;
    if (title.length > 200) return fail("标题最长 200 个字符");
    sets.push("title = ?"); binds.push(title);
  }
  if (body.note !== undefined) {
    const note = String(body.note || "");
    if (note.length > 2000) return fail("备注最长 2000 个字符");
    sets.push("note = ?"); binds.push(note);
  }
  if (body.rating !== undefined) {
    const r = body.rating == null ? null : body.rating;
    if (r != null && (!Number.isInteger(r) || r < 1 || r > 5)) return fail("评分只能是 1 到 5 的整数");
    sets.push("rating = ?"); binds.push(r);
  }
  if (body.favorite !== undefined) { sets.push("favorite = ?"); binds.push(body.favorite ? 1 : 0); }
  if (body.watchLater !== undefined) { sets.push("watch_later = ?"); binds.push(body.watchLater ? 1 : 0); }
  if (body.seen !== undefined) {
    sets.push("seen = ?", "seen_at = ?");
    binds.push(body.seen ? 1 : 0, body.seen ? new Date().toISOString() : null);
  }
  let tagNames = null;
  if (Array.isArray(body.tags)) {
    tagNames = [...new Set(body.tags.map((t) => String(t).trim()).filter(Boolean))];
    if (tagNames.length > 20) return fail("一次最多 20 个标签");
    if (tagNames.some((t) => t.length > 30)) return fail("标签名最长 30 个字符");
  }
  // Set / replace / clear the cover. coverKey must be an R2 key already
  // uploaded via /api/upload-cover; its existence is checked so a link
  // never points at a cover that isn't there. coverImageUrl is a remote
  // image URL, downloaded server-side to R2 like upload-cover's imageUrl.
  // The R2 download happens here, before the D1 batch: D1 and R2 have no
  // joint transaction, so if the batch below failed the new cover file
  // would be an orphan (harmless, Batch 3 orphan sweep; same honest
  // boundary as import.js).
  // newCoverKey tracks what the cover becomes (null = cleared, undefined
  // = untouched) so the old file can be recycled after the D1 write
  // lands (Batch 3: only when unreferenced, see Phase 4).
  let newCoverKey;
  if (body.coverKey !== undefined || body.coverImageUrl !== undefined) {
    if (body.coverKey === null && body.coverImageUrl === undefined) {
      sets.push("cover_key = NULL", "cover_url = NULL");
      newCoverKey = null;
    } else if (typeof body.coverKey === "string" && body.coverKey.trim()) {
      const k = validateCoverKey(body.coverKey.trim());
      if (!k.ok) return fail("封面地址不正确");
      const obj = await env.COVERS.head(k.key);
      if (!obj) return fail("封面文件不存在，请先上传");
      sets.push("cover_key = ?", "cover_url = ?");
      binds.push(k.key, `/api/covers/${encodeURIComponent(k.key)}`);
      newCoverKey = k.key;
    } else if (typeof body.coverImageUrl === "string" && body.coverImageUrl.trim()) {
      const d = await downloadCoverToR2(env, body.coverImageUrl.trim(), row.url);
      if (!d.ok) return fail("封面下载失败：" + d.reason);
      sets.push("cover_key = ?", "cover_url = ?");
      binds.push(d.coverKey, d.coverUrl);
      newCoverKey = d.coverKey;
    }
  }

  // Phase 2 — resolve tag ids (tag-dictionary writes only; not part of
  // the atomic batch below — see ensureTagIds).
  let tagIds = null;
  if (tagNames !== null) {
    const idByName = await ensureTagIds(env, tagNames);
    tagIds = tagNames.map((n) => idByName.get(n)).filter((x) => x != null);
  }

  // Phase 3 — ONE batch() for all D1 writes: the single UPDATE (all
  // changed scalar columns at once) + the tag replacement. Either the
  // whole PATCH lands or nothing does (DB-02). `atomic` here means
  // "these statements in one batch call" (Rev 2 definition) — the R2
  // cover download above is outside it, by necessity.
  const stmts = [];
  if (sets.length) {
    stmts.push(env.DB.prepare(`UPDATE links SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, id));
  }
  if (tagIds !== null) stmts.push(...buildLinkTagStatements(env, id, tagIds));
  if (stmts.length) {
    try {
      await env.DB.batch(stmts);
    } catch {
      return fail("修改失败，请稍后重试", 500);
    }
  }
  // Phase 4 — recycle the OLD cover file (Batch 3), ONLY after the D1
  // batch above landed, and ONLY when no other link still references
  // it (recycleCoverIfUnreferenced re-checks D1 first). Re-setting the
  // same key is not a change, so the old file is the live cover and
  // must never be deleted. A failed delete leaves a harmless orphan
  // (reported by /api/orphans) and never fails this request.
  let oldCoverRecycled;
  const oldCoverKey = row.cover_key || null;
  if (newCoverKey !== undefined && oldCoverKey && oldCoverKey !== newCoverKey) {
    oldCoverRecycled = await recycleCoverIfUnreferenced(env, oldCoverKey, id);
  }
  const out = { link: await load(env, id) };
  if (oldCoverRecycled !== undefined) out.oldCoverRecycled = oldCoverRecycled;
  return ok(out);
}

export async function onRequestDelete(context) {
  const id = Number(context.params.id);
  const row = await context.env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
  if (!row) return fail("找不到这条链接", 404);
  // Batch 2: explicit link_tags cleanup in the same batch as the link
  // delete (see header comment — RV-01: D1 enforces CASCADE, this is
  // belt-and-braces and deletes zero rows when the cascade already ran).
  await context.env.DB.batch([
    context.env.DB.prepare("DELETE FROM link_tags WHERE link_id = ?").bind(id),
    context.env.DB.prepare("DELETE FROM links WHERE id = ?").bind(id),
  ]);
  // Cover blobs in R2 are intentionally left in place (no delete API call
  // here) so a mistaken delete does not destroy stored covers.
  return ok({ deleted: id });
}
