// Batch 1 integration tests against local `wrangler pages dev --local`.
// Synthetic data only. NEVER run against production.
// Usage: node tests/integration/batch1-live.mjs   (server must be up on 127.0.0.1:8788)
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";

const BASE = "http://127.0.0.1:8789";
const devVars = readFileSync(new URL("../../.dev.vars", import.meta.url), "utf8");
const KEY = devVars.match(/^API_KEY=(.*)$/m)[1].trim();
const SECRET = devVars.match(/^COVER_SIGN_SECRET=(.*)$/m)[1].trim();

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name} ${extra}`); }
}
function eq(name, a, b) { check(name, a === b, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }

async function api(path, { method = "GET", body = undefined, key = KEY, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}), ...headers },
    body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, data, text };
}
// Raw HTTP request (lets us lie about Content-Length).
function rawRequest(path, { method = "POST", body = "", contentLength = null, key = KEY } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(key ? { "x-api-key": key } : {}),
        "content-length": contentLength != null ? String(contentLength) : Buffer.byteLength(body),
      },
    }, (res) => {
      let t = "";
      res.on("data", (c) => { t += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: t }));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const pngDataUrl = `data:image/png;base64,${PNG_1X1}`;

function makeLink(i, { tags = ["中出"], title = null, chinese = false, cover = false, createdAt = null } = {}) {
  const t = title || (chinese ? `中文测试标题 ${i} 国语` : `测试链接 ${i}`);
  const l = {
    url: `https://example.com/batch1-test/${i}`,
    title: t, tags, rating: (i % 5) + 1, note: `note ${i}`,
    favorite: i % 3 === 0, watchLater: false, seen: false,
    seenAt: null, createdAt: createdAt || new Date(Date.now() - i * 1000).toISOString(),
    coverBlobKey: null, coverUrl: null, coverFetchUrl: null,
  };
  if (cover) l.coverData = pngDataUrl;
  return l;
}
function seed26() {
  const links = [];
  for (let i = 1; i <= 26; i++) {
    const tags = ["中出"];
    let chinese = false;
    if (i <= 7) tags.push("素人");
    if (i <= 3) { tags.push("中文对白"); chinese = true; }
    links.push(makeLink(i, { tags, chinese, cover: i <= 3 }));
  }
  return links;
}
async function replaceWith(links, extra = {}) {
  const r = await api("/api/import", { method: "POST", body: { mode: "replace", links, confirmed: true, ...extra } });
  return r;
}
async function count() {
  // /api/links caps at LIMIT 500, so count via export (true total).
  const r = await api("/api/export");
  return r.data ? r.data.links.length : -1;
}
async function exportLinks() {
  const r = await api("/api/export");
  return r.data ? r.data.links : [];
}

console.log("== P0 reset ==");
{
  const r = await replaceWith([]);
  eq("P0 replace empty ok", r.status, 200);
  eq("P0 count 0", await count(), 0);
}

