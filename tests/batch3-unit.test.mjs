// Batch 3 unit tests (node:test, node:sqlite-backed fake D1, mocked R2,
// stubbed fetch — no network, no production).
//   - orphans: report-only, shared-key safety, missing references, R2 paging
//   - export: version field, chunked pagination (250 rows), contract kept
//   - import: version gate (missing/1 ok, 2 rejected)
//   - backfill: bounded batches, cursor resume, concurrency cap, per-row
//     failure isolation, defaults
//   - recycling: old cover deleted only after D1 update and only when
//     unreferenced; shared cover kept; same-key re-set kept; clear recycles
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { EXPORT_FORMAT_VERSION, recycleCoverIfUnreferenced } from "../functions/api/_lib.js";
import { onRequestGet as orphansGet } from "../functions/api/orphans.js";
import { onRequestGet as exportGet } from "../functions/api/export.js";
import { onRequestPost as importPost } from "../functions/api/import.js";
import { onRequestPost as backfillPost } from "../functions/api/backfill-covers.js";
import { onRequestPatch as detailPatch } from "../functions/api/links/[id].js";

const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const SECRET = "test-batch3-secret-for-unit-tests-only";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);

// Fake D1 over node:sqlite (same pattern as tests-batch2-unit.mjs) +
// mocked R2 with head/get/put/delete/list (list paginates at 2 objects
// per call regardless of the requested limit, to exercise the cursor loop).
function makeEnv({ seed = true } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);
  const covers = new Map(); // key -> { bytes, size, uploaded, contentType }
  if (seed) {
    for (let i = 1; i <= 26; i++) {
      const chinese = i <= 3;
      const coverKey = i <= 3 ? `covers/170000000000${i}-abc${i}.jpg` : null;
      db.prepare("INSERT INTO links (id, url, title, cover_key, cover_url, rating, favorite, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(i, `https://example.com/b3/${i}`, chinese ? `中文标题 ${i} 国语` : `标题 ${i}`,
          coverKey, coverKey ? `/api/covers/${encodeURIComponent(coverKey)}` : null, (i % 5) + 1, i % 3 === 0 ? 1 : 0,
          new Date(Date.now() - i * 1000).toISOString());
      db.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, 1)").run(i);
      if (chinese) db.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, 2)").run(i);
    }
  }
  const stmt = (sql, params) => ({
    sql, params,
    bind: (...p) => stmt(sql, p),
    async first() {
      const row = db.prepare(sql).get(...params);
      return row === undefined ? null : row;
    },
    async all() {
      return { results: db.prepare(sql).all(...params) };
    },
    async run() {
      const info = db.prepare(sql).run(...params);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: info.changes } };
    },
  });
  const env = {
    COVER_SIGN_SECRET: SECRET,
    COVERS: {
      async head(key) { return covers.has(key) ? { size: covers.get(key).size } : null; },
      async get(key) {
        const c = covers.get(key);
        if (!c) return null;
        return { arrayBuffer: async () => c.bytes, httpMetadata: { contentType: c.contentType } };
      },
      async put(key, v, o) {
        const bytes = v instanceof Uint8Array ? v : new Uint8Array(v);
        covers.set(key, { bytes, size: bytes.byteLength, uploaded: new Date(), contentType: o?.httpMetadata?.contentType || "image/jpeg" });
      },
      async delete(key) { covers.delete(key); },
      async list({ limit = 1000, cursor } = {}) {
        // Deliberately paginate at 2 per call to prove the cursor loop.
        const keys = [...covers.keys()].sort();
        const start = cursor ? Number(cursor) : 0;
        const page = keys.slice(start, start + 2);
        return {
          objects: page.map((k) => ({ key: k, size: covers.get(k).size, uploaded: covers.get(k).uploaded })),
          truncated: start + 2 < keys.length,
          cursor: String(start + 2),
        };
      },
    },
    DB: {
      prepare(sql) { return stmt(sql, []); },
      async batch(stmts) {
        db.exec("BEGIN");
        try {
          for (const s of stmts) db.prepare(s.sql).run(...s.params);
          db.exec("COMMIT");
        } catch (e) {
          try { db.exec("ROLLBACK"); } catch {}
          throw e;
        }
        return [];
      },
    },
    _db: db,
    _covers: covers,
  };
  return env;
}

