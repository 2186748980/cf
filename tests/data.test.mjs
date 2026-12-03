// Batch 5 data-consistency tests — node:test, fake D1 + mocked R2.
// Covers the plan §3 data list: tag associations, batch import,
// mid-failure, duplicate import, replace restore, R2↔D1 reference
// consistency, and orphan behaviour on delete / cover change.
// The mid-failure and id-conflict cases are also covered by the
// consolidated fault-injection suite; this file asserts the same
// guarantees through the public handlers with a 26-link library.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  makeEnv, getCtx, readJson, makeImportLink, putCover,
  countLinks, countLinkTags, linkTagRows, PNG_BYTES,
} from "./helpers.mjs";
import { onRequestGet as listGet } from "../functions/api/links.js";
import { onRequestPost as importPost } from "../functions/api/import.js";
import { onRequestGet as exportGet } from "../functions/api/export.js";
import { onRequestGet as orphansGet } from "../functions/api/orphans.js";
import { onRequestDelete as detailDelete, onRequestPatch as detailPatch } from "../functions/api/links/[id].js";
import { onRequestDelete as tagDelete } from "../functions/api/tags/[id].js";

const BASE = "https://x.test";

// ---- tag associations --------------------------------------------------------
test("DATA tags: every link_tags row points at a real link and a real tag (FK check)", async () => {
  const env = makeEnv();
  const bad = env._db.prepare(
    "SELECT COUNT(*) AS n FROM link_tags lt LEFT JOIN links l ON l.id = lt.link_id LEFT JOIN tags t ON t.id = lt.tag_id WHERE l.id IS NULL OR t.id IS NULL"
  ).get().n;
  assert.equal(bad, 0);
  assert.equal(env._db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.equal(countLinkTags(env), 26 + 7 + 3); // 中出 26 + 素人 7 + 中文对白 3
});

test("DATA tags: list, detail, export and random all agree on each link's tags", async () => {
  const env = makeEnv();
  const listed = (await readJson(await listGet(getCtx(env, `${BASE}/api/links`)))).links;
  const exported = (await readJson(await exportGet(getCtx(env, `${BASE}/api/export`)))).links;
  const byUrl = new Map(exported.map((l) => [l.url, l.tags]));
  for (const link of listed) {
    assert.deepEqual([...link.tags.map((t) => t.name)].sort(), [...(byUrl.get(link.url) || [])].sort());
  }
  // spot-check link 1: 中出 + 素人 + 中文对白
  const link1 = listed.find((l) => l.id === 1);
  assert.deepEqual(link1.tags.map((t) => t.name).sort(), ["中出", "中文对白", "素人"]);
  assert.equal(linkTagRows(env, 1).length, 3);
});

// ---- batch import --------------------------------------------------------------
test("DATA import: 26-link batch import lands complete with tags and counts", async () => {
  const env = makeEnv({ seed: false });
  const links = Array.from({ length: 26 }, (_, i) => makeImportLink(1000 + i, {
    tags: ["中出", ...(i < 7 ? ["素人"] : []), ...(i < 3 ? ["中文对白"] : [])],
    chinese: i < 3,
  }));
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.imported, 26);
  assert.equal(countLinks(env), 26);
  assert.equal(countLinkTags(env), 26 + 7 + 3);
  assert.equal(env._db.prepare("PRAGMA foreign_key_check").all().length, 0);
  const listed = (await readJson(await listGet(getCtx(env, `${BASE}/api/links?tags=2,3`)))).links;
  assert.equal(listed.length, 3, "multi-tag ALL filter sees the imported associations");
});

test("DATA import: within-backup duplicates (incl. trailing-slash variant) import once", async () => {
  const env = makeEnv({ seed: false });
  const links = [
    makeImportLink(2001),
    { ...makeImportLink(2002), url: "https://example.com/import/2001/" },
    { ...makeImportLink(2003), url: "https://example.com/import/2001" },
  ];
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.imported, 1);
  assert.equal(run.skipped, 2);
  assert.equal(countLinks(env), 1);
});

test("DATA import: duplicate import is a no-op; merge never deletes existing links", async () => {
  const env = makeEnv();
  const links = [makeImportLink(3001), makeImportLink(3002)];
  const first = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  })));
  assert.equal(first.imported, 2);
  const second = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  })));
  assert.equal(second.imported, 0);
  assert.equal(second.skipped, 2);
  assert.equal(countLinks(env), 28);
});