console.log("== P1 covers/auth (T01-T05, T20, T25, T26) ==");
let coverKey, signedCover;
{
  const seed = seed26();
  const r = await api("/api/import", { method: "POST", body: { mode: "merge", links: seed } });
  eq("P1 seed imported 26", r.data?.imported, 26);
  eq("P1 seed atomic true", r.data?.atomic, true);
  eq("P1 seed batches 1", r.data?.batches, 1);
  const list = await api("/api/links");
  eq("P1 list 26", list.data?.count, 26);
  const withCover = list.data.links.find((l) => l.coverBlobKey);
  check("P1 list cover is signed URL", /^\/api\/covers\/covers%2F[^?]+\?exp=\d+&sig=[0-9a-f]{64}$/.test(withCover.cover || ""));
  check("P1 list coverUrl field stays unsigned", withCover.coverUrl === `/api/covers/${encodeURIComponent(withCover.coverBlobKey)}`);
  signedCover = withCover.cover;
  coverKey = withCover.coverBlobKey;
  const unsigned = `/api/covers/${encodeURIComponent(coverKey)}`;

  // T01: no signature -> 401
  const t01 = await api(unsigned, { key: null });
  eq("T01 unsigned cover 401", t01.status, 401);
  // T01: signed, no key -> 200
  const t01b = await api(signedCover, { key: null });
  eq("T01 signed cover 200 without key", t01b.status, 200);
  check("T01 signed cover is an image", (t01b.headers.get("content-type") || "").startsWith("image/"));
  // T25: cache headers
  eq("T25 cache-control private 12h", t01b.headers.get("cache-control"), "private, max-age=43200");
  check("T25 no immutable", !(t01b.headers.get("cache-control") || "").includes("immutable"));
  check("T25 nosniff", t01b.headers.get("x-content-type-options") === "nosniff");
  check("T25 cover CSP sandbox", (t01b.headers.get("content-security-policy") || "") === "default-src 'none'; sandbox");
  check("T25 no cf-cache HIT (local: header absent)", t01b.headers.get("cf-cache-status") !== "HIT");
  // T02: key header but no signature -> 401
  const t02a = await api(unsigned, { key: KEY });
  eq("T02 key header but no signature 401", t02a.status, 401);
  // T02: GET /api/covers/sign (no key) -> 401
  eq("T02 GET sign no key 401", (await api("/api/covers/sign", { key: null })).status, 401);
  // T02: GET /api/covers/ (no segment) -> 401
  eq("T02 GET covers/ no key 401", (await api("/api/covers/", { key: null })).status, 401);
  // T02: illegal structure -> 401 (middleware does not exempt)
  eq("T02 traversal segment 401", (await api("/api/covers/covers%2F..%2F..%2Fx.jpg", { key: null })).status, 401);
  // T02: near-prefix route -> middleware still requires the key (401)
  const t02e = await api("/api/coversXYZ/abc", { key: null });
  check("T02 coversXYZ 401", t02e.status === 401, `got ${t02e.status}`);
  // T02: bad filename shape -> 401 (not exempted)
  eq("T02 bad filename shape 401", (await api("/api/covers/covers%2Fnot-a-key.txt", { key: null })).status, 401);

  // T03: sign endpoint
  const t03a = await api("/api/covers/sign", { method: "POST", body: { keys: [coverKey] }, key: null });
  eq("T03 sign without key 401", t03a.status, 401);
  const t03b = await api("/api/covers/sign", { method: "POST", body: { keys: [coverKey] } });
  eq("T03 sign with key 200", t03b.status, 200);
  const issued = t03b.data?.urls?.[coverKey];
  check("T03 issued URL is signed", typeof issued === "string" && issued.includes("sig="));
  eq("T03 issued URL loads 200", (await api(issued, { key: null })).status, 200);
  // tampered sig -> 401
  const tampered = issued.replace(/sig=[0-9a-f]/, (m) => m.slice(0, -1) + (m.endsWith("0") ? "1" : "0"));
  eq("T03 tampered sig 401", (await api(tampered, { key: null })).status, 401);
  // expired: craft with the test secret (local only)
  const expPast = Math.floor(Date.now() / 1000) - 60;
  const sigPast = createHmac("sha256", Buffer.from(SECRET, "base64url")).update(`v1|${coverKey}|${expPast}`).digest("hex");
  eq("T03/T26 expired sig 401", (await api(`${unsigned}?exp=${expPast}&sig=${sigPast}`, { key: null })).status, 401);
  // sign of a nonexistent key -> 404
  eq("T03 sign missing key 404", (await api("/api/covers/sign", { method: "POST", body: { keys: ["covers/1-abc.jpg"] } })).status, 404);
  // sign > 50 keys -> 400
  const many = Array.from({ length: 51 }, (_, i) => `covers/${i}-abc.jpg`);
  eq("T03 sign 51 keys 400", (await api("/api/covers/sign", { method: "POST", body: { keys: many } })).status, 400);

  // T04: detail + random covers signed (random may return a coverless
  // link; retry until one with a cover shows up)
  const det = await api("/api/links/1");
  check("T04 detail cover signed", /^\/api\/covers\/.*sig=/.test(det.data?.link?.cover || ""));
  let rndCover = null;
  for (let i = 0; i < 15 && !rndCover; i++) {
    const rnd = await api("/api/random");
    if (rnd.data?.link?.cover) rndCover = rnd.data.link.cover;
  }
  check("T04 random cover signed", typeof rndCover === "string" && rndCover.includes("sig="), `got ${rndCover}`);

  // T20: headers by response type.
  // NOTE: `wrangler pages dev` does NOT apply public/_headers locally
  // (the rule parses — "Parsed 1 valid header rule" — but responses
  // carry the dev server's own defaults). Static CSP / frame-ancestors
  // are therefore checked LIVE after deploy, not here.
  const home = await api("/", { key: null });
  const csp = home.headers.get("content-security-policy") || "";
  if (csp) {
    check("T20 static CSP has frame-ancestors none", csp.includes("frame-ancestors 'none'"));
    check("T20 static CSP img-src self", csp.includes("img-src 'self' data: blob:"));
  } else {
    console.log("  NOTE T20 static CSP not applied by local wrangler dev — verify live post-deploy");
  }
  check("T20 static nosniff", home.headers.get("x-content-type-options") === "nosniff");
  const jsonRes = await api("/api/links");
  check("T20 JSON nosniff", jsonRes.headers.get("x-content-type-options") === "nosniff");
  check("T20 JSON no-store", jsonRes.headers.get("cache-control") === "no-store");
  check("T20 JSON has no CSP", !jsonRes.headers.get("content-security-policy"));
  check("T20 JSON has no frame-ancestors", !(jsonRes.headers.get("content-security-policy") || "").includes("frame-ancestors"));
}

