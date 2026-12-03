// Shared test harness for the Batch 5 suite (and the consolidated
// Batch 1–4 suites). Node built-ins only: node:sqlite-backed fake D1
// + mocked R2 + stubbed fetch. All data is synthetic (example.com);
// nothing here ever touches production D1/R2 or the network.
//
// The fake D1 mirrors Cloudflare D1 semantics that the handlers rely on:
//   - foreign keys ON (D1 enforces them always-on, incl. ON DELETE CASCADE)
//   - batch() runs its statements inside one transaction: any failure
//     rolls the whole batch back, like D1 (see schema.sql RV-01 note)
//   - prepare()/batch() counting + SQL capture for the N+1 / query-count
//     assertions in the Batch 2 suite
//   - optional fault injection: failBatchAt / failBatchMessage makes the
//     Nth main batch throw, for the mid-failure tests
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

export const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

// Test-only secrets. These are NOT production values — they exist only so
// the HMAC signing code has a key to work with in-process.
export const SECRET = "test-batch5-secret-for-unit-tests-only";
export const API_KEY = "test-batch5-api-key-for-unit-tests-only";

// 1x1 PNG / minimal JPEG, for cover fixtures.
export const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
export const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(20),
]);
export const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(20),
]);
export const GIF_BYTES = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(20)]);
export const TEXT_BYTES = Buffer.from("hello world, not an image");

// Seed a 26-link library with the production library's SHAPE (not its
// data): every link tagged 中出 (26), 素人 on 7, 中文对白 on 3, covers on
// the 3 Chinese links. URLs/titles are synthetic example.com entries.
export function seed26(db) {
  db.prepare("INSERT OR IGNORE INTO tags (name) VALUES ('素人')").run();
  for (let i = 1; i <= 26; i++) {
    const chinese = i <= 3;
    const coverKey = chinese ? `covers/170000000000${i}-abc${i}.jpg` : null;
    db.prepare(
      "INSERT INTO links (id, url, title, cover_key, cover_url, rating, favorite, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      i,
      `https://example.com/seed/${i}`,
      chinese ? `中文标题 ${i} 国语` : `标题 ${i}`,
      coverKey,
      coverKey ? `/api/covers/${encodeURIComponent(coverKey)}` : null,
      (i % 5) + 1,
      i % 3 === 0 ? 1 : 0,
      new Date(Date.now() - i * 1000).toISOString()
    );
    db.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, 1)").run(i);
    if (i <= 7) db.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, 3)").run(i);
    if (chinese) db.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, 2)").run(i);
  }
}

export function makeEnv({ seed = true, failBatchAt = null, failBatchMessage = "boom" } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);
  const counters = { prepare: 0, batch: 0, run: 0 };
  const seenSql = [];
  const covers = new Map(); // key -> { bytes, size, uploaded, contentType }
  if (seed) seed26(db);

  const stmt = (sql, params) => ({
    sql,
    params,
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

  let batchCalls = 0;
  let mainBatchCalls = 0;
  const env = {
    API_KEY,
    COVER_SIGN_SECRET: SECRET,
    COVERS: {
      async head(key) {
        return covers.has(key) ? { size: covers.get(key).size } : null;
      },
      async get(key) {
        const c = covers.get(key);
        if (!c) return null;
        // `body` is what the cover-serve handler streams back; arrayBuffer
        // is what the export handler reads. Both point at the same bytes.
        return {
          body: c.bytes,
          arrayBuffer: async () => c.bytes,
          httpMetadata: { contentType: c.contentType },
        };
      },
      async put(key, v, o) {
        const bytes = v instanceof Uint8Array ? v : new Uint8Array(v);
        covers.set(key, {
          bytes,
          size: bytes.byteLength,
          uploaded: new Date(),
          contentType: o?.httpMetadata?.contentType || "image/jpeg",
        });
      },
      async delete(key) {
        covers.delete(key);
      },
      async list({ limit = 1000, cursor } = {}) {
        // Deliberately paginate at 2 per call to exercise the cursor loop
        // in the orphans handler, regardless of the requested limit.
        const keys = [...covers.keys()].sort();
        const start = cursor ? Number(cursor) : 0;
        const page = keys.slice(start, start + 2);
        return {
          objects: page.map((k) => ({
            key: k,
            size: covers.get(k).size,
            uploaded: covers.get(k).uploaded,
          })),
          truncated: start + 2 < keys.length,
          cursor: String(start + 2),
        };
      },
    },
    DB: {
      prepare(sql) {
        counters.prepare++;
        seenSql.push(sql);
        return stmt(sql, []);
      },
      async batch(stmts) {
        counters.batch++;
        batchCalls++;
        for (const s of stmts) seenSql.push(s.sql);
        const isMain = stmts.some((s) =>
          /^(INSERT INTO links|DELETE FROM links|DELETE FROM link_tags|INSERT OR IGNORE INTO link_tags|UPDATE links)/.test(
            s.sql
          )
        );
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
          try {
            db.exec("ROLLBACK");
          } catch {}
          throw e;
        }
        return [];
      },
    },
    _db: db,
    _covers: covers,
    _counters: counters,
    _seenSql: seenSql,
    _batchCalls: () => batchCalls,
    _mainBatchCalls: () => mainBatchCalls,
  };
  return env;
}

// Pre-seed an R2 object (as if a cover had been uploaded earlier).
export function putCover(env, key, size = 100, bytes = null) {
  const b = bytes || new Uint8Array(size).fill(7);
  env._covers.set(key, { bytes: b, size: b.byteLength, uploaded: new Date(), contentType: "image/jpeg" });
  return key;
}

export const getCtx = (env, url, { method = "GET", body = undefined, params = {}, headers = {} } = {}) => ({
  env,
  params,
  request: new Request(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }),
});

export async function readJson(res) {
  return JSON.parse(await res.text());
}

// Temporarily replace global fetch; returns a restore function.
export function stubFetch(handler) {
  const prev = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = prev;
  };
}

export function resp(status, headers, bodyBytes) {
  const body = bodyBytes == null ? null : new Blob([bodyBytes]).stream();
  return new Response(body, { status, headers });
}

// One synthetic importable link (Space export shape).
export function makeImportLink(i, { tags = ["中出"], title = null, chinese = false, cover = false } = {}) {
  return {
    url: `https://example.com/import/${i}`,
    title: title || (chinese ? `中文测试标题 ${i} 国语` : `测试链接 ${i}`),
    tags,
    rating: (i % 5) + 1,
    note: `note ${i}`,
    favorite: i % 3 === 0,
    watchLater: false,
    seen: false,
    seenAt: null,
    createdAt: new Date(Date.now() - i * 1000).toISOString(),
    coverBlobKey: null,
    coverUrl: null,
    coverFetchUrl: null,
    ...(cover ? { coverData: `data:image/png;base64,${PNG_1X1_B64}` } : {}),
  };
}

export function countLinks(env) {
  return env._db.prepare("SELECT COUNT(*) AS n FROM links").get().n;
}
export function countLinkTags(env) {
  return env._db.prepare("SELECT COUNT(*) AS n FROM link_tags").get().n;
}
export function linkTagRows(env, linkId) {
  return env._db.prepare("SELECT tag_id FROM link_tags WHERE link_id = ? ORDER BY tag_id").all(linkId);
}
