// Auth for every /api/* request.
// The frontend sends the key as the x-api-key header (stored in the user's
// own browser localStorage, never in code). The key itself lives only in the
// Cloudflare env var API_KEY (wrangler pages secret put API_KEY).
// Never log the key. A missing/wrong key returns 401 JSON; the frontend
// then shows the key prompt again.
import { fail } from "./_lib.js";

export async function onRequest(context) {
  const { request, env } = context;
  const expected = env.API_KEY;
  if (!expected) {
    return fail("服务器未配置 API_KEY，请在 Cloudflare 控制台设置 Pages secret API_KEY", 500);
  }
  const got = request.headers.get("x-api-key");
  // Constant-time-ish comparison to avoid leaking length via timing.
  if (!got || got.length !== expected.length) return fail("未授权：API 密钥不正确", 401);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return fail("未授权：API 密钥不正确", 401);
  return context.next();
}
