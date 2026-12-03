// Batch 5 API tests — node:test, fake D1 + mocked R2, synthetic data only.
// Covers the plan §3 API list: create / duplicate / update / delete links,
// tag CRUD, search, filter, sort, random, import (merge/replace/Dry Run),
// export. Handlers under test are the real functions/api/*.js modules.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  makeEnv, getCtx, readJson, makeImportLink, putCover,
  countLinks, PNG_1X1_B64,
} from "./helpers.mjs";
import { onRequestGet as listGet, onRequestPost as linksPost } from "../functions/api/links.js";
import {
  onRequestGet as detailGet,
  onRequestPatch as detailPatch,
  onRequestDelete as detailDelete,
} from "../functions/api/links/[id].js";
import { onRequestGet as randomGet } from "../functions/api/random.js";
import { onRequestGet as exportGet } from "../functions/api/export.js";
import { onRequestPost as importPost } from "../functions/api/import.js";
import { onRequestGet as tagsGet, onRequestPost as tagsPost } from "../functions/api/tags.js";
import { onRequestPatch as tagPatch, onRequestDelete as tagDelete } from "../functions/api/tags/[id].js";

const BASE = "https://x.test";

// ---- create ---------------------------------------------------------------
test("API create: valid link returns 201 with tags, cover null, defaults", async () => {
  const env = makeEnv({ seed: false });
  const res = await linksPost(getCtx(env, `${BASE}/api/links`, {
    method: "POST",
    body: { url: "https://example.com/a", title: "Alpha", tags: ["中出"], rating: 4 },
  }));
  assert.equal(res.status, 201);
  const data = await readJson(res);
  assert.equal(data.ok, true);
  assert.equal(data.link.url, "https://example.com/a");
  assert.equal(data.link.title, "Alpha");
  assert.equal(data.link.rating, 4);
  assert.deepEqual(data.link.tags.map((t) => t.name), ["中出"]);
  assert.equal(data.link.cover, null);
  assert.equal(countLinks(env), 1);
});

test("API create: missing url -> 400; missing tags -> 400; title defaults to url", async () => {
  const env = makeEnv({ seed: false });
  let data = await readJson(await linksPost(getCtx(env, `${BASE}/api/links`, {
    method: "POST", body: { title: "No URL", tags: ["中出"] },
  })));
  assert.equal(data.ok, false);
  data = await readJson(await linksPost(getCtx(env, `${BASE}/api/links`, {
    method: "POST", body: { url: "https://example.com/b", title: "No tags" },
  })));
  assert.equal(data.ok, false);
  assert.match(data.error, /标签/);
  const res = await linksPost(getCtx(env, `${BASE}/api/links`, {
    method: "POST", body: { url: "https://example.com/c", tags: ["中出"] },
  }));
  assert.equal((await readJson(res)).link.title, "https://example.com/c");
});

test("API create: duplicate URL -> 409 and the DB is unchanged", async () => {
  const env = makeEnv();
  const before = countLinks(env);
  const res = await linksPost(getCtx(env, `${BASE}/api/links`, {
    method: "POST",
    body: { url: "https://example.com/seed/1", title: "Dupe", tags: ["中出"] },
  }));
  assert.equal(res.status, 409);
  assert.equal((await readJson(res)).ok, false);
  assert.equal(countLinks(env), before);
});

test("API create: bad params rejected — rating 6 / 4.5 / string, title > 200, note > 2000, tag > 30, > 20 tags", async () => {
  const env = makeEnv({ seed: false });
  const bad = [
    { url: "https://example.com/r6", tags: ["中出"], rating: 6 },
    { url: "https://example.com/r0", tags: ["中出"], rating: 0 },
    { url: "https://example.com/r45", tags: ["中出"], rating: 4.5 },
    { url: "https://example.com/rstr", tags: ["中出"], rating: "5" },
    { url: "https://example.com/long", title: "x".repeat(201), tags: ["中出"] },
    { url: "https://example.com/note", tags: ["中出"], note: "x".repeat(2001) },
    { url: "https://example.com/tag", tags: ["x".repeat(31)] },
    { url: "https://example.com/many", tags: Array.from({ length: 21 }, (_, i) => `t${i}`) },
  ];
  for (const body of bad) {
    const data = await readJson(await linksPost(getCtx(env, `${BASE}/api/links`, { method: "POST", body })));
    assert.equal(data.ok, false, `${body.url} should be rejected`);
  }
  assert.equal(countLinks(env), 0);
});