const getCtx = (env, url, { method = "GET", body = undefined, params = {} } = {}) => ({
  env,
  params,
  request: new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }),
});
async function readJson(res) { return JSON.parse(await res.text()); }
function putCover(env, key, size = 100) {
  env._covers.set(key, { bytes: new Uint8Array(size).fill(7), size, uploaded: new Date(), contentType: "image/jpeg" });
}

// ---- orphans ---------------------------------------------------------------
test("B3-U1 orphans: shared key referenced, 2 orphans listed with sizes, no missing", async () => {
  const env = makeEnv({ seed: false });
  const db = env._db;
  db.prepare("INSERT INTO links (id, url, title, cover_key) VALUES (1, 'https://example.com/o/1', 'a', 'covers/1-aaa.jpg')").run();
  db.prepare("INSERT INTO links (id, url, title, cover_key) VALUES (2, 'https://example.com/o/2', 'b', 'covers/1-aaa.jpg')").run();
  db.prepare("INSERT INTO links (id, url, title, cover_key) VALUES (3, 'https://example.com/o/3', 'c', 'covers/2-bbb.jpg')").run();
  putCover(env, "covers/1-aaa.jpg", 100);
  putCover(env, "covers/2-bbb.jpg", 200);
  putCover(env, "covers/9-orphan1.jpg", 50);
  putCover(env, "covers/9-orphan2.png", 70);
  const data = await readJson(await orphansGet(getCtx(env, "http://x/api/orphans")));
  assert.equal(data.ok, true);
  assert.equal(data.referencedCount, 2);
  assert.equal(data.referencedLinkCount, 3);
  assert.equal(data.r2Count, 4);
  assert.equal(data.orphanCount, 2);
  assert.equal(data.orphanTotalSize, 120);
  assert.deepEqual(data.orphans.map((o) => o.key).sort(), ["covers/9-orphan1.jpg", "covers/9-orphan2.png"]);
  assert.equal(data.missingCount, 0);
  assert.deepEqual(data.missing, []);
  // Report-only: nothing was deleted.
  assert.equal(env._covers.size, 4);
});
test("B3-U2 orphans: D1 reference with no R2 object is reported as missing", async () => {
  const env = makeEnv({ seed: false });
  const db = env._db;
  db.prepare("INSERT INTO links (id, url, title, cover_key) VALUES (1, 'https://example.com/o/1', 'a', 'covers/5-gone.jpg')").run();
  db.prepare("INSERT INTO links (id, url, title) VALUES (2, 'https://example.com/o/2', 'b')").run();
  const data = await readJson(await orphansGet(getCtx(env, "http://x/api/orphans")));
  assert.equal(data.orphanCount, 0);
  assert.equal(data.r2Count, 0);
  assert.equal(data.missingCount, 1);
  assert.deepEqual(data.missing, [{ linkId: 1, coverKey: "covers/5-gone.jpg" }]);
});
test("B3-U3 orphans: empty library, empty bucket -> all zeros", async () => {
  const env = makeEnv({ seed: false });
  const data = await readJson(await orphansGet(getCtx(env, "http://x/api/orphans")));
  assert.equal(data.orphanCount, 0);
  assert.equal(data.missingCount, 0);
  assert.equal(data.r2Count, 0);
  assert.equal(data.referencedCount, 0);
});

