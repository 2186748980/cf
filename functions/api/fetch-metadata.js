// POST /api/fetch-metadata { url }
// Returns { ok, title, coverKey, coverUrl, finalUrl, reason }.
// See _lib.js fetchMetadataForUrl for the pipeline:
//   X/Twitter /status/ -> api.fxtwitter.com, then api.vxtwitter.com
//   otherwise og:title / og:image, avatar & generic images filtered out
//   cover stored ORIGINAL in R2 (no server-side resizing — Workers free
//   CPU is ~10 ms; the browser shrinks before upload, see app.js).
import { ok, fail, fetchMetadataForUrl } from "./_lib.js";

export async function onRequestPost(context) {
  const body = await context.request.json().catch(() => null);
  if (!body || !body.url) return fail("请粘贴链接");
  const r = await fetchMetadataForUrl(context.env, body.url);
  if (!r.ok) return ok({ ok: false, reason: r.reason });
  return ok({ title: r.title, coverKey: r.coverKey, coverUrl: r.coverUrl, finalUrl: r.finalUrl });
}
