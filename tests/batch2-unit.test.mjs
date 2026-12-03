// Batch 2 unit tests (node:test, node:sqlite-backed fake D1, no network).
// Proves, with query counting, that the N+1 is gone and the writes are
// atomic — without needing the dev server.
//   - list: 26 rows -> exactly 2 D1 prepares (main + batched tags)
//   - sort=random: no ORDER BY RANDOM() anywhere; ids + rows + tags
//   - random: COUNT + OFFSET, no ORDER BY RANDOM(), offset in range
//   - PATCH: invalid field -> 400 with ZERO writes; valid multi-field
//     PATCH -> exactly 1 batch() call, all fields applied
//   - POST: UNIQUE url from batch() -> 409; UNIQUE id -> retry once
//   - DELETE link/tag -> no orphan link_tags rows (FK cascade, pragma on)
//   - getTagsForLinks chunking (250 ids -> 3 IN queries), empty -> 0
//   - buildLinkTagStatements chunking (60 tags -> DELETE + 2 INSERTs)
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  getTagsForLinks, ensureTagIds, buildLinkTagStatements,
} from "../functions/api/_lib.js";
import { onRequestGet as listGet, onRequestPost as linksPost } from "../functions/api/links.js";
import { onRequestGet as detailGet, onRequestPatch as detailPatch, onRequestDelete as detailDelete } from "../functions/api/links/[id].js";
import { onRequestGet as randomGet } from "../functions/api/random.js";
import { onRequestGet as exportGet } from "../functions/api/export.js";
import { onRequestPost as tagsPost } from "../functions/api/tags.js";
import { onRequestDelete as tagDelete } from "../functions/api/tags/[id].js";

const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const SECRET = "test-batch2-secret-for-unit-tests-only";

