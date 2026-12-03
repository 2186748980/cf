// Batch 5 security tests — node:test, fake D1 + mocked R2, stubbed fetch.
// Covers the plan §3 security list: private-IP / localhost / non-HTTP
// rejection, malicious redirect, oversized response, non-image rejection,
// bad params, unauthorized requests, XSS-safe output, and the signed-cover
// 401/200 boundary. The SSRF unit matrix itself lives in the consolidated
// Batch 1 suite (batch1-unit.test.mjs, T13/T27); this file tests the same
// protections END-TO-END through the real handlers.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  makeEnv, getCtx, readJson, stubFetch, resp, putCover,
  PNG_BYTES, JPEG_BYTES, TEXT_BYTES, SECRET, API_KEY,
} from "./helpers.mjs";
import { onRequest as middleware } from "../functions/api/_middleware.js";
import { onRequestPost as uploadPost } from "../functions/api/upload-cover.js";
import { onRequestPost as signPost } from "../functions/api/covers/sign.js";
import { onRequestGet as coverGet } from "../functions/api/covers/[key].js";
import { onRequestPost as linksPost } from "../functions/api/links.js";
import { onRequestPost as importPost } from "../functions/api/import.js";
import { onRequestPost as fetchMetaPost } from "../functions/api/fetch-metadata.js";
import { signCoverUrl, verifyCoverSignature } from "../functions/api/_lib.js";

const BASE = "https://x.test";
const next = async () => new Response(JSON.stringify({ ok: true, next: true }), { status: 200 });

// ---- middleware: unauthorized requests --------------------------------------
test("SEC auth: missing/wrong x-api-key -> 401; correct key passes through", async () => {
  const env = makeEnv({ seed: false });
  const req = (headers) => new Request(`${BASE}/api/links`, { headers });
  const noKey = await middleware({ request: req({}), env, next });
  assert.equal(noKey.status, 401);
  const wrong = await middleware({ request: req({ "x-api-key": "nope" }), env, next });
  assert.equal(wrong.status, 401);
  const right = await middleware({ request: req({ "x-api-key": API_KEY }), env, next });
  assert.equal(right.status, 200);
  assert.equal((await readJson(right)).next, true);
});

test("SEC auth: no API_KEY configured -> 500, never an open pass-through", async () => {
  const env = makeEnv({ seed: false });
  env.API_KEY = "";
  const res = await middleware({
    request: new Request(`${BASE}/api/links`, { headers: { "x-api-key": "anything" } }),
    env,
    next,
  });
  assert.equal(res.status, 500);
});

test("SEC auth: cover-read exemption is exactly GET /api/covers/<one key segment>", async () => {
  const env = makeEnv({ seed: false });
  const probe = async (method, path) =>
    (await middleware({ request: new Request(`${BASE}${path}`, { method }), env, next })).status;
  // key-shaped segment passes the middleware (the cover handler still
  // demands a valid signature — the middleware only skips the API key)
  assert.equal(await probe("GET", "/api/covers/covers%2F1796000000000-abc123.jpg"), 200);
  // everything else still needs the key
  assert.equal(await probe("GET", "/api/covers/sign"), 401);
  assert.equal(await probe("POST", "/api/covers/covers%2F1796000000000-abc123.jpg"), 401);
  assert.equal(await probe("GET", "/api/covers/"), 401);
  assert.equal(await probe("GET", "/api/covers/covers%2F..%2F..%2Fx.jpg"), 401);
  assert.equal(await probe("GET", "/api/coversXYZ/abc"), 401);
  assert.equal(await probe("GET", "/api/covers/covers%2F1796000000000-abc123.exe"), 401);
});

test("SEC auth: /api/covers/sign re-checks the key in-handler (defence in depth)", async () => {
  const env = makeEnv({ seed: false });
  putCover(env, "covers/1796000000000-abc123.jpg", 100);
  const noKey = await signPost(getCtx(env, `${BASE}/api/covers/sign`, {
    method: "POST", body: { keys: ["covers/1796000000000-abc123.jpg"] },
  }));
  assert.equal(noKey.status, 401);
  const withKey = await signPost(getCtx(env, `${BASE}/api/covers/sign`, {
    method: "POST",
    headers: { "x-api-key": API_KEY },
    body: { keys: ["covers/1796000000000-abc123.jpg"] },
  }));
  assert.equal(withKey.status, 200);
  const data = await readJson(withKey);
  assert.match(data.urls["covers/1796000000000-abc123.jpg"], /sig=[0-9a-f]{64}$/);
  const missing = await signPost(getCtx(env, `${BASE}/api/covers/sign`, {
    method: "POST",
    headers: { "x-api-key": API_KEY },
    body: { keys: ["covers/1796000000000-notthere.jpg"] },
  }));
  assert.equal(missing.status, 404);
});