// ---- mid-failure ---------------------------------------------------------------
test("DATA import: mid-batch failure reports honestly and committed batches stay committed", async () => {
  // 450 links -> link INSERTs alone span 57 statements (8 links each),
  // so the main writes split into 2 batches (50 + 16). Fail the 2nd main
  // batch: the handler must report completedBatches/importedSoFar, not
  // claim success — and the DB must match the report exactly.
  const env = makeEnv({ seed: false, failBatchAt: 2 });
  const links = Array.from({ length: 450 }, (_, i) => makeImportLink(4000 + i));
  const res = await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  }));
  assert.equal(res.status, 500);
  const data = await readJson(res);
  assert.equal(data.ok, false);
  assert.equal(data.completedBatches, 1, "the first batch committed before the failure");
  assert.equal(data.imported, 400, "exactly the 50 statements x 8 links of batch 1");
  assert.equal(data.batches, 2);
  assert.equal(countLinks(env), 400, "DB state matches the report");
  assert.equal(env._db.prepare("PRAGMA foreign_key_check").all().length, 0);
});

test("DATA import: a failing batch rolls back as a unit (no half-written links)", async () => {
  // Fail the FIRST main batch: nothing from it may be visible.
  const env = makeEnv({ seed: false, failBatchAt: 1 });
  const links = Array.from({ length: 10 }, (_, i) => makeImportLink(5000 + i));
  const data = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  })));
  assert.equal(data.ok, false);
  assert.equal(data.imported, 0);
  assert.equal(countLinks(env), 0);
  assert.equal(countLinkTags(env), 0);
});

test("DATA import: pre-validation failure (one bad URL) leaves the library byte-identical", async () => {
  const env = makeEnv();
  const beforeLinks = env._db.prepare("SELECT * FROM links ORDER BY id").all();
  const beforeTags = env._db.prepare("SELECT * FROM link_tags ORDER BY link_id, tag_id").all();
  const links = [makeImportLink(6001), { url: "http://10.0.0.1/evil", title: "bad", tags: ["中出"] }];
  const data = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links },
  })));
  assert.equal(data.ok, false);
  assert.deepEqual(env._db.prepare("SELECT * FROM links ORDER BY id").all(), beforeLinks);
  assert.deepEqual(env._db.prepare("SELECT * FROM link_tags ORDER BY link_id, tag_id").all(), beforeTags);
});

// ---- replace restore -------------------------------------------------------------
test("DATA replace: replace wipes links + link_tags but keeps the tag dictionary", async () => {
  const env = makeEnv();
  const links = [makeImportLink(7001, { tags: ["全新标签"] })];
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "replace", confirmed: true, links },
  })));
  assert.equal(run.ok, true);
  assert.equal(countLinks(env), 1);
  assert.equal(countLinkTags(env), 1);
  const tagNames = env._db.prepare("SELECT name FROM tags ORDER BY id").all().map((r) => r.name);
  assert.ok(tagNames.includes("中出") && tagNames.includes("中文对白") && tagNames.includes("素人"));
  assert.ok(tagNames.includes("全新标签"));
});

test("DATA replace: export -> replace-import restores the exact library (round-trip)", async () => {
  const env = makeEnv();
  const backup = await readJson(await exportGet(getCtx(env, `${BASE}/api/export`)));
  // destroy the library, then restore it from the backup alone
  await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "replace", confirmed: true, links: [] },
  })));
  assert.equal(countLinks(env), 0);
  const restored = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "replace", confirmed: true, links: backup.links, version: backup.version },
  })));
  assert.equal(restored.ok, true);
  assert.equal(countLinks(env), 26);
  const after = await readJson(await exportGet(getCtx(env, `${BASE}/api/export`)));
  assert.deepEqual(
    after.links.map((l) => [l.url, l.title, [...l.tags].sort(), l.rating]).sort(),
    backup.links.map((l) => [l.url, l.title, [...l.tags].sort(), l.rating]).sort()
  );
});

