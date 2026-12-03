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
// Batch 2: N+1 removed (one batched tag query per list); sort=random no
// longer uses ORDER BY RANDOM() (id shuffle instead); POST writes the link
// row + its tag rows in one batch() with a pre-allocated id, and the
// duplicate-URL race returns 409 instead of 500.
import {
  ok, fail, validatePublicUrl, getLinkTags, rowToLinkSigned,
  rowsToLinksSigned, ensureTagIds, buildLinkTagStatements, chunkArray,
  readJsonBody, escapeLikeTerm, validateCoverKey,
  validateCoverKeyPath,
} from "./_lib.js";

const CHINESE_SQL = `(EXISTS (
    SELECT 1 FROM link_tags lt JOIN tags t ON t.id = lt.tag_id
    WHERE lt.link_id = l.id AND t.name = '中文对白'
  ) OR l.title LIKE '%中文%' ESCAPE '\\' OR l.title LIKE '%国语%' ESCAPE '\\' OR l.title LIKE '%国产%' ESCAPE '\\')`;

// Fisher-Yates shuffle (in place). Used for sort=random — see below.
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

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
  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";

  // Batch 2 (PERF-02): sort=random no longer runs ORDER BY RANDOM() over
  // the whole table. Fetch the matching ids (one index scan), shuffle
  // them in memory, then fetch the rows by id in chunks and re-assemble
  // in shuffled order. Same contract as before — up to 500 matching rows
  // in random order — with no full-table random sort. D1 reads: 1 (ids)
  // + ceil(N/100) (rows) + 1 (batched tags).
  if (sort === "random") {
    const { results: idRows } = await env.DB.prepare(`SELECT l.id FROM links l ${whereSql}`).bind(...binds).all();
    const ids = shuffle((idRows || []).map((r) => r.id)).slice(0, 500);
    const rowsById = new Map();
    for (const chunk of chunkArray(ids, 100)) {
      const { results } = await env.DB.prepare(
        `SELECT l.* FROM links l WHERE l.id IN (${chunk.map(() => "?").join(",")})`
      ).bind(...chunk).all();
      for (const r of results || []) rowsById.set(r.id, r);
    }
    const rows = ids.map((id) => rowsById.get(id)).filter(Boolean);
    const links = await rowsToLinksSigned(env, rows);
    return ok({ links, count: links.length });
  }

  let order = "l.created_at DESC, l.id DESC";
  if (sort === "rating") order = "l.rating IS NULL, l.rating DESC, l.created_at DESC";

  const sql = `SELECT l.* FROM links l ${whereSql} ORDER BY ${order} LIMIT 500`;
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  // Batch 2 (DB-01): tags in ONE batched query, not one per row.
  const links = await rowsToLinksSigned(env, results || []);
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
  // Batch 2 (DB-02 / DB-04): the link row and its link_tags rows are
  // written in ONE batch() call, so a failure can no longer leave a link
  // without its tags. The id is pre-allocated (MAX(id) + 1) because
  // batch() statements must be fully determined before the call and
  // link_tags needs the id up front — the Batch 1 import design (F12).
  // Tag-dictionary writes (ensureTagIds) happen before the batch and are
  // NOT covered by its atomicity (an unreferenced tag is harmless).
  const idByName = await ensureTagIds(env, tags);
  const tagIds = tags.map((n) => idByName.get(n)).filter((x) => x != null);
  const runInsert = async () => {
    const maxRow = await env.DB.prepare("SELECT MAX(id) AS m FROM links").first();
    const assignedId = Number(maxRow?.m || 0) + 1;
    const stmts = [
      env.DB.prepare(
        "INSERT INTO links (id, url, title, cover_key, cover_url, note, rating) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(assignedId, v.url, title, coverKey, coverUrl, note, rating.value),
      ...buildLinkTagStatements(env, assignedId, tagIds),
    ];
    await env.DB.batch(stmts);
    return assignedId;
  };
  let id;
  try {
    id = await runInsert();
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/UNIQUE constraint failed: links\.url/i.test(msg)) {
      // Duplicate-URL race (DB-04): a concurrent POST passed the
      // pre-check above and won the INSERT. Graceful 409, not a 500.
      return fail("这个链接已经在收藏里了", 409);
    }
    if (/UNIQUE constraint failed: links\.id/i.test(msg)) {
      // Pre-allocated-id race (F12): a concurrent write moved MAX(id).
      // The whole batch rolled back, so retry once with a fresh MAX(id).
      try {
        id = await runInsert();
      } catch (e2) {
        const msg2 = String((e2 && e2.message) || e2);
        if (/UNIQUE constraint failed: links\.url/i.test(msg2)) return fail("这个链接已经在收藏里了", 409);
        return fail("保存失败，请稍后重试", 500);
      }
    } else {
      return fail("保存失败，请稍后重试", 500);
    }
  }
  const row = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
  return ok({ link: await rowToLinkSigned(env, row, await getLinkTags(env, id)) }, 201);
}
