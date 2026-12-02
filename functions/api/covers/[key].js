// GET /api/covers/:key — serve a cover from R2.
// Batch 1 (P1-01): the request must carry a valid short-lived HMAC
// signature (?exp=&sig=) issued by the server. The x-api-key header is NOT
// an accepted credential here (T02). Missing / wrong / expired signature
// returns 401. The key path is validated after decoding + normalisation
// (validateCoverKey); illegal encodings return 404 (Batch 0 R2-02).
// Cache: private, max-age=43200 (aligned with the 12 h signature), never
// immutable — a cached copy must re-validate once the signature expires.
// Honest boundary: a browser-private cache may still show an image until
// max-age is reached after the signature expires; expiry only guarantees
// that NEW unauthorised requests cannot fetch the image.
import { fail, verifyCoverSignature, validateCoverKey } from "../_lib.js";

export async function onRequestGet(context) {
  const rawKey = context.params.key || "";
  const v = validateCoverKey(rawKey);
  if (!v.ok) return fail("封面不存在", 404);
  const key = v.key;
  const u = new URL(context.request.url);
  const okSig = await verifyCoverSignature(context.env, key, u.searchParams.get("exp"), u.searchParams.get("sig"));
  if (!okSig) return fail("未授权：封面链接签名无效或已过期", 401);
  const obj = await context.env.COVERS.get(key);
  if (!obj) return fail("封面不存在", 404);
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType || "image/jpeg",
      "cache-control": "private, max-age=43200",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "referrer-policy": "no-referrer",
    },
  });
}