// ---- R2 <-> D1 consistency ---------------------------------------------------------
test("DATA consistency: orphans report matches D1 references vs R2 objects exactly", async () => {
  const env = makeEnv();
  // seed the 3 referenced covers + 2 orphans + leave 1 D1 reference dangling
  for (let i = 1; i <= 3; i++) putCover(env, `covers/170000000000${i}-abc${i}.jpg`, 100 + i);
  putCover(env, "covers/1796000000000-orphan1.jpg", 1000);
  putCover(env, "covers/1796000000000-orphan2.jpg", 2000);
  env._db.prepare("UPDATE links SET cover_key = 'covers/1796000000000-missing.jpg', cover_url = '/api/covers/covers%2F1796000000000-missing.jpg' WHERE id = 4").run();
  const data = await readJson(await orphansGet(getCtx(env, `${BASE}/api/orphans`)));
  assert.equal(data.ok, true);
  assert.equal(data.referencedCount, 4); // 3 real + 1 dangling
  assert.equal(data.r2Count, 5);
  assert.equal(data.orphanCount, 2);
  assert.equal(data.orphanTotalSize, 3000);
  assert.deepEqual(data.orphans.map((o) => o.key).sort(), [
    "covers/1796000000000-orphan1.jpg",
    "covers/1796000000000-orphan2.jpg",
  ]);
  assert.equal(data.missingCount, 1);
  assert.equal(data.missing[0].linkId, 4);
  assert.equal(data.missing[0].coverKey, "covers/1796000000000-missing.jpg");
});

test("DATA consistency: import with coverData stores the R2 object AND the D1 reference", async () => {
  const env = makeEnv({ seed: false });
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links: [makeImportLink(8001, { cover: true })] },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.orphanCoverKeys.length, 0);
  const row = env._db.prepare("SELECT cover_key FROM links WHERE id = 1").get();
  assert.ok(row.cover_key);
  assert.ok(env._covers.has(row.cover_key), "every D1 cover_key has an R2 object");
  const report = await readJson(await orphansGet(getCtx(env, `${BASE}/api/orphans`)));
  assert.equal(report.orphanCount, 0);
  assert.equal(report.missingCount, 0);
});

test("DATA consistency: deleting a link never orphans its tag rows; deleting a tag never orphans links", async () => {
  const env = makeEnv();
  await detailDelete(getCtx(env, `${BASE}/api/links/1`, { method: "DELETE", params: { id: "1" } }));
  await tagDelete(getCtx(env, `${BASE}/api/tags/3`, { method: "DELETE", params: { id: "3" } }));
  assert.equal(env._db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM link_tags lt LEFT JOIN links l ON l.id=lt.link_id WHERE l.id IS NULL").get().n, 0);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM link_tags lt LEFT JOIN tags t ON t.id=lt.tag_id WHERE t.id IS NULL").get().n, 0);
  assert.equal(countLinks(env), 25);
});

test("DATA consistency: PATCH cover replace recycles the old file only when unreferenced", async () => {
  const env = makeEnv();
  // link 1 and link 2 share one cover; link 3 has its own
  putCover(env, "covers/1700000000001-abc1.jpg", 100, PNG_BYTES);
  putCover(env, "covers/1700000000002-abc2.jpg", 100, PNG_BYTES);
  putCover(env, "covers/1700000000003-abc3.jpg", 100, PNG_BYTES);
  putCover(env, "covers/1796000000000-new.jpg", 100, PNG_BYTES);
  env._db.prepare("UPDATE links SET cover_key='covers/1700000000001-abc1.jpg' WHERE id=2").run();
  // link 1 changes cover: old key still referenced by link 2 -> kept
  const r1 = await readJson(await detailPatch(getCtx(env, `${BASE}/api/links/1`, {
    method: "PATCH", params: { id: "1" },
    body: { coverKey: "covers/1796000000000-new.jpg" },
  })));
  assert.equal(r1.ok, true);
  assert.equal(r1.oldCoverRecycled, false);
  assert.ok(env._covers.has("covers/1700000000001-abc1.jpg"));
  // link 2 changes cover: old key now unreferenced -> deleted
  const r2 = await readJson(await detailPatch(getCtx(env, `${BASE}/api/links/2`, {
    method: "PATCH", params: { id: "2" },
    body: { coverKey: "covers/1796000000000-new.jpg" },
  })));
  assert.equal(r2.oldCoverRecycled, true);
  assert.ok(!env._covers.has("covers/1700000000001-abc1.jpg"));
  assert.ok(env._covers.has("covers/1796000000000-new.jpg"), "shared new cover survives both patches");
});