// ---- signed covers: 401 / 200 boundary ---------------------------------------
test("SEC cover: unsigned / expired / tampered / wrong-key requests -> 401; signed -> 200", async () => {
  const env = makeEnv({ seed: false });
  const key = "covers/1796000000000-abc123.jpg";
  putCover(env, key, 100, PNG_BYTES);
  const ctx = (url) => ({ env, params: { key: encodeURIComponent(key) }, request: new Request(url) });
  const unsigned = await coverGet(ctx(`${BASE}/api/covers/${encodeURIComponent(key)}`));
  assert.equal(unsigned.status, 401);
  const signed = await signCoverUrl(env, key);
  const okRes = await coverGet(ctx(`${BASE}${signed}`));
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("content-type"), "image/jpeg");
  assert.match(okRes.headers.get("cache-control") || "", /private/);
  const u = new URL(signed, BASE);
  const tampered = u.searchParams.get("sig").slice(0, -1) + "0";
  const bad = await coverGet(ctx(`${BASE}/api/covers/${encodeURIComponent(key)}?exp=${u.searchParams.get("exp")}&sig=${tampered}`));
  assert.equal(bad.status, 401);
  const expired = await coverGet(ctx(
    `${BASE}/api/covers/${encodeURIComponent(key)}?exp=${Math.floor(Date.now() / 1000) - 10}&sig=${u.searchParams.get("sig")}`
  ));
  assert.equal(expired.status, 401);
  // x-api-key alone does NOT open a cover (T02): the key header is ignored here
  const withApiKey = await coverGet({
    env,
    params: { key: encodeURIComponent(key) },
    request: new Request(`${BASE}/api/covers/${encodeURIComponent(key)}`, { headers: { "x-api-key": API_KEY } }),
  });
  assert.equal(withApiKey.status, 401);
  // missing object + valid signature -> 404, not 200
  const signedMissing = await signCoverUrl(env, "covers/1796000000000-nothere.jpg");
  const gone = await coverGet({
    env,
    params: { key: encodeURIComponent("covers/1796000000000-nothere.jpg") },
    request: new Request(`${BASE}${signedMissing}`),
  });
  assert.equal(gone.status, 404);
  // path traversal / double encoding -> 404
  const traversal = await coverGet({
    env,
    params: { key: "covers%2F..%2F..%2Fx.jpg" },
    request: new Request(`${BASE}/api/covers/covers%2F..%2F..%2Fx.jpg`),
  });
  assert.equal(traversal.status, 404);
});

test("SEC cover: no COVER_SIGN_SECRET configured -> signing null, covers 401", async () => {
  const env = makeEnv({ seed: false });
  delete env.COVER_SIGN_SECRET;
  assert.equal(await signCoverUrl(env, "covers/1796000000000-abc123.jpg"), null);
  putCover(env, "covers/1796000000000-abc123.jpg", 100, PNG_BYTES);
  const res = await coverGet({
    env,
    params: { key: encodeURIComponent("covers/1796000000000-abc123.jpg") },
    request: new Request(`${BASE}/api/covers/covers%2F1796000000000-abc123.jpg?exp=9999999999&sig=${"0".repeat(64)}`),
  });
  assert.equal(res.status, 401);
});

// ---- SSRF through the real handlers -------------------------------------------
test("SEC SSRF: fetch-metadata rejects private/localhost/non-HTTP targets end to end", async () => {
  const env = makeEnv({ seed: false });
  const bad = [
    "http://127.0.0.1/admin",
    "http://10.0.0.5/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/",
    "http://localhost:3000/",
    "ftp://example.com/x",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://2130706433/",
  ];
  for (const url of bad) {
    const data = await readJson(await fetchMetaPost(getCtx(env, `${BASE}/api/fetch-metadata`, {
      method: "POST", body: { url },
    })));
    assert.equal(data.ok, false, `${url} must be rejected`);
  }
});

test("SEC SSRF: malicious redirect chain to an internal address is refused", async () => {
  const restore = stubFetch(async (url) => {
    if (url === "https://example.com/page") {
      return resp(200, { "content-type": "text/html" },
        Buffer.from(`<html><head><meta property="og:title" content="T"><meta property="og:image" content="https://example.com/img.jpg"></head></html>`));
    }
    if (url === "https://example.com/img.jpg") return resp(302, { location: "http://169.254.169.254/secret" }, null);
    return resp(404, {}, null);
  });
  try {
    const env = makeEnv({ seed: false });
    const data = await readJson(await fetchMetaPost(getCtx(env, `${BASE}/api/fetch-metadata`, {
      method: "POST", body: { url: "https://example.com/page" },
    })));
    // title was scraped, but the cover redirect to 169.254 was refused:
    // no cover stored, no R2 object created.
    assert.equal(data.title, "T");
    assert.equal(data.coverKey, null);
    assert.equal(env._covers.size, 0);
  } finally {
    restore();
  }
});

test("SEC SSRF: oversized + non-image cover responses are refused, nothing stored", async () => {
  const restore = stubFetch(async (url) => {
    if (url === "https://example.com/big.jpg") return resp(200, { "content-length": String(6 * 1024 * 1024) }, null);
    if (url === "https://example.com/notimage.jpg") {
      return resp(200, { "content-type": "image/jpeg" }, TEXT_BYTES);
    }
    if (url === "https://example.com/html.jpg") {
      return resp(200, { "content-type": "text/html" }, Buffer.from("<html></html>"));
    }
    return resp(404, {}, null);
  });
  try {
    const env = makeEnv({ seed: false });
    for (const imageUrl of ["https://example.com/big.jpg", "https://example.com/notimage.jpg", "https://example.com/html.jpg"]) {
      const data = await readJson(await uploadPost(getCtx(env, `${BASE}/api/upload-cover`, {
        method: "POST", body: { imageUrl },
      })));
      assert.equal(data.ok, false, imageUrl);
    }
    assert.equal(env._covers.size, 0);
  } finally {
    restore();
  }
});