console.log("== P2 import (T06-T12, T31) ==");
{
  // T06: merge 3 new + 1 existing + 1 coverData
  const batch = [makeLink(101), makeLink(102), makeLink(103, { cover: true }), makeLink(1)];
  const r06 = await api("/api/import", { method: "POST", body: { mode: "merge", links: batch } });
  eq("T06 imported 3", r06.data?.imported, 3);
  eq("T06 skipped 1", r06.data?.skipped, 1);
  eq("T06 count 29", await count(), 29);

  // T31: duplicate URL inside backup (2nd written with trailing slash)
  const dup = [makeLink(201, { tags: ["中出"] }), { ...makeLink(201, { tags: ["素人"] }), url: "https://example.com/batch1-test/201/" }];
  const r31 = await api("/api/import", { method: "POST", body: { mode: "merge", links: dup } });
  eq("T31 merge dup imported 1", r31.data?.imported, 1);
  eq("T31 merge dup skipped 1", r31.data?.skipped, 1);
  const r31b = await replaceWith([makeLink(301), { ...makeLink(301), url: "https://example.com/batch1-test/301/" }]);
  eq("T31 replace dup imported 1", r31b.data?.imported, 1);
  eq("T31 replace dup skipped 1", r31b.data?.skipped, 1);
  eq("T31 replace dup no UNIQUE error", (r31b.data?.errors || []).length, 0);
  eq("T31 count after replace 1", await count(), 1);

  // T07: replace 5 -> 3, atomic true, ids from 1
  await replaceWith([1, 2, 3, 4, 5].map((i) => makeLink(400 + i)));
  eq("T07 setup count 5", await count(), 5);
  const r07 = await replaceWith([makeLink(501), makeLink(502), makeLink(503)]);
  eq("T07 replace imported 3", r07.data?.imported, 3);
  eq("T07 atomic true", r07.data?.atomic, true);
  eq("T07 batches 1", r07.data?.batches, 1);
  const after = await exportLinks();
  eq("T07 count 3", after.length, 3);
  const list07 = await api("/api/links");
  eq("T07 ids renumbered from 1", JSON.stringify(list07.data.links.map((l) => l.id).sort((a, b) => a - b)), "[1,2,3]");
  // T07 26-link replace: 7 statements, 1 batch, atomic true
  const r07b = await replaceWith(seed26());
  eq("T07 26-link replace imported 26", r07b.data?.imported, 26);
  eq("T07 26-link atomic true", r07b.data?.atomic, true);
  eq("T07 26-link batches 1", r07b.data?.batches, 1);
  const tags07 = await api("/api/tags");
  const tagMap = Object.fromEntries(tags07.data.tags.map((t) => [t.name, t.count]));
  eq("T07 tag 中出 26", tagMap["中出"], 26);
  eq("T07 tag 中文对白 3", tagMap["中文对白"], 3);
  eq("T07 tag 素人 7", tagMap["素人"], 7);

  // T08: replace with bad entries -> whole order rejected, DB unchanged
  const bad = [makeLink(601), { ...makeLink(602), url: "not a url" }, { ...makeLink(603), rating: 9 }, { ...makeLink(604), title: "x".repeat(201) }];
  const dry08 = await api("/api/import", { method: "POST", body: { mode: "replace", dryRun: true, links: bad } });
  eq("T08 dry run rejected (400)", dry08.status, 400);
  eq("T08 dry run lists 3 errors", (dry08.data?.errors || []).length, 3);
  const r08 = await replaceWith(bad);
  eq("T08 formal rejected (400)", r08.status, 400);
  eq("T08 formal errors match dry run", JSON.stringify((r08.data?.errors || []).map((e) => e.reason).sort()), JSON.stringify((dry08.data?.errors || []).map((e) => e.reason).sort()));
  eq("T08 DB unchanged 26", await count(), 26);

  // T09: dry run, then DB changes, then formal import warns
  const dry09 = await api("/api/import", { method: "POST", body: { mode: "merge", dryRun: true, links: [makeLink(701), makeLink(702)] } });
  eq("T09 dry run no writes", dry09.data?.dryRun, true);
  eq("T09 dry run wouldImport 2", dry09.data?.wouldImport, 2);
  eq("T09 dry run currentCount 26", dry09.data?.currentCount, 26);
  eq("T09 count still 26 after dry run", await count(), 26);
  await api("/api/links", { method: "POST", body: { url: "https://example.com/batch1-test/799", title: "interloper", tags: ["中出"] } });
  const r09 = await api("/api/import", { method: "POST", body: { mode: "merge", links: [makeLink(701), makeLink(702)], dryRunCurrentCount: 26 } });
  eq("T09 formal imported 2", r09.data?.imported, 2);
  check("T09 warning about DB drift", (r09.data?.warnings || []).some((w) => /自 Dry Run 后库内新增 1 条/.test(w.reason || "")), JSON.stringify(r09.data?.warnings));
  // T10: replace without confirmed -> 400, DB unchanged
  const before10 = await count();
  const r10 = await api("/api/import", { method: "POST", body: { mode: "replace", links: [makeLink(801)] } });
  eq("T10 replace no confirmed 400", r10.status, 400);
  eq("T10 DB unchanged", await count(), before10);

  // T11: oversized backup 12 MB -> 413; coverData > 5 MB -> warning, link imported coverless
  const bigLinks = [makeLink(901, { title: "x".repeat(100) })];
  const bigBody = JSON.stringify({ mode: "merge", links: bigLinks });
  const pad = "y".repeat(12 * 1024 * 1024);
  const bigPayload = bigBody.slice(0, -1) + `,"pad":"${pad}"}`; // still valid JSON, > 12 MB
  const r11 = await rawRequest("/api/import", { body: bigPayload });
  eq("T11 12MB backup 413", r11.status, 413);
  const hugeCover = "data:image/png;base64," + Buffer.alloc(6 * 1024 * 1024, 0).toString("base64");
  const r11b = await api("/api/import", { method: "POST", body: { mode: "merge", links: [{ ...makeLink(902), coverData: hugeCover }] } });
  eq("T11 huge coverData imported anyway", r11b.data?.imported, 1);
  check("T11 huge coverData warned", (r11b.data?.warnings || []).some((w) => /超过 5 MB/.test(w.reason || "")));
  const l902 = (await api("/api/links?search=batch1-test%2F902")).data?.links?.[0];
  check("T11 huge cover link has no cover", l902 && !l902.coverBlobKey);

  // T12: fix bad entries, re-import; export -> re-replace restores
  const fixed = [makeLink(601), { ...makeLink(602), url: "https://example.com/batch1-test/602" }, { ...makeLink(603), rating: 4 }, { ...makeLink(604), title: "short title" }];
  const r12 = await api("/api/import", { method: "POST", body: { mode: "merge", links: fixed } });
  eq("T12 fixed backup imports 4", r12.data?.imported, 4);
  const exp12 = await exportLinks();
  const r12b = await replaceWith(exp12.map(({ coverData, ...rest }) => rest));
  eq("T12 export re-replace restores", r12b.data?.imported, exp12.length);
  eq("T12 count matches export", await count(), exp12.length);
}