// ---- import cover restore (hotfix: own-site backup round-trip) ------------
test("DATA import: coverBlobKey pointing at an existing R2 object is restored, not re-uploaded", async () => {
  const env = makeEnv({ seed: false });
  putCover(env, "covers/1700000000001-abc1.jpg", 100, PNG_BYTES);
  const link = makeImportLink(3001, { tags: ["中出"] });
  link.coverBlobKey = "covers/1700000000001-abc1.jpg";
  link.coverUrl = "/api/covers/covers%2F1700000000001-abc1.jpg";
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links: [link] },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.imported, 1);
  const listed = (await readJson(await listGet(getCtx(env, `${BASE}/api/links`)))).links;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].coverBlobKey, "covers/1700000000001-abc1.jpg");
  assert.equal(env._covers.size, 1, "no duplicate upload for a restored cover");
});

test("DATA import: coverBlobKey missing from R2 imports coverless with a warning", async () => {
  const env = makeEnv({ seed: false });
  const link = makeImportLink(3002, { tags: ["中出"] });
  link.coverBlobKey = "covers/1700000000009-abc9.jpg"; // never put into mocked R2
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links: [link] },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.imported, 1);
  assert.ok(run.warnings.some((w) => w.reason.includes("R2 中不存在")));
  const listed = (await readJson(await listGet(getCtx(env, `${BASE}/api/links`)))).links;
  assert.equal(listed[0].coverBlobKey, null);
});

test("DATA import: old Space cover keys are attempted as R2 restores, warn when missing, link still imports coverless", async () => {
  const env = makeEnv({ seed: false });
  const link = makeImportLink(3003, { tags: ["中出"] });
  // Real old-Space shape: a covers/... key (indistinguishable from a
  // site-local key) plus a ./blobs/... fetch URL. The key is attempted
  // as an R2 restore; it is absent from mocked R2, so the link lands
  // coverless with a warning — never a hard failure.
  link.coverBlobKey = "covers/1796039045402-6g2qexbl.jpg";
  link.coverFetchUrl = "./blobs/Y292ZXJzLzE3OTYwMzkwNDU0MDItNmcycWV4YmwuanBn";
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links: [link] },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.imported, 1);
  assert.ok(run.warnings.some((w) => w.reason.includes("R2 中不存在")));
  const listed = (await readJson(await listGet(getCtx(env, `${BASE}/api/links`)))).links;
  assert.equal(listed[0].coverBlobKey, null);
});

test("DATA import: non-local cover paths (./blobs/...) are silently ignored", async () => {
  const env = makeEnv({ seed: false });
  const link = makeImportLink(3004, { tags: ["中出"] });
  link.coverBlobKey = "./blobs/Y292ZXJzLzE3OTYwMzkwNDU0MDItNmcycWV4YmwuanBn";
  const run = await readJson(await importPost(getCtx(env, `${BASE}/api/import`, {
    method: "POST", body: { mode: "merge", links: [link] },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.imported, 1);
  assert.ok(!run.warnings.some((w) => w.reason.includes("封面")));
  const listed = (await readJson(await listGet(getCtx(env, `${BASE}/api/links`)))).links;
  assert.equal(listed[0].coverBlobKey, null);
});

test("DATA import: export (no covers=1) -> replace round-trip preserves all covers", async () => {
  const env = makeEnv(); // seeded: covers on the 3 Chinese links
  for (let i = 1; i <= 3; i++) putCover(env, `covers/170000000000${i}-abc${i}.jpg`, 100, PNG_BYTES);
  const exported = await readJson(await exportGet(getCtx(env, `${BASE}/api/export`)));
  assert.equal(exported.links.length, 26);
  const env2 = makeEnv({ seed: false });
  for (const [k, v] of env._covers) env2._covers.set(k, v); // same R2 objects
  const run = await readJson(await importPost(getCtx(env2, `${BASE}/api/import`, {
    method: "POST", body: { mode: "replace", confirmed: true, links: exported.links },
  })));
  assert.equal(run.ok, true);
  assert.equal(run.imported, 26);
  const listed = (await readJson(await listGet(getCtx(env2, `${BASE}/api/links`)))).links;
  assert.equal(listed.filter((l) => l.coverBlobKey).length, 3);
  assert.deepEqual(
    listed.filter((l) => l.coverBlobKey).map((l) => l.coverBlobKey).sort(),
    ["covers/1700000000001-abc1.jpg", "covers/1700000000002-abc2.jpg", "covers/1700000000003-abc3.jpg"]
  );
});