test("SEC upload-cover: dataUrl magic mismatch / oversize / bad format rejected before R2", async () => {
  const env = makeEnv({ seed: false });
  const b64 = (bytes) => Buffer.from(bytes).toString("base64");
  const cases = [
    { dataUrl: `data:image/png;base64,${b64(JPEG_BYTES)}`, why: "declared png, actual jpeg" },
    { dataUrl: `data:image/png;base64,${b64(TEXT_BYTES)}`, why: "not an image at all" },
    { dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", why: "svg not accepted" },
    { dataUrl: "data:text/plain;base64,aGVsbG8=", why: "text not accepted" },
  ];
  for (const { dataUrl, why } of cases) {
    const data = await readJson(await uploadPost(getCtx(env, `${BASE}/api/upload-cover`, {
      method: "POST", body: { dataUrl },
    })));
    assert.equal(data.ok, false, why);
  }
  // declared size over 5 MB (computed before decoding) -> rejected
  const hugeB64 = "A".repeat(Math.ceil((5 * 1024 * 1024 + 1) * 4 / 3));
  const huge = await readJson(await uploadPost(getCtx(env, `${BASE}/api/upload-cover`, {
    method: "POST", body: { dataUrl: `data:image/png;base64,${hugeB64}` },
  })));
  assert.equal(huge.ok, false);
  assert.equal(env._covers.size, 0);
  // a genuine small PNG succeeds and returns a signed URL
  const good = await readJson(await uploadPost(getCtx(env, `${BASE}/api/upload-cover`, {
    method: "POST",
    body: { dataUrl: `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}` },
  })));
  assert.equal(good.ok, true);
  assert.match(good.coverUrl, /sig=[0-9a-f]{64}$/);
  assert.equal(env._covers.size, 1);
});

// ---- XSS-safe output ------------------------------------------------------------
test("SEC XSS: a coverUrl carrying onerror can never be stored; stored covers render as signed URLs only", async () => {
  const env = makeEnv({ seed: false });
  const payloads = [
    `https://example.com/a.jpg" onerror="alert(1)`,
    `javascript:alert(1)`,
    `https://example.com/a.jpg' onerror='alert(1)`,
    `/api/covers/covers%2F1796000000000-abc123.jpg" onerror="alert(1)`,
  ];
  for (const coverUrl of payloads) {
    const data = await readJson(await linksPost(getCtx(env, `${BASE}/api/links`, {
      method: "POST", body: { url: "https://example.com/xss-" + Math.random(), tags: ["中出"], coverUrl },
    })));
    assert.equal(data.ok, false, coverUrl);
  }
  // Even a stored title containing markup is returned as data, never executed:
  // the API returns JSON (content-type application/json, nosniff) — assert that.
  const res = await linksPost(getCtx(env, `${BASE}/api/links`, {
    method: "POST",
    body: { url: "https://example.com/markup", title: `<img src=x onerror=alert(1)>`, tags: ["中出"] },
  }));
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const data = await readJson(res);
  assert.equal(data.link.title, `<img src=x onerror=alert(1)>`);
});

// ---- bad params / oversized bodies ------------------------------------------------
test("SEC import: oversized body (> 10 MB declared) -> 413 before parsing", async () => {
  const env = makeEnv({ seed: false });
  const body = JSON.stringify({ mode: "merge", links: [] });
  const req = new Request(`${BASE}/api/import`, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(11 * 1024 * 1024) },
    body,
  });
  const res = await importPost({ env, request: req });
  assert.equal(res.status, 413);
});

test("SEC import: malformed JSON -> 400; missing links array -> 400; future version -> 400", async () => {
  const env = makeEnv({ seed: false });
  const malformed = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: "{not json",
  })));
  assert.equal(malformed.ok, false);
  const noLinks = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge" },
  })));
  assert.equal(noLinks.ok, false);
  const future = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", version: 99, links: [] },
  })));
  assert.equal(future.ok, false);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM links").get().n, 0);
});

test("SEC signing: secret rotation invalidates old signatures (no stale access)", async () => {
  const env = makeEnv({ seed: false });
  const key = "covers/1796000000000-abc123.jpg";
  const signed = await signCoverUrl(env, key);
  const u = new URL(signed, BASE);
  assert.equal(
    await verifyCoverSignature({ COVER_SIGN_SECRET: SECRET }, key, u.searchParams.get("exp"), u.searchParams.get("sig")),
    true
  );
  assert.equal(
    await verifyCoverSignature({ COVER_SIGN_SECRET: "a-different-test-secret" }, key, u.searchParams.get("exp"), u.searchParams.get("sig")),
    false
  );
});
