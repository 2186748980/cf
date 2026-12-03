// Batch 1 handler-level fault-injection tests (T32 mid-batch failure,
// T34 id-conflict retry). Runs the real import.js handler against a
// node:sqlite-backed fake D1 with a batch() that can be told to fail.
// Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { onRequestPost } from "../functions/api/import.js";

const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

function makeEnv({ failBatchAt = null, failBatchMessage = "boom" } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  let batchCalls = 0;
  let mainBatchCalls = 0;
  const covers = new Map();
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
    DB: {
      prepare(sql) {
        return stmt(sql, []);
      },
      async batch(stmts) {
        batchCalls++;
        // Only MAIN batches (links/link_tags writes) count for fault
        // injection; the tag-prep batch (INSERT INTO tags) is separate.
        const isMain = stmts.some((s) => /^(INSERT INTO links|DELETE FROM links|DELETE FROM link_tags|INSERT OR IGNORE INTO link_tags)/.test(s.sql));
        if (isMain) {
          mainBatchCalls++;
          if (failBatchAt !== null && mainBatchCalls === failBatchAt) {
            throw new Error(failBatchMessage);
          }
        }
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
    COVERS: {
      async put(key, bytes, opts) { covers.set(key, { bytes, opts }); },
      async head(key) { return covers.has(key) ? {} : null; },
      async get(key) { return covers.has(key) ? { body: covers.get(key).bytes } : null; },
    },
    _db: db,
    _covers: covers,
    _batchCalls: () => batchCalls,
  };
  return env;
}

function req(body) {
  const text = JSON.stringify(body);
  return {
    headers: new Map([["content-length", String(Buffer.byteLength(text))]]),
    body: new Blob([text]).stream(),
  };
}
async function callImport(env, body) {
  const res = await onRequestPost({ env, request: req(body) });
  return { status: res.status, data: JSON.parse(await res.text()) };
}
function makeLink(i, tags = ["t1"]) {
  return { url: `https://example.com/fault/${i}`, title: `link ${i}`, tags, rating: 3 };
}

test("T32 mid-batch failure: honest partial report, no rollback of committed batches", async () => {
  const env = makeEnv({ failBatchAt: 2, failBatchMessage: "D1_ERROR: simulated outage" });
  const links = Array.from({ length: 500 }, (_, i) => makeLink(i + 1, ["t1", "t2"]));
  const { status, data } = await callImport(env, { mode: "replace", links, confirmed: true });
  assert.equal(status, 500);
  assert.equal(data.atomic, false);
  // 85 statements total (2 DELETE + 63 links + 20 link_tags) = 2 batches.
  // Batch 1 = 2 DELETEs + 48 links statements x 8 rows = 384 links committed.
  assert.equal(data.completedBatches, 1);
  assert.equal(data.imported, 384);
  assert.equal(data.batches, 2);
  const n = env._db.prepare("SELECT COUNT(*) AS n FROM links").get().n;
  assert.equal(n, 384, "committed batches stay committed");
  assert.deepEqual(data.orphanCoverKeys, []);
});

test("T34 id-conflict retry: first batch fails with UNIQUE links.id, retry succeeds", async () => {
  const env = makeEnv({ failBatchAt: 1, failBatchMessage: "D1_ERROR: UNIQUE constraint failed: links.id" });
  const links = Array.from({ length: 26 }, (_, i) => makeLink(i + 1));
  const { status, data } = await callImport(env, { mode: "merge", links });
  assert.equal(status, 200);
  assert.equal(data.imported, 26);
  assert.equal(data.atomic, true);
  const n = env._db.prepare("SELECT COUNT(*) AS n FROM links").get().n;
  assert.equal(n, 26);
  assert.equal(env._batchCalls(), 3, "tag-prep batch + one failed main batch + one retry batch");
});

test("T32 id-conflict retry exhausted: second failure is an honest 500", async () => {
  const env = makeEnv({ failBatchAt: null });
  // Fail the first TWO MAIN batch calls with an id conflict (the tag-prep
  // batch is call #1 overall but is not a main batch).
  let mainCalls = 0;
  const origBatch = env.DB.batch.bind(env.DB);
  env.DB.batch = async (stmts) => {
    const isMain = stmts.some((s) => /^(INSERT INTO links|DELETE FROM links|DELETE FROM link_tags|INSERT OR IGNORE INTO link_tags)/.test(s.sql));
    if (isMain) {
      mainCalls++;
      if (mainCalls <= 2) throw new Error("D1_ERROR: UNIQUE constraint failed: links.id");
    }
    return origBatch(stmts);
  };
  const links = Array.from({ length: 10 }, (_, i) => makeLink(i + 1));
  const { status, data } = await callImport(env, { mode: "merge", links });
  assert.equal(status, 500);
  assert.equal(data.imported, 0);
  assert.equal(data.atomic, false);
  const n = env._db.prepare("SELECT COUNT(*) AS n FROM links").get().n;
  assert.equal(n, 0, "nothing committed");
});