test("API create: private URL rejected; XSS coverUrl rejected; unknown coverKey rejected", async () => {
  const env = makeEnv({ seed: false });
  for (const url of ["http://127.0.0.1/x", "http://192.168.0.1/x", "ftp://example.com/x"]) {
    const data = await readJson(await linksPost(getCtx(env, `${BASE}/api/links`, {
      method: "POST", body: { url, tags: ["中出"] },
    })));
    assert.equal(data.ok, false, url);
  }
  const xss = await readJson(await linksPost(getCtx(env, `${BASE}/api/links`, {
    method: "POST",
    body: { url: "https://example.com/xss", tags: ["中出"], coverUrl: `https://example.com/a.jpg" onerror="alert(1)` },
  })));
  assert.equal(xss.ok, false);
  const missing = await readJson(await linksPost(getCtx(env, `${BASE}/api/links`, {
    method: "POST",
    body: { url: "https://example.com/nocover", tags: ["中出"], coverKey: "covers/1796000000000-abc123.jpg" },
  })));
  assert.equal(missing.ok, false);
  assert.equal(countLinks(env), 0);
});

test("API create: coverKey accepted only when the R2 object exists", async () => {
  const env = makeEnv({ seed: false });
  putCover(env, "covers/1796000000000-abc123.jpg", 100);
  const res = await linksPost(getCtx(env, `${BASE}/api/links`, {
    method: "POST",
    body: { url: "https://example.com/withcover", tags: ["中出"], coverKey: "covers/1796000000000-abc123.jpg" },
  }));
  assert.equal(res.status, 201);
  const data = await readJson(res);
  assert.equal(data.link.coverBlobKey, "covers/1796000000000-abc123.jpg");
  assert.match(data.link.cover, /^\/api\/covers\/covers%2F1796000000000-abc123\.jpg\?exp=\d+&sig=[0-9a-f]{64}$/);
});

// ---- read: search / filter / sort / random ---------------------------------
test("API list: search matches title and url literally (LIKE wildcards escaped)", async () => {
  const env = makeEnv();
  const q = async (path) => (await readJson(await listGet(getCtx(env, `${BASE}${path}`)))).links;
  assert.equal((await q("/api/links?search=中文标题")).length, 3);
  assert.equal((await q("/api/links?search=seed/5")).length, 1);
  assert.equal((await q("/api/links?search=%")).length, 0, "a bare % must not match everything");
  assert.equal((await q("/api/links?search=_")).length, 0, "a bare _ must not match everything");
  assert.equal((await q("/api/links")).length, 26);
});

test("API list: chinese / favorite / unseen / minRating / tag-ALL filters compose", async () => {
  const env = makeEnv();
  const q = async (path) => (await readJson(await listGet(getCtx(env, `${BASE}${path}`)))).links;
  assert.equal((await q("/api/links?chinese=1")).length, 3);
  assert.equal((await q("/api/links?favorite=1")).length, 8); // i % 3 === 0
  assert.equal((await q("/api/links?unseen=1")).length, 26);
  assert.equal((await q("/api/links?minRating=5")).length, 5);
  assert.equal((await q("/api/links?chinese=1&minRating=2")).length, 3);
  // tag ids: 1=中出 (all), 2=中文对白 (3), 3=素人 (7). ALL semantics:
  // tags=2,3 matches only the 3 Chinese links (they also carry 素人).
  assert.equal((await q("/api/links?tags=2,3")).length, 3);
  assert.equal((await q("/api/links?tags=2")).length, 3);
  assert.equal((await q("/api/links?tags=3")).length, 7);
  assert.equal((await q("/api/links?tags=999")).length, 0);
  const tooMany = await readJson(await listGet(getCtx(env, `${BASE}/api/links?tags=${Array.from({ length: 51 }, (_, i) => i + 1).join(",")}`)));
  assert.equal(tooMany.ok, false);
});