console.log("== P3 random (T21-T24) ==");
{
  await replaceWith(seed26());
  // T21: 100 chinese random calls, 0 fake 404s
  let fake404 = 0, badPick = 0;
  for (let i = 0; i < 100; i++) {
    const r = await api("/api/random?chinese=1");
    if (r.status === 404) fake404++;
    else {
      const l = r.data.link;
      const isCn = l.tags.some((t) => t.name === "中文对白") || /中文|国语|国产/.test(l.title || "");
      if (!isCn) badPick++;
    }
  }
  eq("T21 fake 404s = 0", fake404, 0);
  eq("T21 non-Chinese picks = 0", badPick, 0);
  // T22: no Chinese entries -> true 404
  await replaceWith([makeLink(1), makeLink(2)]);
  eq("T22 true 404 when no Chinese", (await api("/api/random?chinese=1")).status, 404);
  // T23: random + multi-tag ALL + chinese
  await replaceWith(seed26());
  const tags = await api("/api/tags");
  const zhongchu = tags.data.tags.find((t) => t.name === "中出").id;
  const suren = tags.data.tags.find((t) => t.name === "素人").id;
  const zhongwen = tags.data.tags.find((t) => t.name === "中文对白").id;
  let ok23 = true;
  for (let i = 0; i < 20; i++) {
    const r = await api(`/api/random?tags=${zhongchu},${zhongwen}&chinese=1`);
    if (r.status !== 200) { ok23 = false; break; }
    const l = r.data.link;
    const names = l.tags.map((t) => t.name);
    if (!names.includes("中出") || !names.includes("中文对白")) { ok23 = false; break; }
  }
  check("T23 random + tags ALL + chinese", ok23);
  const r23b = await api(`/api/random?tags=${zhongchu},${suren},${zhongwen}&chinese=1`);
  check("T23 triple-tag combo returns 200", r23b.status === 200);
  // T24: 600 links, Chinese ones oldest (beyond LIMIT 500) — SQL filter must still find them
  const many = [];
  for (let i = 1; i <= 590; i++) many.push(makeLink(10000 + i, { createdAt: new Date(Date.now() - i * 1000).toISOString() }));
  for (let i = 1; i <= 10; i++) many.push(makeLink(20000 + i, { tags: ["中出", "中文对白"], chinese: true, createdAt: "2025-01-01T00:00:00.000Z" }));
  const imp1 = await api("/api/import", { method: "POST", body: { mode: "replace", links: many.slice(0, 500), confirmed: true } });
  eq("T24 first 500 imported", imp1.data?.imported, 500);
  const imp2 = await api("/api/import", { method: "POST", body: { mode: "merge", links: many.slice(500) } });
  eq("T24 next 100 imported", imp2.data?.imported, 100);
  eq("T24 total 600", await count(), 600);
  const cn = await api("/api/links?chinese=1");
  eq("T24 chinese list finds all 10 old ones", cn.data?.count, 10);
  check("T24 all returned are Chinese", (cn.data?.links || []).every((l) => l.tags.some((t) => t.name === "中文对白") || /中文|国语|国产/.test(l.title || "")));
}

