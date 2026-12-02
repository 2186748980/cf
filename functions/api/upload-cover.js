// POST /api/upload-cover { dataUrl } or { imageUrl }
// dataUrl is a browser-shrunk JPEG data URL (max 640 px wide, quality 0.82),
// produced by shrinkImage() in public/app.js. The server never resizes.
// imageUrl is a manually pasted cover image URL, fetched server-side with
// the same public-URL validation as og images (see _lib.js).
// Stores to R2 and returns { ok, coverKey, coverUrl }.
import { ok, fail, downloadCoverToR2 } from "./_lib.js";

export async function onRequestPost(context) {
  const body = await context.request.json().catch(() => null);
  if (body && body.imageUrl) {
    const d = await downloadCoverToR2(context.env, body.imageUrl, null);
    if (!d.ok) return fail("封面图片下载失败：" + d.reason);
    return ok({ coverKey: d.coverKey, coverUrl: d.coverUrl });
  }
  const dataUrl = body && body.dataUrl;
  if (!dataUrl || typeof dataUrl !== "string") return fail("没有收到图片");
  const m = dataUrl.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return fail("图片格式不支持，只接受 JPEG / PNG / WebP / GIF");
  const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
  if (bytes.byteLength === 0 || bytes.byteLength > 5 * 1024 * 1024) return fail("图片过大（上限 5 MB），请换一张");
  const ext = m[1].split("/")[1].replace("jpeg", "jpg");
  const key = `covers/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await context.env.COVERS.put(key, bytes, { httpMetadata: { contentType: m[1] } });
  return ok({ coverKey: key, coverUrl: `/api/covers/${encodeURIComponent(key)}` });
}
