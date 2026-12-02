// Auth for every /api/* request.
// The frontend sends the key as the x-api-key header (stored in the user's
// own browser localStorage, never in code). The key itself lives only in the
// Cloudflare env var API_KEY (wrangler pages secret put API_KEY).
// Never log the key. A missing/wrong key returns 401 JSON; the frontend
// then shows the key prompt again.
//
// Batch 1 (Rev 2): ONE narrow exemption — the cover-read route, so a plain
// <img> can load a signed cover URL without a header. The exemption matches
// only when ALL THREE hold (route + method + path structure):
//   1. method is GET,
//   2. path is exactly /api/covers/<one segment>,
//   3. that segment is exactly one server-generated cover key
//      (`covers%2F<timestamp>-<random>.<ext>` — see COVER_READ_RE below;
//      deliberately stricter than `^covers%2F[^/]+$`, which would also
//      match `covers%2F..%2F..%2Fx.jpg`).
// Everything else — including POST /api/covers/sign, GET /api/covers/sign,
// GET /api/covers/ (no segment), /api/coversXYZ, and malformed segments —
// still requires x-api-key. The cover handler itself verifies the HMAC
// signature, so even a middleware mistake cannot open unsigned access.
import { fail } from "./_lib.js";

// The segment must be exactly one server-generated cover key:
// `covers%2F<timestamp>-<random>.<ext>`. Deliberately stricter than the
// plan's literal `^covers%2F[^/]+$`: that pattern would also match
// `covers%2F..%2F..%2Fx.jpg` (an extra %2F is not a literal slash), which
// T02 requires to stay behind the x-api-key check (401). Key-shaped
// filenames can never contain another %2F, so this tightening only ever
// fails closed.
const COVER_READ_RE = /^\/api\/covers\/(covers%2F[0-9]+-[a-z0-9]+\.(?:jpg|png|webp|gif))$/i;

export async function onRequest(context) {
  const { request, env } = context;
  const expected = env.API_KEY;
  if (!expected) {
    return fail("服务器未配置 API_KEY，请在 Cloudflare 控制台设置 Pages secret API_KEY", 500);
  }
  // Narrow cover-read exemption: GET + single segment + covers%2F structure.
  // new URL().pathname keeps %2F encoded, so the single-segment test is
  // reliable (verified in local tests, T02).
  if (request.method === "GET") {
    const pathname = new URL(request.url).pathname;
    if (COVER_READ_RE.test(pathname)) return context.next();
  }
  const got = request.headers.get("x-api-key");
  // Constant-time-ish comparison to avoid leaking length via timing.
  if (!got || got.length !== expected.length) return fail("未授权：API 密钥不正确", 401);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return fail("未授权：API 密钥不正确", 401);
  return context.next();
}