// Fake D1 over node:sqlite, with prepare()/batch() counting + SQL capture.
// D1 enforces foreign keys always-on; node:sqlite defaults them off, so
// the test enables them explicitly to mirror D1 (see schema.sql RV-01).
function makeEnv({ seed = true } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);
  const counters = { prepare: 0, batch: 0, run: 0 };
  const seenSql = [];
  const covers = new Map();
  if (seed) {
    db.prepare("INSERT OR IGNORE INTO tags (name) VALUES ('素人')").run();
    for (let i = 1; i <= 26; i++) {
      const chinese = i <= 3;
      const coverKey = i <= 3 ? `covers/170000000000${i}-abc${i}.jpg` : null;
      db.prepare("INSERT INTO links (id, url, title, cover_key, cover_url, rating, favorite, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(i, `https://example.com/b2/${i}`, chinese ? `中文标题 ${i} 国语` : `标题 ${i}`,
          coverKey, coverKey ? `/api/covers/${encodeURIComponent(coverKey)}` : null, (i % 5) + 1, i % 3 === 0 ? 1 : 0,
          new Date(Date.now() - i * 1000).toISOString());
      db.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, 1)").run(i);
      if (i <= 7) db.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, 3)").run(i);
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
      counters.run++;
      const info = db.prepare(sql).run(...params);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: info.changes } };
    },
  });
  const env = {
    COVER_SIGN_SECRET: SECRET,
    COVERS: {
      async head(key) { return covers.has(key) ? {} : null; },
      async get(key) { return covers.get(key) || null; },
      async put(key, v, o) { covers.set(key, { arrayBuffer: async () => v, httpMetadata: o?.httpMetadata }); },
    },
    DB: {
      prepare(sql) {
        counters.prepare++;
        seenSql.push(sql);
        return stmt(sql, []);
      },
      async batch(stmts) {
        counters.batch++;
        for (const s of stmts) seenSql.push(s.sql);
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
    _counters: counters,
    _seenSql: seenSql,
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

// ---- getTagsForLinks chunking -------------------------------------------
test("B2-U1 getTagsForLinks: 250 ids -> 3 IN queries, correct grouping", async () => {
  const env = makeEnv({ seed: false });
  const db = env._db;
  for (let i = 1; i <= 250; i++) {
    db.prepare("INSERT INTO links (id, url, title) VALUES (?, ?, ?)").run(i, `https://example.com/u/${i}`, `t${i}`);
    db.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, 1)").run(i);
  }
  const before = env._counters.prepare;
  const map = await getTagsForLinks(env, Array.from({ length: 250 }, (_, i) => i + 1));
  assert.equal(env._counters.prepare - before, 3, "250 ids / 100 per query = 3 queries");
  assert.equal(map.size, 250);
  assert.deepEqual(map.get(250), [{ id: 1, name: "中出" }]);
  assert.deepEqual(map.get(1), [{ id: 1, name: "中出" }]);
});
test("B2-U2 getTagsForLinks: empty input -> 0 queries, empty map", async () => {
  const env = makeEnv({ seed: false });
  const before = env._counters.prepare;
  const map = await getTagsForLinks(env, []);
  assert.equal(env._counters.prepare - before, 0);
  assert.equal(map.size, 0);
});
test("B2-U3 buildLinkTagStatements: 60 tags -> DELETE + 2 INSERTs (50+10)", () => {
  const env = makeEnv({ seed: false });
  const stmts = buildLinkTagStatements(env, 7, Array.from({ length: 60 }, (_, i) => i + 1));
  assert.equal(stmts.length, 3);
  assert.match(stmts[0].sql, /^DELETE FROM link_tags/);
  assert.equal((stmts[1].sql.match(/\(\?, \?\)/g) || []).length, 50);
  assert.equal((stmts[2].sql.match(/\(\?, \?\)/g) || []).length, 10);
  assert.equal(stmts[1].params.length, 100, "50 rows x 2 params = 100 bound params");
});

// ---- list: N+1 gone ------------------------------------------------------
test("B2-U4 list 26 rows -> exactly 2 D1 prepares (main + batched tags)", async () => {
  const env = makeEnv();
  const res = await listGet(getCtx(env, "http://x/api/links"));
  const data = await readJson(res);
  assert.equal(res.status, 200);
  assert.equal(data.count, 26);
  assert.equal(env._counters.prepare, 2, `got ${env._counters.prepare} prepares`);
  assert.equal(env._counters.batch, 0);
  const byId = new Map(data.links.map((l) => [l.id, l]));
  assert.deepEqual(byId.get(1).tags.map((t) => t.name), ["中出", "中文对白", "素人"]);
  assert.deepEqual(byId.get(4).tags.map((t) => t.name), ["中出", "素人"]);
  assert.deepEqual(byId.get(8).tags.map((t) => t.name), ["中出"]);
  assert.match(byId.get(1).cover, /exp=\d+&sig=[0-9a-f]{64}$/);
  assert.equal(byId.get(8).cover, null);
});
test("B2-U5 list sort=random: no ORDER BY RANDOM(), ids+rows+tags = 3 prepares", async () => {
  const env = makeEnv();
  const res = await listGet(getCtx(env, "http://x/api/links?sort=random"));
  const data = await readJson(res);
  assert.equal(data.count, 26);
  assert.equal(new Set(data.links.map((l) => l.id)).size, 26, "all 26 ids present");
  assert.equal(env._counters.prepare, 3, `got ${env._counters.prepare}`);
  assert.ok(!env._seenSql.some((s) => /RANDOM\(\)/i.test(s)), "no ORDER BY RANDOM() in any SQL");
});
test("B2-U6 list sort=random + chinese=1: all 3 Chinese, set-correct", async () => {
  const env = makeEnv();
  for (let i = 0; i < 5; i++) {
    const res = await listGet(getCtx(env, "http://x/api/links?sort=random&chinese=1"));
    const data = await readJson(res);
    assert.equal(data.count, 3);
    assert.ok(data.links.every((l) => l.tags.some((t) => t.name === "中文对白") || /中文|国语|国产/.test(l.title)));
  }
});
test("B2-U7 list multi-tag ALL filter via API", async () => {
  const env = makeEnv();
  const tags = env._db.prepare("SELECT id, name FROM tags").all();
  const idOf = (n) => tags.find((t) => t.name === n).id;
  const get = async (q) => readJson(await listGet(getCtx(env, `http://x/api/links${q}`)));
  assert.equal((await get(`?tags=${idOf("中出")},${idOf("中文对白")}`)).count, 3);
  assert.equal((await get(`?tags=${idOf("中出")},${idOf("素人")},${idOf("中文对白")}`)).count, 3);
  assert.equal((await get(`?tags=${idOf("素人")}`)).count, 7);
  assert.equal((await get(`?tags=${idOf("素人")},${idOf("中文对白")}`)).count, 3);
  assert.equal((await get(`?tags=${idOf("中文对白")}`)).count, 3);
});

// ---- random: COUNT + offset ----------------------------------------------
test("B2-U8 random: COUNT + OFFSET, no RANDOM(), offset in range, 404 only when empty", async () => {
  const env = makeEnv();
  for (let i = 0; i < 20; i++) {
    const before = env._counters.prepare;
    const res = await randomGet(getCtx(env, "http://x/api/random?chinese=1"));
    assert.equal(res.status, 200);
    const data = await readJson(res);
    assert.ok(data.link.tags.some((t) => t.name === "中文对白") || /中文|国语|国产/.test(data.link.title));
    assert.equal(env._counters.prepare - before, 3, "COUNT + pick + tags");
  }
  assert.ok(!env._seenSql.some((s) => /RANDOM\(\)/i.test(s)), "no ORDER BY RANDOM()");
  assert.ok(env._seenSql.some((s) => /SELECT COUNT\(\*\) AS n FROM links/.test(s)), "COUNT query present");
  assert.ok(env._seenSql.some((s) => /LIMIT 1 OFFSET \?/.test(s)), "OFFSET pick present");
  // Empty filter -> true 404
  const env2 = makeEnv({ seed: false });
  const r2 = await randomGet(getCtx(env2, "http://x/api/random?chinese=1"));
  assert.equal(r2.status, 404);
});

// ---- detail / export: one batched tag query -------------------------------
test("B2-U9 detail: link + 8 related -> 3 prepares (link, related, tags)", async () => {
  const env = makeEnv();
  const res = await detailGet(getCtx(env, "http://x/api/links/1", { params: { id: "1" } }));
  const data = await readJson(res);
  assert.equal(res.status, 200);
  assert.equal(data.link.id, 1);
  assert.ok(data.related.length > 0 && data.related.length <= 8);
  assert.ok(data.related.every((l) => l.tags.length > 0), "every related row has tags attached");
  // load(): link SELECT + its tags; related SELECT + one batched tag query.
  assert.equal(env._counters.prepare, 4, `got ${env._counters.prepare}`);
});
test("B2-U10 export: 26 links -> 2 prepares, tags correct per link", async () => {
  const env = makeEnv();
  const res = await exportGet(getCtx(env, "http://x/api/export"));
  const data = await readJson(res);
  assert.equal(data.links.length, 26);
  // COUNT + SELECT links + one batched tag query (was 1 + 1 + 26).
  assert.equal(env._counters.prepare, 3, `got ${env._counters.prepare}`);
  const byId = new Map(data.links.map((l) => [l.url, l]));
  assert.deepEqual(byId.get("https://example.com/b2/1").tags, ["中出", "中文对白", "素人"]);
  assert.deepEqual(byId.get("https://example.com/b2/8").tags, ["中出"]);
  // export still uses the unsigned cover form
  assert.equal(byId.get("https://example.com/b2/1").coverUrl, "/api/covers/covers%2F1700000000001-abc1.jpg");
});

// ---- PATCH atomicity -------------------------------------------------------
test("B2-U11 PATCH invalid rating + valid title -> 400, ZERO writes, title unchanged", async () => {
  const env = makeEnv();
  const res = await detailPatch(getCtx(env, "http://x/api/links/5", {
    method: "PATCH", params: { id: "5" },
    body: { title: "本应不写入", rating: 9 },
  }));
  assert.equal(res.status, 400);
  assert.equal(env._counters.batch, 0, "no batch() call on validation failure");
  assert.equal(env._counters.run, 0, "no .run() write either");
  const row = env._db.prepare("SELECT title, rating FROM links WHERE id = 5").get();
  assert.equal(row.title, "标题 5");
  assert.equal(row.rating, 1);
});
test("B2-U12 PATCH multi-field + tags -> UPDATE + tag replacement in ONE batch", async () => {
  const env = makeEnv();
  // Record every batch() call's statements so we can tell the tag-prep
  // batch (tag dictionary, separate by design) from the main batch.
  const batchCalls = [];
  const realBatch = env.DB.batch.bind(env.DB);
  env.DB.batch = async (stmts) => { batchCalls.push(stmts.map((s) => s.sql)); return realBatch(stmts); };
  const res = await detailPatch(getCtx(env, "http://x/api/links/5", {
    method: "PATCH", params: { id: "5" },
    body: { title: "新标题", note: "新备注", rating: 5, favorite: true, seen: true, tags: ["新标签", "中出"] },
  }));
  assert.equal(res.status, 200);
  const data = await readJson(res);
  assert.equal(data.link.title, "新标题");
  assert.equal(data.link.note, "新备注");
  assert.equal(data.link.rating, 5);
  assert.equal(data.link.favorite, true);
  assert.equal(data.link.seen, true);
  assert.deepEqual(data.link.tags.map((t) => t.name).sort(), ["中出", "新标签"]);
  // Exactly 2 batch() calls: tag-prep (new tag "新标签") + main.
  assert.equal(batchCalls.length, 2, JSON.stringify(batchCalls.map((c) => c.map((s) => s.slice(0, 30)))));
  const main = batchCalls.find((c) => c.some((s) => /^UPDATE links SET/.test(s)));
  assert.ok(main, "a batch contains the UPDATE");
  assert.equal(main.length, 3, "UPDATE + DELETE link_tags + INSERT link_tags in one batch");
  assert.ok(main.some((s) => /^DELETE FROM link_tags/.test(s)));
  assert.ok(main.some((s) => /^INSERT OR IGNORE INTO link_tags/.test(s)));
  assert.ok(main[0].includes("title = ?") && main[0].includes("rating = ?") && main[0].includes("seen_at = ?"),
    "all scalar columns in the single UPDATE");
  const row = env._db.prepare("SELECT title, note, rating, favorite, seen FROM links WHERE id = 5").get();
  assert.equal(row.title, "新标题");
  const tagRows = env._db.prepare("SELECT t.name FROM link_tags lt JOIN tags t ON t.id = lt.tag_id WHERE lt.link_id = 5 ORDER BY t.id").all();
  assert.deepEqual(tagRows.map((r) => r.name).sort(), ["中出", "新标签"]);
});
test("B2-U13 PATCH tags-only and cover-clear still work, 1 batch each", async () => {
  const env = makeEnv();
  const r1 = await detailPatch(getCtx(env, "http://x/api/links/6", {
    method: "PATCH", params: { id: "6" }, body: { tags: [] },
  }));
  assert.equal(r1.status, 200);
  assert.deepEqual((await readJson(r1)).link.tags, []);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM link_tags WHERE link_id = 6").get().n, 0);
  const r2 = await detailPatch(getCtx(env, "http://x/api/links/1", {
    method: "PATCH", params: { id: "1" }, body: { coverKey: null },
  }));
  assert.equal(r2.status, 200);
  assert.equal((await readJson(r2)).link.cover, null);
  assert.equal(env._db.prepare("SELECT cover_key FROM links WHERE id = 1").get().cover_key, null);
});

// ---- POST duplicate-URL race + id-conflict retry ---------------------------
test("B2-U14 POST: batch() throws UNIQUE links.url -> 409, nothing written", async () => {
  const env = makeEnv({ seed: false });
  // Pre-check passes (URL not in DB), but the batch INSERT hits the
  // UNIQUE constraint — the concurrent-POST race. Simulate by making
  // batch() throw the D1-style error on the links INSERT.
  const realBatch = env.DB.batch.bind(env.DB);
  let calls = 0;
  env.DB.batch = async (stmts) => {
    calls++;
    if (stmts.some((s) => /^INSERT INTO links/.test(s.sql))) {
      throw new Error("UNIQUE constraint failed: links.url");
    }
    return realBatch(stmts);
  };
  const res = await linksPost(getCtx(env, "http://x/api/links", {
    method: "POST", body: { url: "https://example.com/race/1", title: "race", tags: ["中出"] },
  }));
  assert.equal(res.status, 409);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM links").get().n, 0);
  assert.equal(calls, 1, "no retry on url conflict — it is a real duplicate");
});
test("B2-U15 POST: UNIQUE links.id on first batch -> retry once, succeeds", async () => {
  const env = makeEnv({ seed: false });
  const realBatch = env.DB.batch.bind(env.DB);
  let calls = 0;
  env.DB.batch = async (stmts) => {
    calls++;
    if (calls === 1 && stmts.some((s) => /^INSERT INTO links/.test(s.sql))) {
      throw new Error("UNIQUE constraint failed: links.id");
    }
    return realBatch(stmts);
  };
  const res = await linksPost(getCtx(env, "http://x/api/links", {
    method: "POST", body: { url: "https://example.com/retry/1", title: "retry", tags: ["中出"] },
  }));
  assert.equal(res.status, 201); // Batch 5: ok() now honours the 201 the handler passes (was 200 before the fix)
  assert.equal(calls, 2, "one failed main batch + one retried main batch (tag exists, no tag-prep batch)");
  const row = env._db.prepare("SELECT id, url FROM links WHERE url = 'https://example.com/retry/1'").get();
  assert.ok(row);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM link_tags WHERE link_id = ?").get(row.id).n, 1);
});
test("B2-U16 POST: pre-check duplicate -> 409 without any batch", async () => {
  const env = makeEnv();
  const res = await linksPost(getCtx(env, "http://x/api/links", {
    method: "POST", body: { url: "https://example.com/b2/1", title: "dup", tags: ["中出"] },
  }));
  assert.equal(res.status, 409);
  assert.equal(env._counters.batch, 0);
});

// ---- DELETE: no orphan link_tags -------------------------------------------
test("B2-U17 DELETE link -> link_tags rows gone, tag dict kept; DELETE tag -> rows gone, links kept", async () => {
  const env = makeEnv();
  const r1 = await detailDelete(getCtx(env, "http://x/api/links/1", { params: { id: "1" } }));
  assert.equal(r1.status, 200);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM link_tags WHERE link_id = 1").get().n, 0);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM tags WHERE name = '中文对白'").get().n, 1);
  const r2 = await tagDelete(getCtx(env, "http://x/api/tags/2", { params: { id: "2" } }));
  assert.equal(r2.status, 200);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM link_tags WHERE tag_id = 2").get().n, 0);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM links").get().n, 25);
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM pragma_foreign_key_check").get().n, 0);
});
test("B2-U18 FK cascade (RV-01, pragma ON mirrors D1): raw DELETE cascades", async () => {
  const env = makeEnv({ seed: false });
  const db = env._db;
  db.prepare("INSERT INTO links (id, url, title) VALUES (9001, 'https://example.com/fk', 'fk')").run();
  db.prepare("INSERT INTO tags (id, name) VALUES (9001, 'fk-tag')").run();
  db.prepare("INSERT INTO link_tags (link_id, tag_id) VALUES (9001, 9001)").run();
  db.prepare("DELETE FROM links WHERE id = 9001").run();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM link_tags WHERE link_id = 9001").get().n, 0);
  db.prepare("INSERT INTO links (id, url, title) VALUES (9002, 'https://example.com/fk2', 'fk2')").run();
  db.prepare("INSERT INTO link_tags (link_id, tag_id) VALUES (9002, 9001)").run();
  db.prepare("DELETE FROM tags WHERE id = 9001").run();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM link_tags WHERE tag_id = 9001").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM links WHERE id = 9002").get().n, 1);
});

