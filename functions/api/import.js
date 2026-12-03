// POST /api/import { mode: "merge" | "replace", dryRun?, confirmed?,
//   dryRunCurrentCount?, links: [...] }
// Accepts exactly the Space export format:
//   { url, title, tags: [names], rating, note, favorite, watchLater,
//     seen, seenAt, createdAt, coverBlobKey, coverUrl, coverFetchUrl, coverData? }
// - merge:   skip URLs already in the DB (counted as skipped)
// - replace: wipe links + link_tags first (tags table is kept; needed tags
//            are recreated). replace requires confirmed: true and a prior
//            Dry Run; ids are re-numbered from 1 (ids carry no meaning).
// - coverData (base64 data URL) is uploaded to R2 and stored.
// - coverBlobKey / coverUrl from THIS site's own export are real R2 keys:
//   when the object still exists in R2 (checked with COVERS.head at
//   import time) the cover is restored as-is, so an export -> replace
//   round-trip is lossless. A key that fails validation (e.g. the old
//   Space "./blobs/..." paths) or is missing from R2 is skipped with a
//   warning and the link is imported without a cover — run 补抓封面
//   afterwards. coverData still wins when both are present.
//
// Pipeline (Batch 1, Rev 2): streaming body limit (10 MB) -> full
// pre-validation (no writes) -> Dry Run (compute only) -> confirmed gate
// for replace -> fresh re-check inside the same request -> D1 batch()
// writes with pre-allocated ids. `atomic: true` ONLY when all main D1
// writes (DELETE + all INSERTs, excluding the tag-prep batch) complete in
// a single batch() call; R2 uploads and the tag-prep batch are never
// covered by `atomic`. D1 and R2 have no joint transaction: an R2 upload
// whose D1 write later fails is reported in orphanCoverKeys (cleaned up
// by the Batch 3 orphan sweep, never auto-deleted here).
// `confirmed: true` is only a mis-operation guard, NOT a security control;
// security still rests entirely on x-api-key.
import { ok, fail, json, validatePublicUrl, readBodyWithLimit, chunkArray, checkImageMagic, EXPORT_FORMAT_VERSION, validateCoverKey, validateCoverKeyPath } from "./_lib.js";

const MAX_LINKS = 500;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_COVER_BYTES = 5 * 1024 * 1024;
const MAX_BATCH_STATEMENTS = 50; // operational guardrail, NOT a platform limit
const LINKS_COLS = ["id", "url", "title", "note", "rating", "favorite", "watch_later", "seen", "seen_at", "created_at", "cover_key", "cover_url"];
const LINKS_ROWS_PER_STMT = Math.floor(100 / LINKS_COLS.length); // 8
const LINK_TAGS_ROWS_PER_STMT = 50; // 2 params per row
const TAG_ROWS_PER_STMT = 100; // 1 param per row
const COVER_DATA_RE = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