test("API list: sort=rating orders by rating desc; sort=random returns all 26 with no fake 404", async () => {
  const env = makeEnv();
  const byRating = (await readJson(await listGet(getCtx(env, `${BASE}/api/links?sort=rating`)))).links;
  assert.equal(byRating.length, 26);
  const ratings = byRating.map((l) => l.rating);
  assert.deepEqual(ratings, [...ratings].sort((a, b) => b - a));
  for (let i = 0; i < 5; i++) {
    const shuffled = (await readJson(await listGet(getCtx(env, `${BASE}/api/links?sort=random`)))).links;
    assert.equal(shuffled.length, 26);
    assert.equal(new Set(shuffled.map((l) => l.id)).size, 26);
  }
  const chineseRandom = (await readJson(await listGet(getCtx(env, `${BASE}/api/links?sort=random&chinese=1`)))).links;
  assert.equal(chineseRandom.length, 3);
  assert.ok(chineseRandom.every((l) => l.tags.some((t) => t.name === "中文对白") || /中文|国语|国产/.test(l.title)));
});

test("API random: 20 Chinese draws all succeed (0 fake 404s); empty filter -> 404", async () => {
  const env = makeEnv();
  for (let i = 0; i < 20; i++) {
    const res = await randomGet(getCtx(env, `${BASE}/api/random?chinese=1`));
    assert.equal(res.status, 200, `draw ${i} should succeed`);
    const data = await readJson(res);
    assert.ok(data.link.tags.some((t) => t.name === "中文对白") || /中文|国语|国产/.test(data.link.title));
  }
  const empty = await randomGet(getCtx(env, `${BASE}/api/random?tags=999`));
  assert.equal(empty.status, 404);
  const emptyList = makeEnv({ seed: false });
  assert.equal((await randomGet(getCtx(emptyList, `${BASE}/api/random`))).status, 404);
});

// ---- detail / update / delete ----------------------------------------------
test("API detail: link + related (same-tag) entries; missing id -> 404", async () => {
  const env = makeEnv();
  const data = await readJson(await detailGet(getCtx(env, `${BASE}/api/links/1`, { params: { id: "1" } })));
  assert.equal(data.ok, true);
  assert.equal(data.link.id, 1);
  assert.ok(Array.isArray(data.related));
  assert.ok(data.related.length > 0 && data.related.length <= 8);
  assert.ok(data.related.every((r) => r.id !== 1));
  const missing = await readJson(await detailGet(getCtx(env, `${BASE}/api/links/999`, { params: { id: "999" } })));
  assert.equal(missing.ok, false);
});

test("API PATCH: multi-field update + tag replacement land together; rating null clears", async () => {
  const env = makeEnv();
  const res = await detailPatch(getCtx(env, `${BASE}/api/links/1`, {
    method: "PATCH",
    params: { id: "1" },
    body: { title: "New title", rating: null, favorite: true, tags: ["中出", "新标签"] },
  }));
  const data = await readJson(res);
  assert.equal(data.ok, true);
  assert.equal(data.link.title, "New title");
  assert.equal(data.link.rating, null);
  assert.equal(data.link.favorite, true);
  assert.deepEqual(data.link.tags.map((t) => t.name), ["中出", "新标签"]);
  // tag replacement really replaced: 素人/中文对白 rows for link 1 are gone
  const rows = env._db.prepare("SELECT t.name FROM tags t JOIN link_tags lt ON lt.tag_id=t.id WHERE lt.link_id=1 ORDER BY t.id").all();
  assert.deepEqual(rows.map((r) => r.name), ["中出", "新标签"]);
});

