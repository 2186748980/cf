// POST /api/check-links { ids?: [number] } — manual dead-link check.
// HEAD first, GET fallback. Stores health_status + health_checked_at.
//   ok       — 200–299
//   redirect — 300–399
//   dead     — 404 / 410
//   unknown  — blocked (403/429), timeout, network error, anything else
// NEVER deletes a link. Omit ids to check all links.
import { ok, fail, validatePublicUrl } from "./_lib.js";

async function probe(url) {
  for (const method of ["HEAD", "GET"]) {
    try {
      const res = await fetch(url, {
        method, redirect: "manual",
        headers: { "user-agent": "Mozilla/5.0 (compatible; LinkCollection/1.0)" },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status >= 200 && res.status < 300) return "ok";
      if (res.status >= 300 && res.status < 400) return "redirect";
      if (res.status === 404 || res.status === 410) return "dead";
      if (method === "HEAD" && (res.status === 403 || res.status === 405 || res.status === 429)) continue; // try GET
      return "unknown";
    } catch { if (method === "HEAD") continue; return "unknown"; }
  }
  return "unknown";
}

export async function onRequestPost(context) {
  const body = await context.request.json().catch(() => ({}));
  const ids = Array.isArray(body && body.ids) ? body.ids.map(Number).filter(Boolean) : null;
  let rows;
  if (ids && ids.length) {
    const { results } = await context.env.DB.prepare(
      `SELECT id, url FROM links WHERE id IN (${ids.map(() => "?").join(",")})`
    ).bind(...ids).all();
    rows = results || [];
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