function isIsoDate(s) {
  if (typeof s !== "string" || !s) return false;
  const t = Date.parse(s);
  return Number.isFinite(t);
}
function base64DecodedSize(b64) {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}
function decodeBase64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// De-dup key for WITHIN-backup duplicates: the validated URL, with a
// trailing slash stripped (except the bare root "/"). WHATWG URL does NOT
// equate `…/201` and `…/201/` — but the Batch 1 plan requires trailing-
// slash (and host-case) variants to count as the same link inside one
// backup. The STORED url keeps its validated form; only the key is folded.
function dedupKey(normalisedUrl) {
  try {
    const u = new URL(normalisedUrl);
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch { return normalisedUrl; }
}
// Returns { items, errors, warnings, skippedDupes } where items are the
// de-duplicated, normalised entries ready to import. Any hard error in
// `errors` rejects the whole order.
function preValidate(rawLinks) {
  const items = [];
  const errors = [];
  const warnings = [];
  const seenUrls = new Set();
  let skippedDupes = 0;
  rawLinks.forEach((item, index) => {
    const url0 = item && item.url;
    if (!item || typeof item !== "object" || !url0) {
      errors.push({ index, url: url0 || null, reason: "缺少链接地址" });
      return;
    }
    const v = validatePublicUrl(url0);
    if (!v.ok) { errors.push({ index, url: url0, reason: v.reason }); return; }
    const url = v.url;
    if (seenUrls.has(dedupKey(url))) {
      skippedDupes++;
      return; // keep the first occurrence; later dupes are `skipped`
    }
    seenUrls.add(dedupKey(url));
    const title = String(item.title || url).trim();
    if (title.length > 200) { errors.push({ index, url, reason: "标题超过 200 个字符" }); return; }
    const note = String(item.note || "");
    if (note.length > 2000) { errors.push({ index, url, reason: "备注超过 2000 个字符" }); return; }
    const tags = [...new Set((item.tags || []).map((t) => String(t).trim()).filter(Boolean))];
    if (tags.length > 20) { errors.push({ index, url, reason: "标签超过 20 个" }); return; }
    if (tags.some((t) => t.length > 30)) { errors.push({ index, url, reason: "标签名超过 30 个字符" }); return; }
    let rating = null;
    if (item.rating != null) {
      if (!Number.isInteger(item.rating) || item.rating < 1 || item.rating > 5) {
        errors.push({ index, url, reason: "评分只能是 1 到 5 的整数" });
        return;
      }
      rating = item.rating;
    }
    let seenAt = null, createdAt = null;
    if (item.seenAt != null) {
      if (isIsoDate(item.seenAt)) seenAt = item.seenAt;
      else warnings.push({ index, url, reason: "seenAt 不是合法日期，已置空" });
    }
    if (item.createdAt != null) {
      if (isIsoDate(item.createdAt)) createdAt = item.createdAt;
      else warnings.push({ index, url, reason: "createdAt 不是合法日期，已置空" });
    }
    // Cover: size is computed BEFORE decoding; magic bytes decide the
    // real format. A bad cover only warns — the link is still imported
    // without a cover.
    let cover = null;
    if (typeof item.coverData === "string" && item.coverData) {
      const m = item.coverData.match(COVER_DATA_RE);
      if (!m) {
        warnings.push({ index, url, reason: "封面数据格式不支持，已跳过封面" });
      } else if (base64DecodedSize(m[2]) > MAX_COVER_BYTES) {
        warnings.push({ index, url, reason: "封面超过 5 MB，已跳过封面" });
      } else {
        const bytes = decodeBase64(m[2]);
        const magic = checkImageMagic(bytes);
        const declared = m[1].split("/")[1].replace("jpeg", "jpg");
        const actual = magic.ok ? (magic.format === "jpeg" ? "jpg" : magic.format) : null;
        if (!magic.ok) {
          warnings.push({ index, url, reason: "封面不是支持的图片格式，已跳过封面" });
        } else if (actual !== declared) {
          warnings.push({ index, url, reason: "封面声明格式与实际不符，已跳过封面" });
        } else {
          cover = { bytes, format: magic.format, contentType: `image/${magic.format === "jpg" ? "jpeg" : magic.format}` };
        }
      }
    }
    // Own-site backup round-trip: a coverBlobKey (or site-local coverUrl)
    // that validates as a real R2 key is restored if the object still
    // exists in R2 (checked at execution time, not here — preValidate
    // does no I/O). Old Space "./blobs/..." paths and remote URLs are
    // silently ignored, exactly as before. coverData still wins.
    let existingCoverKey = null;
    if (!cover && typeof item.coverBlobKey === "string" && item.coverBlobKey.startsWith("covers/")) {
      const k = validateCoverKey(item.coverBlobKey);
      if (k.ok) existingCoverKey = k.key;
      else warnings.push({ index, url, reason: "备份里的封面地址不正确，已跳过封面" });
    }
    if (!cover && !existingCoverKey && typeof item.coverUrl === "string" && item.coverUrl.startsWith("/api/covers/")) {
      const p = validateCoverKeyPath(item.coverUrl);
      if (p.ok) existingCoverKey = p.key;
      else warnings.push({ index, url, reason: "备份里的封面地址不正确，已跳过封面" });
    }
    items.push({
      index, url, title, note, tags, rating,
      favorite: item.favorite ? 1 : 0, watchLater: item.watchLater ? 1 : 0,
      seen: item.seen ? 1 : 0, seenAt, createdAt: createdAt || new Date().toISOString(),
      cover, existingCoverKey,
    });
  });
  return { items, errors, warnings, skippedDupes };
}

async function existingUrls(env, urls) {
  const found = new Set();
  for (const chunk of chunkArray(urls, 100)) {
    const sql = `SELECT url FROM links WHERE url IN (${chunk.map(() => "?").join(",")})`;
    const { results } = await env.DB.prepare(sql).bind(...chunk).all();
    for (const r of results || []) found.add(r.url);
  }
  return found;
}
async function currentCount(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM links").first();
  return Number(row?.n || 0);
}
async function maxId(env) {
  const row = await env.DB.prepare("SELECT MAX(id) AS m FROM links").first();
  return Number(row?.m || 0);
}

// Tag pre-processing: one batch() for missing tags, then re-SELECT to get
// every id. Runs in its own batch — NOT covered by the `atomic` field.
async function ensureTags(env, names) {
  const unique = [...new Set(names)];
  const idByName = new Map();
  if (!unique.length) return idByName;
  for (const chunk of chunkArray(unique, 100)) {
    const sql = `SELECT id, name FROM tags WHERE name IN (${chunk.map(() => "?").join(",")})`;
    const { results } = await env.DB.prepare(sql).bind(...chunk).all();
    for (const r of results || []) idByName.set(r.name, r.id);
  }
  const missing = unique.filter((n) => !idByName.has(n));
  if (missing.length) {
    const stmts = [];
    for (const chunk of chunkArray(missing, TAG_ROWS_PER_STMT)) {
      const sql = `INSERT OR IGNORE INTO tags (name) VALUES ${chunk.map(() => "(?)").join(",")}`;
      stmts.push(env.DB.prepare(sql).bind(...chunk));
    }
    await env.DB.batch(stmts);
    for (const chunk of chunkArray(missing, 100)) {
      const sql = `SELECT id, name FROM tags WHERE name IN (${chunk.map(() => "?").join(",")})`;
      const { results } = await env.DB.prepare(sql).bind(...chunk).all();
      for (const r of results || []) idByName.set(r.name, r.id);
    }
  }
  return idByName;
}

function buildMainStatements(env, mode, items, idByName, baseId) {
  const stmts = [];
  const linksPerStmt = []; // link rows inserted by each statement (0 for DELETEs / link_tags)
  if (mode === "replace") {
    stmts.push(env.DB.prepare("DELETE FROM link_tags")); linksPerStmt.push(0);
    stmts.push(env.DB.prepare("DELETE FROM links")); linksPerStmt.push(0);
  }
  // links: multi-row INSERT, 8 rows per statement (12 params per row).
  for (const chunk of chunkArray(items, LINKS_ROWS_PER_STMT)) {
    const binds = [];
    const rows = chunk.map((it) => {
      binds.push(
        it.assignedId, it.url, it.title, it.note, it.rating, it.favorite,
        it.watchLater, it.seen, it.seenAt, it.createdAt, it.coverKey || null, it.coverUrl || null,
      );
      return `(${LINKS_COLS.map(() => "?").join(",")})`;
    });
    const sql = `INSERT INTO links (${LINKS_COLS.join(", ")}) VALUES ${rows.join(",")}`;
    if (sql.length > 100000) throw new Error("单条导入语句超过 100 KB，请分批导入");
    stmts.push(env.DB.prepare(sql).bind(...binds));
    linksPerStmt.push(chunk.length);
  }
  // link_tags: multi-row INSERT OR IGNORE, 50 rows per statement.
  const pairs = [];
  for (const it of items) {
    for (const name of it.tags) {
      const tagId = idByName.get(name);
      if (tagId != null) pairs.push([it.assignedId, tagId]);
    }
  }
  for (const chunk of chunkArray(pairs, LINK_TAGS_ROWS_PER_STMT)) {
    const binds = [];
    const rows = chunk.map(([linkId, tagId]) => { binds.push(linkId, tagId); return "(?, ?)"; });
    stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES ${rows.join(",")}`).bind(...binds));
    linksPerStmt.push(0);
  }
  return { stmts, linksPerStmt };
}

export async function onRequestPost(context) {
  const { env } = context;
  const raw = await readBodyWithLimit(context.request, MAX_BODY_BYTES);
  if (!raw.ok) return fail(raw.reason, raw.status);
  let body;
  try { body = JSON.parse(raw.text); } catch { return fail("备份文件不是合法 JSON"); }
  if (!body || !Array.isArray(body.links)) return fail("备份文件里没有 links 数组");
  // Batch 3 (P2-06): version gate. No version field = pre-Batch 3 /
  // Space export, accepted as version 1. A newer version is rejected
  // loudly instead of silently mis-importing a format we don't know.
  if (body.version !== undefined && body.version !== null && body.version !== EXPORT_FORMAT_VERSION) {
    return fail(`备份格式版本 ${body.version} 不支持（当前支持版本 ${EXPORT_FORMAT_VERSION}），请用新版导出重新备份`, 400);
  }
  if (body.links.length > MAX_LINKS) return fail(`一次最多导入 ${MAX_LINKS} 条，请分批导入`);
  const mode = body.mode === "replace" ? "replace" : "merge";
  const dryRun = body.dryRun === true;

  // Stage 1 — full pre-validation, zero writes.
  const { items, errors, warnings, skippedDupes } = preValidate(body.links);
  if (errors.length) {
    return json({ ok: false, error: "备份校验失败，整单未导入", errors, warnings }, 400);
  }

  // Stage 2 — Dry Run: compute only, no writes.
  const countNow = await currentCount(env);
  const existing = await existingUrls(env, items.map((it) => it.url));
  const wouldSkipExisting = mode === "merge" ? items.filter((it) => existing.has(it.url)).length : 0;
  const wouldImport = mode === "merge"
    ? items.filter((it) => !existing.has(it.url)).length
    : items.length;
  if (dryRun) {
    return ok({
      dryRun: true, mode, total: body.links.length,
      wouldImport, wouldSkip: skippedDupes + wouldSkipExisting, wouldFail: 0,
      errors: [], warnings, currentCount: countNow,
    });
  }

  // Stage 3 — replace confirmation gate (mis-operation guard only).
  if (mode === "replace" && body.confirmed !== true) {
    return fail("replace 模式需要二次确认（confirmed: true），请先做 Dry Run 预览再确认", 400);
  }

  // Stage 4 — execution. Fresh re-check inside THIS request (never trust
  // the numbers a Dry Run returned earlier): re-read existing URLs,
  // MAX(id) and currentCount; report any drift since the Dry Run.
  const freshCount = await currentCount(env);
  const freshExisting = await existingUrls(env, items.map((it) => it.url));
  const runWarnings = [...warnings];
  if (typeof body.dryRunCurrentCount === "number" && body.dryRunCurrentCount !== freshCount) {
    const diff = freshCount - body.dryRunCurrentCount;
    runWarnings.push({ index: null, url: null, reason: `自 Dry Run 后库内${diff > 0 ? "新增" : "减少"} ${Math.abs(diff)} 条，已按最新状态执行` });
  }
  const toImport = mode === "merge"
    ? items.filter((it) => !freshExisting.has(it.url))
    : items;
  const skippedExisting = items.length - toImport.length;

  // Tag pre-processing: one batch() for missing tags, then re-SELECT to get
  // every id. Runs in its own batch — NOT covered by the `atomic` field.
  // A failure here is a clean 500 (no cover has been uploaded yet, so
  // there is nothing to report as orphaned).
  let idByName;
  try {
    idByName = await ensureTags(env, toImport.flatMap((it) => it.tags));
  } catch (e) {
    return json({
      ok: false, error: "导入失败（标签写入失败），请稍后重试",
      imported: 0, skipped: skippedDupes + skippedExisting,
      errors: [{ index: null, url: null, reason: String((e && e.message) || e) }],
      warnings: runWarnings, orphanCoverKeys: [],
      atomic: false, batches: 0, completedBatches: 0, mode,
    }, 500);
  }

  // Cover uploads happen BEFORE the D1 writes (cover_key must be known at
  // INSERT time). A cover whose D1 write later fails becomes an orphan and
  // is reported in orphanCoverKeys.
  const uploadedCoverKeys = [];
  for (const it of toImport) {
    // Restore an own-site backup cover: the R2 object is re-linked, never
    // re-uploaded (no duplicate bytes, no new orphan on failure).
    if (!it.cover && it.existingCoverKey) {
      try {
        const head = await env.COVERS.head(it.existingCoverKey);
        if (head) {
          it.coverKey = it.existingCoverKey;
          it.coverUrl = `/api/covers/${encodeURIComponent(it.existingCoverKey)}`;
        } else {
          runWarnings.push({ index: it.index, url: it.url, reason: "备份里的封面在 R2 中不存在，已导入无封面版本" });
        }
      } catch {
        runWarnings.push({ index: it.index, url: it.url, reason: "备份里的封面校验失败，已导入无封面版本" });
      }
      continue;
    }
    if (!it.cover) continue;
    const ext = it.cover.format === "jpeg" ? "jpg" : it.cover.format;
    const key = `covers/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    try {
      await env.COVERS.put(key, it.cover.bytes, { httpMetadata: { contentType: it.cover.contentType } });
      it.coverKey = key;
      it.coverUrl = `/api/covers/${encodeURIComponent(key)}`;
      uploadedCoverKeys.push(key);
    } catch {
      runWarnings.push({ index: it.index, url: it.url, reason: "封面上传失败，已导入无封面版本" });
      it.coverKey = null;
      it.coverUrl = null;
    }
  }

  // Pre-allocate ids, then write with batch(). On an id conflict (a
  // concurrent import moved MAX(id)), re-read and retry ONCE — but only
  // while nothing has committed yet (completedBatches === 0). A failure
  // after earlier batches committed is reported honestly with
  // completedBatches / importedSoFar and is NOT retried.
  const runMain = async () => {
    const base = mode === "replace" ? 1 : (await maxId(env)) + 1;
    toImport.forEach((it, i) => { it.assignedId = base + i; });
    const { stmts, linksPerStmt } = buildMainStatements(env, mode, toImport, idByName, base);
    const stmtBatches = chunkArray(stmts.map((s, i) => ({ s, n: linksPerStmt[i] })), MAX_BATCH_STATEMENTS);
    let completedBatches = 0;
    let importedSoFar = 0;
    try {
      for (const batch of stmtBatches) {
        await env.DB.batch(batch.map((x) => x.s));
        completedBatches++;
        importedSoFar += batch.reduce((a, x) => a + x.n, 0);
      }
    } catch (e) {
      e.completedBatches = completedBatches;
      e.importedSoFar = importedSoFar;
      e.totalBatches = stmtBatches.length;
      throw e;
    }
    return { batches: stmtBatches.length, completedBatches, importedSoFar };
  };

  let result;
  try {
    result = await runMain();
  } catch (e) {
    const msg = String((e && e.message) || e);
    const committed = Number(e.completedBatches || 0);
    const importedSoFar = Number(e.importedSoFar || 0);
    const totalBatches = Number(e.totalBatches || 0);
    const idConflict = /UNIQUE constraint failed: links\.id/i.test(msg);
    if (idConflict && committed === 0) {
      // The whole first batch rolled back, so nothing committed; retry
      // once with a freshly read MAX(id).
      try {
        result = await runMain();
      } catch (e2) {
        return json({
          ok: false, error: "导入失败（id 冲突重试后仍失败），请稍后重试",
          imported: 0, skipped: skippedDupes + skippedExisting,
          errors: [{ index: null, url: null, reason: String((e2 && e2.message) || e2) }],
          warnings: runWarnings, orphanCoverKeys: uploadedCoverKeys,
          atomic: false, batches: totalBatches, completedBatches: 0, mode,
        }, 500);
      }
    } else {
      return json({
        ok: false, error: "导入失败，已提交的部分不会回滚，请用部署前备份重导恢复",
        imported: importedSoFar, skipped: skippedDupes + skippedExisting,
        errors: [{ index: null, url: null, reason: msg }],
        warnings: runWarnings, orphanCoverKeys: uploadedCoverKeys,
        atomic: false, batches: totalBatches, completedBatches: committed, mode,
      }, 500);
    }
  }

  const atomic = result.batches <= 1;
  return ok({
    imported: toImport.length,
    skipped: skippedDupes + skippedExisting,
    errors: [], warnings: runWarnings,
    orphanCoverKeys: [],
    atomic, batches: result.batches, completedBatches: result.completedBatches,
    mode, currentCount: freshCount,
  });
}