console.log("== P4 validation/XSS (T17-T19, T30) ==");
{
  await replaceWith(seed26());
  // T17: malicious coverUrl values -> 400
  const evil = [
    'https://example.com/x" onerror="alert(1)',
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    '" onerror="alert(1)',
    "https://example.com/cover.jpg",
  ];
  for (const [i, cv] of evil.entries()) {
    const r = await api("/api/links", { method: "POST", body: { url: `https://example.com/batch1-test/evil${i}`, title: "evil", tags: ["中出"], coverUrl: cv } });
    eq(`T17 coverUrl rejected ${i} (${cv.slice(0, 30)})`, r.status, 400);
  }
  // valid site-local coverUrl accepted (create returns 201 since the
  // Batch 5 ok() fix — the helper now honours the status argument)
  const up = await api("/api/upload-cover", { method: "POST", body: { dataUrl: pngDataUrl } });
  const goodCoverUrl = `/api/covers/${encodeURIComponent(up.data.coverKey)}`;
  const r17ok = await api("/api/links", { method: "POST", body: { url: "https://example.com/batch1-test/goodcover", title: "good", tags: ["中出"], coverUrl: goodCoverUrl } });
  eq("T17 valid coverUrl accepted", r17ok.status, 201);
  // T18: bad rating / long title / long tag
  const t18 = [
    [{ url: "https://example.com/batch1-test/r1", title: "t", tags: ["中出"], rating: "abc" }, "rating abc"],
    [{ url: "https://example.com/batch1-test/r2", title: "t", tags: ["中出"], rating: 4.5 }, "rating 4.5"],
    [{ url: "https://example.com/batch1-test/r3", title: "x".repeat(201), tags: ["中出"] }, "title 201"],
    [{ url: "https://example.com/batch1-test/r4", title: "t", tags: ["x".repeat(31)] }, "tag 31"],
    [{ url: "https://example.com/batch1-test/r5", title: "t", tags: ["中出"], rating: 9 }, "rating 9"],
  ];
  for (const [body, name] of t18) {
    const r = await api("/api/links", { method: "POST", body });
    eq(`T18 ${name} 400`, r.status, 400);
  }
  // T19: LIKE wildcards literal
  await api("/api/links", { method: "POST", body: { url: "https://example.com/batch1-test/pct", title: "100%_cool stuff", tags: ["中出"] } });
  await api("/api/links", { method: "POST", body: { url: "https://example.com/batch1-test/pct2", title: "100Xcool stuff", tags: ["中出"] } });
  const s19 = await api("/api/links?search=100%25");
  check("T19 search 100% literal (1 hit)", s19.data?.count === 1 && s19.data.links[0].title.includes("100%"), JSON.stringify(s19.data?.count));
  // T30: 60 tag ids -> 400
  const ids60 = Array.from({ length: 60 }, (_, i) => i + 1).join(",");
  eq("T30 links 60 tags 400", (await api(`/api/links?tags=${ids60}`)).status, 400);
  eq("T30 random 60 tags 400", (await api(`/api/random?tags=${ids60}`)).status, 400);
}

