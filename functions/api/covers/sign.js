// POST /api/covers/sign { keys: [coverKey, ...] } — batch-issue short-lived
// signed cover URLs (fallback for any client that holds an unsigned URL).
// Requires x-api-key (enforced by _middleware.js; re-checked here in the
// handler so the endpoint never depends on "the middleware must have
// blocked it"). Each key must exist in R2 (COVERS.head) before it is
// signed. Max 50 keys per call. Returns { urls: { [key]: signedUrl } }.
// If COVER_SIGN_SECRET is not configured, returns 500.
import { ok, fail, signCoverUrl, readJsonBody, validateCoverKey } from "../_lib.js";

function apiKeyOk(request, env) {
  const got = request.headers.get("x-api-key");
  const expected = env.API_KEY;
  if (!got || !expected || got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export async function onRequestPost(context) {
  const { env, request } = context;
  // Defence in depth: never trust that the middleware ran.
  if (!apiKeyOk(request, env)) return fail("未授权：API 密钥不正确", 401);
  if (!env.COVER_SIGN_SECRET) return fail("服务器未配置 COVER_SIGN_SECRET", 500);
  const body = await readJsonBody(request, 256 * 1024);
  if (body && body.__error) return body.__error;
  const keys = body && Array.isArray(body.keys) ? body.keys : null;
  if (!keys || !keys.length) return fail("请提供要签名的封面 key");
  if (keys.length > 50) return fail("一次最多签名 50 个封面");
  const urls = {};
  const missing = [];
  for (const raw of keys) {
    const v = validateCoverKey(raw);
    if (!v.ok) { missing.push(String(raw)); continue; }
    const obj = await env.COVERS.head(v.key);
    if (!obj) { missing.push(v.key); continue; }
    const signed = await signCoverUrl(env, v.key);
    if (!signed) return fail("服务器未配置 COVER_SIGN_SECRET", 500);
    urls[v.key] = signed;
  }
  if (missing.length) return fail("以下封面不存在：" + missing.slice(0, 5).join("、"), 404);
  return ok({ urls });
}