// ---- export: version + chunked pagination ----------------------------------
test("B3-U4 export: version/format/total fields, 250 rows in stable order, tags correct", async () => {
  const env = makeEnv({ seed: false });
  const db = env._db;
  for (let i = 1; i <= 250; i++) {
    db.prepare("INSERT INTO links (id, url, title, created_at) VALUES (?, ?, ?, ?)")
      .run(i, `https://example.com/b3e/${i}`, `标题 ${i}`, new Date(Date.now() - (250 - i) * 1000).toISOString());
    db.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, 1)").run(i);
  }
  let prepares = 0;
  const realPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => { prepares++; return realPrepare(sql); };
  const res = await exportGet(getCtx(env, "http://x/api/export"));
  const data = await readJson(res);
  assert.equal(res.status, 200);
  assert.equal(data.format, "link-collection-backup");
  assert.equal(data.version, EXPORT_FORMAT_VERSION);
  assert.equal(data.version, 1);
  assert.equal(data.total, 250);
  assert.equal(data.links.length, 250);
  assert.equal(data.links[0].url, "https://example.com/b3e/1");
  assert.equal(data.links[249].url, "https://example.com/b3e/250");
  assert.deepEqual(data.links[0].tags, ["中出"]);
  assert.equal(typeof data.exportedAt, "string");
  // COUNT(1) + 3 pages of 100 + 3 batched tag queries (250 ids / 100).
  assert.equal(prepares, 7, `got ${prepares} prepares`);
});
test("B3-U5 export: old contract fields unchanged for the 26-link library", async () => {
  const env = makeEnv();
  const data = await readJson(await exportGet(getCtx(env, "http://x/api/export")));
  assert.equal(data.links.length, 26);
  const l1 = data.links.find((l) => l.url === "https://example.com/b3/1");
  assert.deepEqual(Object.keys(l1).sort(), [
    "coverBlobKey", "coverFetchUrl", "coverUrl", "createdAt", "favorite",
    "note", "rating", "seen", "seenAt", "title", "tags", "url", "watchLater",
  ].sort());
  assert.equal(l1.coverBlobKey, "covers/1700000000001-abc1.jpg");
  assert.deepEqual(l1.tags, ["中出", "中文对白"]);
});

// ---- import: version gate ----------------------------------------------------
test("B3-U6 import: no version (legacy) and version 1 import fine; version 2 rejected, DB untouched", async () => {
  const env = makeEnv({ seed: false });
  const link = { url: "https://example.com/v/1", title: "v1", tags: ["中出"] };
  const r1 = await importPost(getCtx(env, "http://x/api/import", { method: "POST", body: { mode: "merge", links: [link] } }));
  assert.equal(r1.status, 200);
  assert.equal((await readJson(r1)).imported, 1);
  const r2 = await importPost(getCtx(env, "http://x/api/import", { method: "POST", body: { mode: "merge", version: 1, links: [{ url: "https://example.com/v/2", title: "v2", tags: ["中出"] }] } }));
  assert.equal(r2.status, 200);
  assert.equal((await readJson(r2)).imported, 1);
  const r3 = await importPost(getCtx(env, "http://x/api/import", { method: "POST", body: { mode: "merge", version: 2, links: [{ url: "https://example.com/v/3", title: "v3", tags: ["中出"] }] } }));
  assert.equal(r3.status, 400);
  assert.match((await readJson(r3)).error, /版本 2 不支持/);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM links").get().n, 2);
});