console.log("== P5 streaming limits (T29) ==");
{
  // import 12 MB with lying Content-Length (declares 1 KB). The Workers
  // runtime frames the body to the declared length, so the app layer sees
  // truncated JSON (400) rather than the 12 MB stream — either way the
  // oversized payload is NOT processed as an import. Accept 400 or 413,
  // and assert nothing was imported.
  const payload = JSON.stringify({ mode: "merge", links: [makeLink(1)] }).slice(0, -1) + `,"pad":"${"z".repeat(12 * 1024 * 1024)}"}`;
  const before29 = await count();
  const r29a = await rawRequest("/api/import", { body: payload, contentLength: 1024 });
  check("T29 lying Content-Length rejected (400 or 413)", r29a.status === 400 || r29a.status === 413, `got ${r29a.status}`);
  eq("T29 lying Content-Length imported nothing", await count(), before29);
  // upload-cover 8 MB dataUrl -> 413
  const bigDataUrl = "data:image/png;base64," + Buffer.alloc(8 * 1024 * 1024, 0).toString("base64");
  const r29b = await rawRequest("/api/upload-cover", { body: JSON.stringify({ dataUrl: bigDataUrl }) });
  eq("T29 8MB dataUrl 413", r29b.status, 413);
  // links POST 300 KB -> 413
  const r29c = await rawRequest("/api/links", { body: JSON.stringify({ url: "https://example.com/x", title: "t", tags: ["中出"], note: "n".repeat(300 * 1024) }) });
  eq("T29 300KB links POST 413", r29c.status, 413);
  // normal-size bodies unaffected (create returns 201, see T17 note)
  const r29d = await api("/api/links", { method: "POST", body: { url: "https://example.com/batch1-test/normal", title: "normal", tags: ["中出"] } });
  eq("T29 normal POST still works", r29d.status, 201);
}

