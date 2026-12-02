// POST /api/fetch-metadata { url }
// Returns { ok, title, coverKey, coverUrl, finalUrl, reason }.
// See _lib.js fetchMetadataForUrl for the pipeline:
//   X/Twitter /status/ -> api.fxtwitter.com, then api.vxtwitter.com
//   otherwise og:title / og:image, avatar & generic images filtered out
//   cover stored ORIGINAL in R2 (no server-side resizing — Workers free
//   CPU is ~10 ms; the browser shrinks before upload, see app.js).
// Batch 1: coverUrl is returned as a 12 h signed URL.
import { ok, fail, fetchMetadataForUrl, readJsonBody, signCoverUrl } from "./_lib.js";

export async function onRequestPost(context) {
  const body = await readJsonBody(context.request, 256 * 1024);
  if (body && body.__error) return body.__error;
  if (!body || !body.url) return fail("请粘贴链接");
  const r = await fetchMetadataForUrl(context.env, body.url);
  if (!r.ok) return ok({ ok: false, reason: r.reason });
  let coverUrl = r.coverUrl;
  if (r.coverKey) {
    const signed = await signCoverUrl(context.env, r.coverKey);
    if (!signed) return fail("服务器未配置 COVER_SIGN_SECRET", 500);
    coverUrl = signed;
  }
  return ok({ title: r.title, coverKey: r.coverKey, coverUrl, finalUrl: r.finalUrl });
}
