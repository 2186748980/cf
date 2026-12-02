// POST /api/upload-cover { dataUrl } or { imageUrl }
// dataUrl is a browser-shrunk JPEG data URL (max 640 px wide, quality 0.82),
// produced by shrinkImage() in public/app.js. The server never resizes.
// imageUrl is a manually pasted cover image URL, fetched server-side with
// the same public-URL validation as og images (see _lib.js).
// Stores to R2 and returns { ok, coverKey, coverUrl } — coverUrl is a
// 12 h signed URL (Batch 1).
// Batch 1: streaming 7 MB body limit, decoded size computed before atob,
// magic-bytes check decides the stored extension / content type.
import { ok, fail, downloadCoverToR2, readJsonBody, checkImageMagic, signCoverUrl } from "./_lib.js";

function base64DecodedSize(b64) {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

export async function onRequestPost(context) {
  const body = await readJsonBody(context.request, 7 * 1024 * 1024);
  if (body && body.__error) return body.__error;
  if (body && body.imageUrl) {
    const d = await downloadCoverToR2(context.env, body.imageUrl, null);
    if (!d.ok) return fail("封面图片下载失败：" + d.reason);
    const signed = await signCoverUrl(context.env, d.coverKey);
    if (!signed) return fail("服务器未配置 COVER_SIGN_SECRET", 500);
    return ok({ coverKey: d.coverKey, coverUrl: signed });
  }
  const dataUrl = body && body.dataUrl;
  if (!dataUrl || typeof dataUrl !== "string") return fail("没有收到图片");
  const m = dataUrl.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return fail("图片格式不支持，只接受 JPEG / PNG / WebP / GIF");
  if (base64DecodedSize(m[2]) > 5 * 1024 * 1024) return fail("图片过大（上限 5 MB），请换一张");
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes.byteLength === 0) return fail("图片为空");
  const magic = checkImageMagic(bytes);
  if (!magic.ok) return fail("图片内容不是支持的图片格式");
  const declared = m[1].split("/")[1].replace("jpeg", "jpg");
  const actual = magic.format === "jpeg" ? "jpg" : magic.format;
  if (actual !== declared) return fail("图片声明格式与实际内容不符");
  const ext = actual;
  const contentType = `image/${magic.format === "jpg" ? "jpeg" : magic.format}`;
  const key = `covers/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await context.env.COVERS.put(key, bytes, { httpMetadata: { contentType } });
  const signed = await signCoverUrl(context.env, key);
  if (!signed) return fail("服务器未配置 COVER_SIGN_SECRET", 500);
  return ok({ coverKey: key, coverUrl: signed });
}