console.log("== P6 regression (R01-R07) ==");
{
  await replaceWith(seed26());
  // R01: create flow.
  // NOTE: this VM has no direct outbound network (proxy-only egress) and
  // workerd fetch does not go through that proxy, so live og-fetching
  // cannot be verified locally. Assert graceful failure instead, plus
  // the offline validation path.
  const metaBad = await api("/api/fetch-metadata", { method: "POST", body: { url: "http://127.0.0.1/evil" } });
  check("R01 fetch-metadata rejects private URL", metaBad.data?.ok === false && /内网/.test(metaBad.data?.reason || ""), JSON.stringify(metaBad.data));
  const meta = await api("/api/fetch-metadata", { method: "POST", body: { url: "https://example.com/" } });
  check("R01 fetch-metadata example.com fails gracefully offline (ok:false + reason)", meta.data?.ok === false && typeof meta.data?.reason === "string", JSON.stringify(meta.data));
  const c1 = await api("/api/links", { method: "POST", body: { url: "https://example.com/r01", title: "R01 link", tags: ["中出", "新标签R01"] } });
  eq("R01 create 201", c1.status, 201);
  eq("R01 duplicate 409", (await api("/api/links", { method: "POST", body: { url: "https://example.com/r01", title: "dup", tags: ["中出"] } })).status, 409);
  const up1 = await api("/api/upload-cover", { method: "POST", body: { dataUrl: pngDataUrl } });
  eq("R01 upload-cover 200 + signed", up1.status, 200);
  check("R01 upload-cover returns signed URL", (up1.data?.coverUrl || "").includes("sig="));
  // R02: filters
  const f2 = await api("/api/links?favorite=1");
  check("R02 favorite filter", (f2.data?.links || []).every((l) => l.favorite));
  const f2b = await api("/api/links?chinese=1");
  eq("R02 chinese count 3", f2b.data?.count, 3);
  const f2c = await api("/api/links?minRating=5");
  check("R02 minRating filter", (f2c.data?.links || []).every((l) => l.rating >= 5));
  const f2d = await api("/api/links?sort=rating");
  check("R02 sort rating", f2d.status === 200);
  // R03: detail flows
  const det = await api("/api/links/1");
  eq("R03 detail 200", det.status, 200);
  const patch = await api("/api/links/1", { method: "PATCH", body: { title: "改后标题", rating: 5, favorite: true, note: "备注改" } });
  eq("R03 patch title", patch.data?.link?.title, "改后标题");
  eq("R03 patch rating", patch.data?.link?.rating, 5);
  const seen = await api("/api/links/1", { method: "PATCH", body: { seen: true } });
  check("R03 seen set", seen.data?.link?.seen === true && !!seen.data?.link?.seenAt);
  const rel = det.data?.related;
  check("R03 related present", Array.isArray(rel));
  const del = await api("/api/links/2", { method: "DELETE" });
  eq("R03 delete 200", del.status, 200);
  eq("R03 count after delete", await count(), 26);
  // R04: tags
  const tg = await api("/api/tags", { method: "POST", body: { name: "临时标签" } });
  eq("R04 tag create 201", tg.status, 201);
  const tgId = tg.data.tag.id;
  eq("R04 rename clash 409", (await api(`/api/tags/${tgId}`, { method: "PATCH", body: { name: "中出" } })).status, 409);
  const tgRen = await api(`/api/tags/${tgId}`, { method: "PATCH", body: { name: "临时标签2" } });
  eq("R04 rename ok", tgRen.data?.tag?.name, "临时标签2");
  eq("R04 tag delete 200", (await api(`/api/tags/${tgId}`, { method: "DELETE" })).status, 200);
  // R05: export/import roundtrip
  const exp = await exportLinks();
  const before5 = await count();
  const r05 = await api("/api/import", { method: "POST", body: { mode: "merge", links: exp.map(({ coverData, ...rest }) => rest) } });
  eq("R05 roundtrip skipped == count", r05.data?.skipped, before5);
  eq("R05 roundtrip imported 0", r05.data?.imported, 0);
  const expC = await api("/api/export?covers=1");
  check("R05 export with covers", (expC.data?.links?.filter((l) => l.coverData).length || 0) >= 2, `got ${expC.data?.links?.filter((l) => l.coverData).length}`);
  // R06: check-links (offline env: every fetch fails -> "unknown"; the
  // point locally is that it runs, stores a status, and never deletes.
  // ok/dead discrimination needs real network; verified by code review
  // of probe() + unit-tested safe-redirect loop (T14/T15).
  await api("/api/links", { method: "POST", body: { url: "https://example.com/does-not-exist-xyz-123", title: "dead?", tags: ["中出"] } });
  const chk = await api("/api/check-links", { method: "POST", body: {} });
  const byUrl = Object.fromEntries((chk.data?.results || []).map((r) => [r.url, r.status]));
  check("R06 offline env marks unreachable as unknown", byUrl["https://example.com/does-not-exist-xyz-123"] === "unknown", JSON.stringify(byUrl["https://example.com/does-not-exist-xyz-123"]));
  check("R06 check ran", (chk.data?.checked || 0) > 0);
  // R07: wrong key 401, right key 200
  eq("R07 wrong key 401", (await api("/api/links", { key: "wrong-key" })).status, 401);
  eq("R07 right key 200", (await api("/api/links")).status, 200);
}

