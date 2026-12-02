// GET /api/covers/:key — serve a cover from R2.
// :key is URL-encoded (covers%2F...); decode before lookup.
// Public read is intentional: covers are only reachable if you know the
// random key, and the whole site is behind the API-key / Access gate.
// (The cover URL itself is not secret; do not rely on it for privacy.)
import { fail } from "../_lib.js";

export async function onRequestGet(context) {
  const key = decodeURIComponent(context.params.key || "");
  if (!key.startsWith("covers/") || key.includes("..")) return fail("封面不存在", 404);
  const obj = await context.env.COVERS.get(key);
  if (!obj) return fail("封面不存在", 404);
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType || "image/jpeg",
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}
