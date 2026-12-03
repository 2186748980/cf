// GET /api/orphans — read-only orphan-cover report (Batch 3, P2-05).
// Compares the D1 cover_key set against the full R2 bucket listing and
// reports objects no link references, plus D1 references whose R2
// object is missing (broken covers).
//
// DRY RUN ONLY: this endpoint NEVER deletes anything. Cleanup, if ever
// wanted, is a separate human-confirmed step that must re-check the
// reference count immediately before deleting (see recycleCoverIfUnreferenced
// in _lib.js — the same rule: never delete a still-referenced object, and
// never delete a key shared by several links).
// Behind the existing x-api-key middleware like every other /api route.
import { ok } from "./_lib.js";

const R2_PAGE_SIZE = 1000;
const MAX_LISTED = 1000; // cap on detail arrays; counts are always exact

async function listAllR2Objects(env) {
  const objects = [];
  let cursor;
  do {
    const page = await env.COVERS.list({ limit: R2_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    for (const o of page.objects || []) {
      objects.push({
        key: o.key,
        size: typeof o.size === "number" ? o.size : null,
        uploaded: o.uploaded ? new Date(o.uploaded).toISOString() : null,
      });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

export async function onRequestGet(context) {
  const { env } = context;
  const { results } = await env.DB.prepare(
    "SELECT id, cover_key FROM links WHERE cover_key IS NOT NULL AND cover_key != ''"
  ).all();
  const referencedByKey = new Map(); // cover_key -> [link ids]
  for (const r of results || []) {
    const list = referencedByKey.get(r.cover_key) || [];
    list.push(r.id);
    referencedByKey.set(r.cover_key, list);
  }
  const r2Objects = await listAllR2Objects(env);
  const r2Keys = new Set(r2Objects.map((o) => o.key));

  const orphans = r2Objects.filter((o) => !referencedByKey.has(o.key));
  const orphanTotalSize = orphans.reduce((a, o) => a + (o.size || 0), 0);
  const missing = [];
  for (const [key, ids] of referencedByKey) {
    if (!r2Keys.has(key)) {
      for (const id of ids) missing.push({ linkId: id, coverKey: key });
    }
  }
  return ok({
    checkedAt: new Date().toISOString(),
    referencedCount: referencedByKey.size,
    referencedLinkCount: (results || []).length,
    r2Count: r2Objects.length,
    orphanCount: orphans.length,
    orphanTotalSize,
    orphans: orphans.slice(0, MAX_LISTED),
    orphansTruncated: orphans.length > MAX_LISTED,
    missingCount: missing.length,
    missing: missing.slice(0, MAX_LISTED),
    missingTruncated: missing.length > MAX_LISTED,
  });
}