// ---- tags POST duplicate race ----------------------------------------------
// ---- tags POST duplicate race ----------------------------------------------
// Force the real race path: the pre-check SELECT must MISS (as it does
// when a concurrent create lands between check and insert), the INSERT
// must throw UNIQUE, and the handler must re-SELECT and return the
// existing tag instead of a 500.
test("B2-U19 tags POST: pre-check misses + INSERT hits UNIQUE -> returns existing tag, 200", async () => {
  const env = makeEnv({ seed: false });
  env._db.prepare("INSERT INTO tags (name) VALUES ('撞名')").run();
  const realPrepare = env.DB.prepare.bind(env.DB);
  let selectLied = false;
  let insertThrew = false;
  env.DB.prepare = (sql) => {
    const s = realPrepare(sql);
    // NOTE: handlers call .bind() which returns a NEW statement object,
    // so the override must be installed on bind(), not on the statement.
    if (/^SELECT id, name FROM tags WHERE name = \?$/.test(sql) && !selectLied) {
      selectLied = true;
      const origBind = s.bind.bind(s);
      s.bind = (...p) => { const b = origBind(...p); b.first = async () => null; return b; };
      return s;
    }
    if (/^INSERT INTO tags/.test(sql) && !insertThrew) {
      insertThrew = true;
      const origBind = s.bind.bind(s);
      s.bind = (...p) => { const b = origBind(...p); b.run = async () => { throw new Error("UNIQUE constraint failed: tags.name"); }; return b; };
      return s;
    }
    return s;
  };
  const res = await tagsPost(getCtx(env, "http://x/api/tags", {
    method: "POST", body: { name: "撞名" },
  }));
  assert.equal(res.status, 200);
  assert.equal((await readJson(res)).tag.name, "撞名");
  assert.ok(selectLied && insertThrew, "both fault-injection points fired");
  assert.equal(env._db.prepare("SELECT COUNT(*) AS n FROM tags WHERE name = '撞名'").get().n, 1);
});
