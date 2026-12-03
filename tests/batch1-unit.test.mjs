// Batch 1 unit tests (Node built-in runner, no network, no production).
// Covers: T13, T16 (magic), T27, T28, T14/T15 (stubbed fetch), T03/T26
// (sign/verify incl. expiry + rotation), T02-middleware regex shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validatePublicUrl, extractRawHost, parseIPv4Strict, parseIPv6,
  isPrivateOrReservedIp, checkImageMagic, validateCoverKey,
  validateCoverKeyPath, fetchWithSafeRedirects,
} from "../functions/api/_url.js";
import { signCoverUrl, verifyCoverSignature } from "../functions/api/_lib.js";

const ENV = { COVER_SIGN_SECRET: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh4" };

// ---- T13: SSRF reject matrix (both layers) ----
const REJECT = [
  "http://127.0.0.1/", "http://10.0.0.5/", "http://192.168.1.1/",
  "http://169.254.169.254/", "http://[::1]/", "http://[::ffff:192.168.0.1]/",
  "http://[::ffff:c0a8:1]/", "http://[0:0:0:0:0:0:0:1]/",
  "http://0177.0.0.1/", "http://0x7f000001/", "http://2130706433/",
  "http://127.1/", "http://%31%32%37.0.0.1/", "http://192.31.196.1/",
  "http://192.88.99.1/", "http://[2001:db8::1]/", "http://[2002:7f00:1::1]/",
  "http://localhost:3000/", "http://example.local/", "ftp://example.com/x",
  "http://user:pass@example.com/", "http://example.com:8080/",
  "http://0.0.0.0/", "http://192.0.2.1/", "http://198.51.100.1/",
  "http://203.0.113.1/", "http://198.18.0.1/", "http://224.0.0.1/",
  "http://[fe80::1]/", "http://[fc00::1]/", "http://[ff02::1]/",
  "http://[::]/", "http://[64:ff9b::a9fe:a9fe]/", // NAT64 -> 169.254.169.254
  "http://[2001::1]/", "http://[2001:2::1]/", "http://[2001:db8::1]/",
  "http://[3fff::1]/", "http://[5f00::1]/", "http://[100::1]/",
  "http://[2620:4f:8000::1]/", "http://127.0.0.1./",
  "http://example.com@127.0.0.1/", "http://192.168.0.1:443.evil.com/",
];
for (const u of REJECT) {
  test(`T13 reject ${u}`, () => {
    const r = validatePublicUrl(u);
    assert.equal(r.ok, false, `${u} should be rejected, got ${JSON.stringify(r)}`);
  });
}
const ALLOW = [
  "https://example.com/", "https://example.com:443/x", "http://example.com:80/x",
  "https://www.pornhub.com/view_video.php?viewkey=abc",
  "https://thumb-cdn77.xvideos-cdn.com/x.jpg",
  "https://8.8.8.8/", "https://1.1.1.1/x", "https://example.com./",
  "https://[2001:4860:4860::8888]/", "https://[64:ff9b::808:808]/", // NAT64 -> 8.8.8.8
];
for (const u of ALLOW) {
  test(`T13 allow ${u}`, () => {
    const r = validatePublicUrl(u);
    assert.equal(r.ok, true, `${u} should be allowed, got ${JSON.stringify(r)}`);
  });
}

// ---- T27: raw-host checks happen before new URL() normalisation ----
test("T27 extractRawHost keeps the original spelling", () => {
  assert.equal(extractRawHost("http://0x7f000001/"), "0x7f000001");
  assert.equal(extractRawHost("http://0177.0.0.1/"), "0177.0.0.1");
  assert.equal(extractRawHost("http://%31%32%37.0.0.1/"), "%31%32%37.0.0.1");
  assert.equal(extractRawHost("http://user:pass@example.com:8080/x"), "example.com");
  assert.equal(extractRawHost("http://[::ffff:c0a8:1]/"), "[::ffff:c0a8:1]");
  // WHATWG URL would normalise all of these to 127.0.0.1 — prove it, so the
  // A-layer check is load-bearing:
  assert.equal(new URL("http://0x7f000001/").hostname, "127.0.0.1");
  assert.equal(new URL("http://0177.0.0.1/").hostname, "127.0.0.1");
  assert.equal(new URL("http://127.1/").hostname, "127.0.0.1");
  assert.equal(new URL("http://2130706433/").hostname, "127.0.0.1");
  assert.equal(new URL("http://[::ffff:192.168.0.1]/").hostname, "[::ffff:c0a8:1]");
});
test("T27 parseIPv4Strict rejects non-standard forms", () => {
  assert.deepEqual(parseIPv4Strict("0177.0.0.1"), { invalid: true });
  assert.deepEqual(parseIPv4Strict("0x7f000001"), { invalid: true });
  assert.deepEqual(parseIPv4Strict("127.1"), { invalid: true });
  assert.deepEqual(parseIPv4Strict("2130706433"), { invalid: true });
  assert.deepEqual(parseIPv4Strict("1.2.3.256"), { invalid: true });
  assert.deepEqual(parseIPv4Strict("01.2.3.4"), { invalid: true });
  assert.deepEqual(parseIPv4Strict("127.0.0.1"), { parts: [127, 0, 0, 1] });
  assert.deepEqual(parseIPv4Strict("0.0.0.0"), { parts: [0, 0, 0, 0] });
  assert.equal(parseIPv4Strict("example.com").notIp, true);
});

// ---- T28: cover-key path validation ----
test("T28 validateCoverKeyPath", () => {
  const good = validateCoverKeyPath("/api/covers/covers%2F1796000000000-abc123.jpg");
  assert.equal(good.ok, true);
  assert.equal(good.key, "covers/1796000000000-abc123.jpg");
  const bad = [
    "/api/covers/covers%252F1796000000000-abc123.jpg", // double encoding
    "/api/covers/covers%2F..%2F..%2Fx.jpg",
    "/api/covers/covers%2F%2e%2e%2fx.jpg",
    "/api/covers/covers%2F1796000000000-abc123.jpg/extra",
    "/api/covers/covers%2F1796000000000-abc123.jpg/",
    "/api/covers/covers%2F1796000000000-abc123.exe",
    "/api/covers/covers%2F1796000000000-abc123.jpg?x=1",
    "/api/covers/covers%2F1796000000000-abc123.jpg#frag",
    "/api/covers/other%2F1796000000000-abc123.jpg",
    "https://example.com/api/covers/covers%2F1796000000000-abc123.jpg",
    "/api/covers/covers%2F1796000000000-ABC123.jpg", // uppercase random part
  ];
  for (const p of bad) {
    assert.equal(validateCoverKeyPath(p).ok, false, `${p} should be rejected`);
  }
  // bare-key form used by covers/[key].js
  assert.equal(validateCoverKey("covers%2F1796000000000-abc123.jpg").ok, true);
  assert.equal(validateCoverKey("covers/1796000000000-abc123.jpg").ok, true);
  assert.equal(validateCoverKey("covers%2F..%2Fetc.jpg").ok, false);
  assert.equal(validateCoverKey("%").ok, false); // decodeURIComponent throws
});

// ---- T16: magic bytes ----
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(20)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBP"), Buffer.alloc(10)]);
test("T16 magic bytes", () => {
  assert.deepEqual(checkImageMagic(PNG), { ok: true, format: "png" });
  assert.deepEqual(checkImageMagic(JPEG), { ok: true, format: "jpeg" });
  assert.deepEqual(checkImageMagic(GIF), { ok: true, format: "gif" });
  assert.deepEqual(checkImageMagic(WEBP), { ok: true, format: "webp" });
  assert.equal(checkImageMagic(Buffer.from("hello world, not an image")).ok, false);
  assert.equal(checkImageMagic(new Uint8Array(0)).ok, false);
});

// ---- T03/T26/T05: signing ----
test("T03/T26 sign + verify, tamper, expiry, rotation", async () => {
  const key = "covers/1796000000000-abc123.jpg";
  const url = await signCoverUrl(ENV, key);
  assert.match(url, /^\/api\/covers\/covers%2F1796000000000-abc123\.jpg\?exp=\d+&sig=[0-9a-f]{64}$/);
  const u = new URL(url, "https://x.test");
  assert.equal(await verifyCoverSignature(ENV, key, u.searchParams.get("exp"), u.searchParams.get("sig")), true);
  // tampered sig
  const bad = u.searchParams.get("sig").slice(0, -1) + (u.searchParams.get("sig").endsWith("0") ? "1" : "0");
  assert.equal(await verifyCoverSignature(ENV, key, u.searchParams.get("exp"), bad), false);
  // expired
  assert.equal(await verifyCoverSignature(ENV, key, String(Math.floor(Date.now() / 1000) - 10), u.searchParams.get("sig")), false);
  // exp too far in the future is refused at verify time
  assert.equal(await verifyCoverSignature(ENV, key, String(Math.floor(Date.now() / 1000) + 48 * 3600), u.searchParams.get("sig")), false);
  // wrong key
  assert.equal(await verifyCoverSignature(ENV, "covers/1796000000000-other.jpg", u.searchParams.get("exp"), u.searchParams.get("sig")), false);
  // rotation: a different secret invalidates old signatures (T05)
  assert.equal(await verifyCoverSignature({ COVER_SIGN_SECRET: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }, key, u.searchParams.get("exp"), u.searchParams.get("sig")), false);
  // no secret configured: sign null, verify false
  assert.equal(await signCoverUrl({}, key), null);
  assert.equal(await verifyCoverSignature({}, key, u.searchParams.get("exp"), u.searchParams.get("sig")), false);
});

// ---- T14/T15: redirect loop + size caps with stubbed fetch ----
function stubFetch(handler) {
  const prev = globalThis.fetch;
  globalThis.fetch = handler;
  return () => { globalThis.fetch = prev; };
}
function resp(status, headers, bodyBytes) {
  const body = bodyBytes == null ? null : new Blob([bodyBytes]).stream();
  return new Response(body, { status, headers });
}
test("T14 redirect to private is rejected, redirect to public image works", async () => {
  const restore = stubFetch(async (url) => {
    if (url === "https://example.com/a.jpg") return resp(302, { location: "http://127.0.0.1/evil.jpg" }, null);
    if (url === "https://example.com/b.jpg") return resp(302, { location: "https://cdn.example.com/b.jpg" }, null);
    if (url === "https://cdn.example.com/b.jpg") return resp(200, { "content-type": "image/jpeg" }, JPEG);
    if (url === "https://example.com/loop.jpg") return resp(302, { location: "https://example.com/loop.jpg" }, null);
    return resp(404, {}, null);
  });
  try {
    const r1 = await fetchWithSafeRedirects("https://example.com/a.jpg", { maxBytes: 5 * 1024 * 1024 });
    assert.equal(r1.ok, false);
    const r2 = await fetchWithSafeRedirects("https://example.com/b.jpg", { maxBytes: 5 * 1024 * 1024 });
    assert.equal(r2.ok, true);
    assert.equal(r2.status, 200);
    const r3 = await fetchWithSafeRedirects("https://example.com/loop.jpg", { maxBytes: 1024 });
    assert.equal(r3.ok, false);
    assert.match(r3.reason, /重定向次数过多/);
  } finally { restore(); }
});
test("T15 oversized responses are refused without reading the whole body", async () => {
  const restore = stubFetch(async (url) => {
    if (url === "https://example.com/big.jpg") return resp(200, { "content-length": String(6 * 1024 * 1024) }, null);
    if (url === "https://example.com/stream.jpg") {
      // lies about length, actually streams > 5 MB
      const big = new Uint8Array(6 * 1024 * 1024).fill(7);
      return resp(200, { "content-length": "100" }, big);
    }
    if (url === "https://example.com/big.html") {
      const big = new Uint8Array(3 * 1024 * 1024).fill(65);
      return resp(200, { "content-type": "text/html" }, big);
    }
    return resp(404, {}, null);
  });
  try {
    const r1 = await fetchWithSafeRedirects("https://example.com/big.jpg", { maxBytes: 5 * 1024 * 1024 });
    assert.equal(r1.ok, false);
    const r2 = await fetchWithSafeRedirects("https://example.com/stream.jpg", { maxBytes: 5 * 1024 * 1024 });
    assert.equal(r2.ok, false);
    const r3 = await fetchWithSafeRedirects("https://example.com/big.html", { maxBytes: 2 * 1024 * 1024 });
    assert.equal(r3.ok, false);
  } finally { restore(); }
});

// ---- T02: middleware exemption regex shape ----
test("T02 middleware regex (mirrors _middleware.js)", () => {
  const RE = /^\/api\/covers\/(covers%2F[0-9]+-[a-z0-9]+\.(?:jpg|png|webp|gif))$/i;
  assert.equal(RE.test("/api/covers/covers%2F1796000000000-abc123.jpg"), true);
  assert.equal(RE.test("/api/covers/covers%2f1796000000000-abc123.JPG"), true);
  assert.equal(RE.test("/api/covers/sign"), false);
  assert.equal(RE.test("/api/covers/"), false);
  assert.equal(RE.test("/api/covers/covers%2F..%2F..%2Fx.jpg"), false);
  assert.equal(RE.test("/api/coversXYZ/abc"), false);
  assert.equal(RE.test("/api/covers/covers%2F1796000000000-abc123.jpg?exp=1&sig=2"), false); // pathname has no query
});