console.log("== P7 T32 multi-label synthetic tiers ==");
{
  function tier(n, tagsPerLink, distinctTags) {
    const tagNames = Array.from({ length: distinctTags }, (_, i) => `批量标签${i}`);
    const links = [];
    for (let i = 1; i <= n; i++) {
      const tags = [];
      for (let j = 0; j < tagsPerLink; j++) tags.push(tagNames[(i + j) % distinctTags]);
      links.push(makeLink(30000 + i, { tags }));
    }
    return links;
  }
  const t26 = tier(26, 2, 5);
  const r26 = await replaceWith(t26);
  eq("T32 26x2 atomic true", r26.data?.atomic, true);
  eq("T32 26x2 batches 1", r26.data?.batches, 1);
  eq("T32 26x2 imported 26", r26.data?.imported, 26);
  const t100 = tier(100, 5, 10);
  const r100 = await api("/api/import", { method: "POST", body: { mode: "replace", links: t100, confirmed: true } });
  eq("T32 100x5 imported 100", r100.data?.imported, 100);
  eq("T32 100x5 atomic true", r100.data?.atomic, true);
  eq("T32 100x5 batches 1", r100.data?.batches, 1);
  const t500 = tier(500, 20, 20);
  const r500 = await api("/api/import", { method: "POST", body: { mode: "replace", links: t500, confirmed: true } });
  eq("T32 500x20 imported 500", r500.data?.imported, 500);
  eq("T32 500x20 atomic false", r500.data?.atomic, false);
  check("T32 500x20 batches > 1", (r500.data?.batches || 0) > 1, JSON.stringify(r500.data?.batches));
  eq("T32 500x20 completedBatches == batches", r500.data?.completedBatches, r500.data?.batches);
  eq("T32 500x20 count 500", await count(), 500);
}

console.log("== P8 T34 concurrent merges ==");
{
  await replaceWith(seed26());
  const a = Array.from({ length: 10 }, (_, i) => makeLink(50000 + i));
  const b = Array.from({ length: 10 }, (_, i) => makeLink(50100 + i));
  const [ra, rb] = await Promise.all([
    api("/api/import", { method: "POST", body: { mode: "merge", links: a } }),
    api("/api/import", { method: "POST", body: { mode: "merge", links: b } }),
  ]);
  const okA = ra.data?.imported === 10, okB = rb.data?.imported === 10;
  check("T34 both concurrent merges imported 10", okA && okB, JSON.stringify([ra.data, rb.data]));
  eq("T34 total 46, no loss/dup", await count(), 46);
  const ids = (await api("/api/links")).data.links.map((l) => l.id);
  eq("T34 no duplicate ids", new Set(ids).size, ids.length);
}

console.log(`\n==== RESULT: ${pass} passed, ${fail} failed ====`);
if (failures.length) console.log("failures:", failures.join(" | "));
process.exit(fail ? 1 : 0);