test("API PATCH: invalid rating leaves the row untouched (validate-before-write)", async () => {
  const env = makeEnv();
  const before = env._db.prepare("SELECT * FROM links WHERE id = 1").get();
  const data = await readJson(await detailPatch(getCtx(env, `${BASE}/api/links/1`, {
    method: "PATCH",
    params: { id: "1" },
    body: { title: "Should not land", rating: 9 },
  })));
  assert.equal(data.ok, false);
  const after = env._db.prepare("SELECT * FROM links WHERE id = 1").get();
  assert.deepEqual(after, before);
});

test("API DELETE: link gone, its link_tags rows gone, tag dictionary kept, cover blob kept", async () => {
  const env = makeEnv();
  putCover(env, "covers/1700000000001-abc1.jpg", 100);
  const res = await detailDelete(getCtx(env, `${BASE}/api/links/1`, { method: "DELETE", params: { id: "1" } }));
  assert.equal((await readJson(res)).deleted, 1);
  assert.equal(countLinks(env), 25);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM link_tags WHERE link_id = 1").get().n, 0);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM tags WHERE name = '中文对白'").get().n, 1);
  assert.ok(env._covers.has("covers/1700000000001-abc1.jpg"), "cover blob is intentionally left in place");
  const missing = await readJson(await detailDelete(getCtx(env, `${BASE}/api/links/1`, { method: "DELETE", params: { id: "1" } })));
  assert.equal(missing.ok, false);
});

// ---- tags -------------------------------------------------------------------
test("API tags: list counts, create idempotent, rename clash -> 409, delete keeps links", async () => {
  const env = makeEnv();
  let tags = (await readJson(await tagsGet(getCtx(env, `${BASE}/api/tags`)))).tags;
  assert.deepEqual(tags.map((t) => [t.name, t.count]), [["中出", 26], ["中文对白", 3], ["素人", 7]]);
  const created = await readJson(await tagsPost(getCtx(env, `${BASE}/api/tags`, {
    method: "POST", body: { name: "新标签" },
  })));
  assert.equal(created.tag.name, "新标签");
  const again = await readJson(await tagsPost(getCtx(env, `${BASE}/api/tags`, {
    method: "POST", body: { name: "新标签" },
  })));
  assert.equal(again.tag.id, created.tag.id, "re-creating an existing tag returns it, no duplicate");
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM tags WHERE name='新标签'").get().n, 1);
  const clash = await readJson(await tagPatch(getCtx(env, `${BASE}/api/tags/3`, {
    method: "PATCH", params: { id: "3" }, body: { name: "中出" },
  })));
  assert.equal(clash.ok, false);
  const renamed = await readJson(await tagPatch(getCtx(env, `${BASE}/api/tags/3`, {
    method: "PATCH", params: { id: "3" }, body: { name: "素人改名" },
  })));
  assert.equal(renamed.tag.name, "素人改名");
  const deleted = await readJson(await tagDelete(getCtx(env, `${BASE}/api/tags/3`, {
    method: "DELETE", params: { id: "3" },
  })));
  assert.equal(deleted.deleted, 3);
  assert.equal(countLinks(env), 26, "deleting a tag never deletes links");
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM link_tags WHERE tag_id = 3").get().n, 0);
  tags = (await readJson(await tagsGet(getCtx(env, `${BASE}/api/tags`)))).tags;
  assert.ok(!tags.some((t) => t.name === "素人改名"));
});

// ---- import / export ---------------------------------------------------------
test("API import merge: Dry Run writes nothing; real run imports, skips existing", async () => {
  const env = makeEnv();
  const links = [makeImportLink(101), makeImportLink(102, { tags: ["中出", "素人"] }), makeImportLink(1)];
  links[2].url = "https://example.com/seed/1"; // already in the DB
  const dry = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", dryRun: true, links },
  })));
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.wouldImport, 2);
  assert.equal(dry.wouldSkip, 1);
  assert.equal(countLinks(env), 26);
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.imported, 2);
  assert.equal(run.skipped, 1);
  assert.equal(countLinks(env), 28);
  const again = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  })));
  assert.equal(again.imported, 0);
  assert.equal(again.skipped, 3, "re-importing the same backup imports nothing");
  assert.equal(countLinks(env), 28);
});