// ---- backfill: stubbed fetch -------------------------------------------------
// good/N   -> HTML page with og:title + og:image (fetchable PNG)
// bad/N    -> HTML page with no og tags and no <title> (metadata fails)
// titled/N -> HTML page with <title> but no og:image (metadata ok, no cover -> skipped)
// boom/N   -> fetch throws (network error)
function stubFetchForBackfill(tracker) {
  const prev = globalThis.fetch;
  globalThis.fetch = async (url) => {
    tracker.inFlight++;
    tracker.maxInFlight = Math.max(tracker.maxInFlight, tracker.inFlight);
    try {
      await new Promise((r) => setTimeout(r, 5));
      const u = String(url);
      const m = u.match(/^https:\/\/example\.com\/(good|bad|titled|boom)\/(\d+)$/);
      if (m && m[1] === "boom") throw new Error("network down");
      if (m && m[1] === "bad") {
        // No og tags AND no <title>: fetchMetadata finds neither title
        // nor cover -> { ok: false } -> the link lands in `failed`.
        return new Response(new Blob(["<html><head></head><body>no og, no title</body></html>"]).stream(),
          { status: 200, headers: { "content-type": "text/html" } });
      }
      if (m && m[1] === "titled") {
        return new Response(new Blob(["<html><head><title>只有标题没有图</title></head><body>text</body></html>"]).stream(),
          { status: 200, headers: { "content-type": "text/html" } });
      }
      if (m && m[1] === "good") {
        return new Response(new Blob([`<html><head><meta property="og:title" content="好标题 ${m[2]}"><meta property="og:image" content="https://cdn.example.com/img${m[2]}.jpg"></head></html>`]).stream(),
          { status: 200, headers: { "content-type": "text/html" } });
      }
      if (/^https:\/\/cdn\.example\.com\/img\d+\.jpg$/.test(u)) {
        return new Response(new Blob([PNG]).stream(), { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response(null, { status: 404 });
    } finally {
      tracker.inFlight--;
    }
  };
  return () => { globalThis.fetch = prev; };
}
function seedBackfill(env, kinds) {
  // kinds: array of "good" | "bad" | "boom", one link per entry, ids 1..n
  const db = env._db;
  kinds.forEach((k, i) => {
    db.prepare("INSERT INTO links (id, url, title) VALUES (?, ?, ?)").run(i + 1, `https://example.com/${k}/${i + 1}`, `链接 ${i + 1}`);
  });
}

test("B3-U7 backfill: bounded batch, cursor resume, concurrency cap, failure isolation", async () => {
  const env = makeEnv({ seed: false });
  // ids 1-5 good, 6-10 bad, 11-25 good
  seedBackfill(env, [...Array(5).fill("good"), ...Array(5).fill("bad"), ...Array(15).fill("good")]);
  const tracker = { inFlight: 0, maxInFlight: 0 };
  const restore = stubFetchForBackfill(tracker);
  try {
    const r1 = await readJson(await backfillPost(getCtx(env, "http://x/api/backfill-covers", {
      method: "POST", body: { limit: 10, concurrency: 3 },
    })));
    assert.equal(r1.attempted, 10);
    assert.equal(r1.filled, 5);
    assert.equal(r1.failed.length, 5);
    assert.deepEqual(r1.failed.map((f) => f.id), [6, 7, 8, 9, 10]);
    assert.equal(r1.skipped, 0);
    assert.equal(r1.totalMissing, 25);
    assert.equal(r1.nextCursor, 10);
    assert.equal(r1.hasMore, true);
    assert.equal(r1.remainingMissing, 15);
    assert.ok(tracker.maxInFlight <= 3, `max in flight ${tracker.maxInFlight} exceeds cap 3`);
    assert.ok(tracker.maxInFlight > 1, "pool actually ran concurrently");
    // Filled links now have covers in D1; failed ones still coverless.
    assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM links WHERE cover_key IS NOT NULL").get().n, 5);
    assert.equal(env._db.prepare("SELECT cover_key FROM links WHERE id = 6").get().cover_key, null);

    const r2 = await readJson(await backfillPost(getCtx(env, "http://x/api/backfill-covers", {
      method: "POST", body: { limit: 10, afterId: r1.nextCursor },
    })));
    assert.equal(r2.attempted, 10);
    assert.equal(r2.filled, 10);
    assert.equal(r2.failed.length, 0);
    assert.equal(r2.nextCursor, 20);
    assert.equal(r2.hasMore, true);
    assert.equal(r2.remainingMissing, 5);

    const r3 = await readJson(await backfillPost(getCtx(env, "http://x/api/backfill-covers", {
      method: "POST", body: { limit: 10, afterId: r2.nextCursor },
    })));
    assert.equal(r3.attempted, 5);
    assert.equal(r3.filled, 5);
    assert.equal(r3.hasMore, false);
    assert.equal(r3.remainingMissing, 0);
    assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM links WHERE cover_key IS NOT NULL").get().n, 20);
  } finally { restore(); }
});
test("B3-U8 backfill: fetch throw on one link is isolated; title-only link is skipped, not failed; defaults apply with empty body", async () => {
  const env = makeEnv({ seed: false });
  seedBackfill(env, ["good", "boom", "good", "titled"]);
  const tracker = { inFlight: 0, maxInFlight: 0 };
  const restore = stubFetchForBackfill(tracker);
  try {
    const r = await readJson(await backfillPost(getCtx(env, "http://x/api/backfill-covers", { method: "POST", body: {} })));
    assert.equal(r.attempted, 4);
    assert.equal(r.filled, 2);
    assert.equal(r.failed.length, 1);
    assert.equal(r.failed[0].id, 2);
    assert.equal(r.skipped, 1, "title-only link counts as skipped, not failed");
    assert.equal(r.hasMore, false);
    assert.ok(tracker.maxInFlight <= 3);
    // Fresh run without a cursor retries the failed link (still coverless);
    // the skipped link is also still coverless and retried.
    const r2 = await readJson(await backfillPost(getCtx(env, "http://x/api/backfill-covers", { method: "POST", body: {} })));
    assert.equal(r2.attempted, 2);
    assert.equal(r2.failed.length, 1);
    assert.equal(r2.skipped, 1);
  } finally { restore(); }
});
test("B3-U9 backfill: limit/concurrency clamped; nothing missing -> attempted 0, hasMore false", async () => {
  const env = makeEnv(); // seeded 26, 3 with covers, 23 without
  const tracker = { inFlight: 0, maxInFlight: 0 };
  const restore = stubFetchForBackfill(tracker);
  try {
    // limit 999 clamps to 50; concurrency 99 clamps to 5. All 23 missing
    // links are example.com/b3/N -> stub 404s -> all fail, none abort.
    const r = await readJson(await backfillPost(getCtx(env, "http://x/api/backfill-covers", {
      method: "POST", body: { limit: 999, concurrency: 99 },
    })));
    assert.equal(r.attempted, 23);
    assert.equal(r.filled, 0);
    assert.equal(r.failed.length, 23);
    assert.equal(r.hasMore, false);
    assert.ok(tracker.maxInFlight <= 5, `max in flight ${tracker.maxInFlight}`);
  } finally { restore(); }
  const env2 = makeEnv({ seed: false });
  env2._db.prepare("INSERT INTO links (id, url, title, cover_key) VALUES (1, 'https://example.com/x', 'x', 'covers/1-a.jpg')").run();
  const r2 = await readJson(await backfillPost(getCtx(env2, "http://x/api/backfill-covers", { method: "POST", body: {} })));
  assert.equal(r2.attempted, 0);
  assert.equal(r2.filled, 0);
  assert.equal(r2.hasMore, false);
  assert.equal(r2.totalMissing, 0);
});

// ---- recycling -----------------------------------------------------------------
test("B3-U10 PATCH cover replace: old unreferenced cover deleted, new cover kept, flag true", async () => {
  const env = makeEnv();
  putCover(env, "covers/1700000000001-abc1.jpg", 100); // old cover of link 1
  putCover(env, "covers/999-newkey.jpg", 100); // pre-uploaded replacement
  const res = await detailPatch(getCtx(env, "http://x/api/links/1", {
    method: "PATCH", params: { id: "1" }, body: { coverKey: "covers/999-newkey.jpg" },
  }));
  assert.equal(res.status, 200);
  const data = await readJson(res);
  assert.equal(data.link.coverBlobKey, "covers/999-newkey.jpg");
  assert.equal(data.oldCoverRecycled, true);
  assert.equal(env._covers.has("covers/1700000000001-abc1.jpg"), false, "old file deleted");
  assert.equal(env._covers.has("covers/999-newkey.jpg"), true, "new file kept");
});
test("B3-U11 PATCH cover replace: old cover shared by another link is NOT deleted", async () => {
  const env = makeEnv();
  const db = env._db;
  // Link 2 also references link 1's cover key.
  db.prepare("UPDATE links SET cover_key = 'covers/1700000000001-abc1.jpg', cover_url = '/api/covers/covers%2F1700000000001-abc1.jpg' WHERE id = 2").run();
  putCover(env, "covers/1700000000001-abc1.jpg", 100);
  putCover(env, "covers/999-newkey.jpg", 100);
  const res = await detailPatch(getCtx(env, "http://x/api/links/1", {
    method: "PATCH", params: { id: "1" }, body: { coverKey: "covers/999-newkey.jpg" },
  }));
  assert.equal(res.status, 200);
  const data = await readJson(res);
  assert.equal(data.oldCoverRecycled, false);
  assert.equal(env._covers.has("covers/1700000000001-abc1.jpg"), true, "shared file kept");
  assert.equal(db.prepare("SELECT cover_key FROM links WHERE id = 2").get().cover_key, "covers/1700000000001-abc1.jpg");
});
test("B3-U12 PATCH cover clear recycles the old file; same-key re-set and non-cover PATCH do not", async () => {
  const env = makeEnv();
  putCover(env, "covers/1700000000001-abc1.jpg", 100);
  const r1 = await detailPatch(getCtx(env, "http://x/api/links/1", {
    method: "PATCH", params: { id: "1" }, body: { coverKey: null },
  }));
  assert.equal(r1.status, 200);
  assert.equal((await readJson(r1)).oldCoverRecycled, true);
  assert.equal(env._covers.has("covers/1700000000001-abc1.jpg"), false);

  const env2 = makeEnv();
  putCover(env2, "covers/1700000000001-abc1.jpg", 100);
  const r2 = await detailPatch(getCtx(env2, "http://x/api/links/1", {
    method: "PATCH", params: { id: "1" }, body: { coverKey: "covers/1700000000001-abc1.jpg" },
  }));
  assert.equal(r2.status, 200);
  const d2 = await readJson(r2);
  assert.equal(d2.oldCoverRecycled, undefined, "same key: no recycle flag at all");
  assert.equal(env2._covers.has("covers/1700000000001-abc1.jpg"), true, "live cover never deleted");

  const r3 = await detailPatch(getCtx(env2, "http://x/api/links/1", {
    method: "PATCH", params: { id: "1" }, body: { title: "只改标题" },
  }));
  assert.equal(r3.status, 200);
  assert.equal((await readJson(r3)).oldCoverRecycled, undefined);
  assert.equal(env2._covers.has("covers/1700000000001-abc1.jpg"), true);
});
test("B3-U13 recycleCoverIfUnreferenced: unreferenced -> true; referenced -> false; delete throw -> false", async () => {
  const env = makeEnv();
  putCover(env, "covers/1-aaa.jpg", 10);
  env._db.prepare("UPDATE links SET cover_key = 'covers/1-aaa.jpg' WHERE id = 1").run();
  assert.equal(await recycleCoverIfUnreferenced(env, "covers/1-aaa.jpg", 2), false, "referenced by link 1");
  assert.equal(env._covers.has("covers/1-aaa.jpg"), true);
  assert.equal(await recycleCoverIfUnreferenced(env, "covers/1-aaa.jpg", 1), true, "no other reference");
  assert.equal(env._covers.has("covers/1-aaa.jpg"), false);
  assert.equal(await recycleCoverIfUnreferenced(env, null, 1), false);
  assert.equal(await recycleCoverIfUnreferenced(env, "covers/nope.jpg", 1), true, "delete of a missing key still succeeds");

  const env2 = makeEnv();
  putCover(env2, "covers/2-bbb.jpg", 10);
  env2.COVERS.delete = async () => { throw new Error("R2 down"); };
  assert.equal(await recycleCoverIfUnreferenced(env2, "covers/2-bbb.jpg", 1), false);
  assert.equal(env2._covers.has("covers/2-bbb.jpg"), true, "failed delete leaves the file");
});
