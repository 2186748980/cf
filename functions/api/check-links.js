// POST /api/check-links { ids?: [number] } — manual dead-link check.
// HEAD first, GET fallback. Stores health_status + health_checked_at.
//   ok       — 200–299
//   redirect — 300–399
//   dead     — 404 / 410
//   unknown  — blocked (403/429), timeout, network error, anything else
// NEVER deletes a link. Omit ids to check all links.
// Batch 1: the GET fallback uses the safe redirect loop (headers only +
// 64 KB body cap, no unbounded read); the id list is chunked at 100
// bound parameters per query.
import { ok, fail, validatePublicUrl, fetchWithSafeRedirects, readJsonBody, chunkArray } from "./_lib.js";

async function probe(url) {
  // HEAD first (single request, no redirect following: a 3xx is reported
  // as "redirect", same as before Batch 1). On 403/405/429 or a HEAD
  // network error, fall through to the GET fallback below.
  const v0 = validatePublicUrl(url);
  if (!v0.ok) return "unknown";
  let headRes = null;
  try {
    headRes = await fetch(v0.url, {
      method: "HEAD", redirect: "manual",
      headers: { "user-agent": "Mozilla/5.0 (compatible; LinkCollection/1.0)" },
      signal: AbortSignal.timeout(8000),
    });
  } catch { headRes = null; }
  if (headRes) {
    if (headRes.status >= 200 && headRes.status < 300) return "ok";
    if (headRes.status >= 300 && headRes.status < 400) return "redirect";
    if (headRes.status === 404 || headRes.status === 410) return "dead";
    if (headRes.status !== 403 && headRes.status !== 405 && headRes.status !== 429) return "unknown";
  }
  // GET fallback: safe redirect loop, headers + at most 64 KB of body.
  // Judgement is by status code; the body is only read to confirm the
  // page exists (a 200 with an empty body still counts as ok).
  const r = await fetchWithSafeRedirects(url, { accept: "*/*", maxBytes: 64 * 1024, timeoutMs: 8000 });
  if (!r.ok) return "unknown";
  if (r.status >= 200 && r.status < 300) return "ok";
  if (r.status >= 300 && r.status < 400) return "redirect";
  if (r.status === 404 || r.status === 410) return "dead";
  return "unknown";
}

export async function onRequestPost(context) {
  const body = await readJsonBody(context.request, 256 * 1024);
  if (body && body.__error) return body.__error;
  const ids = body && Array.isArray(body.ids) ? body.ids.map(Number).filter(Boolean) : null;
  let rows;
  if (ids && ids.length) {
    rows = [];
    for (const chunk of chunkArray(ids, 100)) {
      const { results } = await context.env.DB.prepare(
        `SELECT id, url FROM links WHERE id IN (${chunk.map(() => "?").join(",")})`
      ).bind(...chunk).all();
      rows.push(...(results || []));
    }
  } else {
    const { results } = await context.env.DB.prepare("SELECT id, url FROM links ORDER BY id").all();
    rows = results || [];
  }
  const now = new Date().toISOString();
  const results = [];
  for (const row of rows) {
    const v = validatePublicUrl(row.url);
    const status = v.ok ? await probe(v.url) : "unknown";
    await context.env.DB.prepare("UPDATE links SET health_status = ?, health_checked_at = ? WHERE id = ?")
      .bind(status, now, row.id).run();
    results.push({ id: row.id, url: row.url, status });
  }
  const summary = { ok: 0, redirect: 0, dead: 0, unknown: 0 };
  for (const r of results) summary[r.status] = (summary[r.status] || 0) + 1;
  return ok({ checked: results.length, summary, results });
}