test("API import: bad entry rejects the whole order, DB untouched; > 500 rejected", async () => {
  const env = makeEnv();
  const links = [makeImportLink(201), { url: "http://127.0.0.1/evil", title: "bad", tags: [] }];
  const data = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  })));
  assert.equal(data.ok, false);
  assert.equal(data.errors.length, 1);
  assert.equal(countLinks(env), 26);
  const tooMany = Array.from({ length: 501 }, (_, i) => makeImportLink(300 + i));
  const data2 = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links: tooMany },
  })));
  assert.equal(data2.ok, false);
  assert.equal(countLinks(env), 26);
});

test("API import replace: requires confirmed + Dry Run gate; restores the library from backup", async () => {
  const env = makeEnv();
  const links = [makeImportLink(401, { cover: true }), makeImportLink(402)];
  const unconfirmed = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "replace", links },
  })));
  assert.equal(unconfirmed.ok, false);
  assert.equal(countLinks(env), 26, "unconfirmed replace writes nothing");
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "replace", confirmed: true, links },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.imported, 2);
  assert.equal(countLinks(env), 2);
  assert.equal(env._covers.size, 1, "the coverData PNG was uploaded to R2");
  // restore: re-import the original 26 as replace -> library back
  const original = Array.from({ length: 26 }, (_, i) => makeImportLink(500 + i, {
    tags: ["中出", ...(i < 7 ? ["素人"] : []), ...(i < 3 ? ["中文对白"] : [])],
    chinese: i < 3,
  }));
  const restore = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "replace", confirmed: true, links: original },
  })));
  assert.equal(restore.ok, true);
  assert.equal(countLinks(env), 26);
});

test("API export: version/format/total + full round-trip through import", async () => {
  const env = makeEnv();
  const data = await readJson(await exportGet(getCtx(env, `${BASE}/api/export`)));
  assert.equal(data.ok, true);
  assert.equal(data.format, "link-collection-backup");
  assert.equal(data.version, 1);
  assert.equal(data.total, 26);
  assert.equal(data.links.length, 26);
  assert.equal(data.links[0].tags.includes("中出"), true);
  // round-trip: export -> replace-import into an empty DB reproduces 26 links
  const empty = makeEnv({ seed: false });
  const restored = await readJson(await importPost(getCtx(empty, `${BASE}/api/import`, {
    method: "POST", body: { mode: "replace", confirmed: true, links: data.links, version: data.version },
  })));
  assert.equal(restored.ok, true);
  assert.equal(countLinks(empty), 26);
  const tags = env._db.prepare("SELECT name FROM tags ORDER BY id").all().map((r) => r.name);
  const tags2 = empty._db.prepare("SELECT name FROM tags ORDER BY id").all().map((r) => r.name);
  assert.deepEqual(tags2, tags);
});

test("API export with covers: coverData is a valid PNG data URL for covered links only", async () => {
  const env = makeEnv();
  for (let i = 1; i <= 3; i++) {
    const b64 = PNG_1X1_B64;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
    env._covers.set(`covers/170000000000${i}-abc${i}.jpg`, { bytes, size: bytes.byteLength, uploaded: new Date(), contentType: "image/png" });
  }
  const data = await readJson(await exportGet(getCtx(env, `${BASE}/api/export?covers=1`)));
  const withCover = data.links.filter((l) => l.coverData);
  assert.equal(withCover.length, 3);
  assert.ok(withCover.every((l) => l.coverData.startsWith("data:image/png;base64,")));
  assert.equal(data.links.filter((l) => !l.coverData).length, 23);
});
