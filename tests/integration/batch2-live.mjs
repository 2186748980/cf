// Batch 2 integration tests against local `wrangler pages dev --local`.
// Synthetic data only. NEVER run against production.
// Usage: node tests/integration/batch2-live.mjs   (server must be up on 127.0.0.1:8789)
import { readFileSync } from "node:fs";

const BASE = "http://127.0.0.1:8789";
const devVars = readFileSync(new URL("../../.dev.vars", import.meta.url), "utf8");
const KEY = devVars.match(/^API_KEY=(.*)$/m)[1].trim();

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name} ${extra}`); }
}
function eq(name, a, b) { check(name, a === b, `(got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }

async function api(path, { method = "GET", body = undefined, key = KEY } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}) },
    body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, data, text };
}

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
function makeLink(i, { tags = ["中出"], title = null, chinese = false, cover = false } = {}) {
  return {
    url: `https://example.com/batch2-test/${i}`,
    title: title || (chinese ? `中文测试标题 ${i} 国语` : `测试链接 ${i}`),
    tags, rating: (i % 5) + 1, note: `note ${i}`,
    favorite: i % 3 === 0, watchLater: false, seen: false,
    seenAt: null, createdAt: new Date(Date.now() - i * 1000).toISOString(),
    coverBlobKey: null, coverUrl: null, coverFetchUrl: null,
    ...(cover ? { coverData: `data:image/png;base64,${PNG_1X1}` } : {}),
  };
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
async function replaceWith(links) {
  return api("/api/import", { method: "POST", body: { mode: "replace", links, confirmed: true } });
}
async function count() {
  const r = await api("/api/export");
  return r.data ? r.data.links.length : -1;
}
async function tagIdByName(name) {
  const t = await api("/api/tags");
  return t.data.tags.find((x) => x.name === name)?.id;
}
const LINK_KEYS = ["cover", "coverBlobKey", "coverUrl", "createdAt", "favorite", "healthCheckedAt",
  "healthStatus", "id", "note", "rating", "seen", "seenAt", "tags", "title", "url", "watchLater"];

console.log("== B2-I0 reset + seed ==");
{
  const r = await replaceWith([]);
  eq("B2-I0 reset ok", r.status, 200);
  eq("B2-I0 count 0", await count(), 0);
  const s = await api("/api/import", { method: "POST", body: { mode: "merge", links: seed26() } });
  eq("B2-I0 seed 26", s.data?.imported, 26);
}

console.log("== B2-I1 response shape (byte-shape-compatible with Batch 1) ==");
{
  const list = await api("/api/links");
  eq("B2-I1 list 26", list.data?.count, 26);
  const keysOk = (list.data?.links || []).every((l) => JSON.stringify(Object.keys(l).sort()) === JSON.stringify(LINK_KEYS));
  check("B2-I1 list item keys exactly Batch 1 shape", keysOk);
  const tagShapeOk = (list.data?.links || []).every((l) => l.tags.every((t) => JSON.stringify(Object.keys(t).sort()) === '["id","name"]'));
  check("B2-I1 tags are [{id,name}]", tagShapeOk);
  const l1 = list.data.links.find((l) => l.url === "https://example.com/batch2-test/1");
  check("B2-I1 link 1 tags all three", JSON.stringify(l1.tags.map((t) => t.name).sort()) === JSON.stringify(["中出", "中文对白", "素人"]));
  check("B2-I1 link 1 cover signed", /^\/api\/covers\/covers%2F[^?]+\?exp=\d+&sig=[0-9a-f]{64}$/.test(l1.cover || ""));
  check("B2-I1 link 1 coverUrl stays unsigned", l1.coverUrl === `/api/covers/${encodeURIComponent(l1.coverBlobKey)}`);
  const l8 = list.data.links.find((l) => l.url === "https://example.com/batch2-test/8");
  check("B2-I1 link 8 tags only 中出", JSON.stringify(l8.tags.map((t) => t.name)) === '["中出"]');
  eq("B2-I1 link 8 no cover", l8.cover, null);
  const det = await api(`/api/links/${l1.id}`);
  eq("B2-I1 detail keys", JSON.stringify(Object.keys(det.data?.link || {}).sort()), JSON.stringify(LINK_KEYS));
  check("B2-I1 detail related all have tags", (det.data?.related || []).every((r) => r.tags.length > 0));
  check("B2-I1 detail related keys shape", (det.data?.related || []).every((r) => JSON.stringify(Object.keys(r).sort()) === JSON.stringify(LINK_KEYS)));
}

console.log("== B2-I2 multi-tag ALL filter (list) ==");
{
  const zhongchu = await tagIdByName("中出");
  const suren = await tagIdByName("素人");
  const zhongwen = await tagIdByName("中文对白");
  eq("B2-I2 中出+中文对白 = 3", (await api(`/api/links?tags=${zhongchu},${zhongwen}`)).data?.count, 3);
  eq("B2-I2 three tags = 3", (await api(`/api/links?tags=${zhongchu},${suren},${zhongwen}`)).data?.count, 3);
  eq("B2-I2 素人 = 7", (await api(`/api/links?tags=${suren}`)).data?.count, 7);
  eq("B2-I2 素人+中文对白 = 3", (await api(`/api/links?tags=${suren},${zhongwen}`)).data?.count, 3);
  eq("B2-I2 中文对白 = 3", (await api(`/api/links?tags=${zhongwen}`)).data?.count, 3);
  const all = await api(`/api/links?tags=${zhongchu},${zhongwen}`);
  check("B2-I2 ALL results really have both tags",
    (all.data?.links || []).every((l) => l.tags.some((t) => t.name === "中出") && l.tags.some((t) => t.name === "中文对白")));
}

console.log("== B2-I3 export tag correctness ==");
{
  const exp = await api("/api/export");
  eq("B2-I3 export 26", exp.data?.links.length, 26);
  const byUrl = new Map(exp.data.links.map((l) => [l.url, l]));
  check("B2-I3 export link 1 tags", JSON.stringify(byUrl.get("https://example.com/batch2-test/1").tags.sort()) === JSON.stringify(["中出", "中文对白", "素人"]));
  check("B2-I3 export link 8 tags", JSON.stringify(byUrl.get("https://example.com/batch2-test/8").tags) === '["中出"]');
  check("B2-I3 export cover keys kept", byUrl.get("https://example.com/batch2-test/1").coverBlobKey?.startsWith("covers/"));
  eq("B2-I3 export coverUrl unsigned", byUrl.get("https://example.com/batch2-test/1").coverUrl, `/api/covers/${encodeURIComponent(byUrl.get("https://example.com/batch2-test/1").coverBlobKey)}`);
}

console.log("== B2-I4 random: chinese 50x, tags ALL, distribution, sort=random ==");
{
  let fake404 = 0, badPick = 0;
  for (let i = 0; i < 50; i++) {
    const r = await api("/api/random?chinese=1");
    if (r.status === 404) fake404++;
    else if (!(r.data.link.tags.some((t) => t.name === "中文对白") || /中文|国语|国产/.test(r.data.link.title || ""))) badPick++;
  }
  eq("B2-I4 chinese random fake 404s = 0", fake404, 0);
  eq("B2-I4 chinese random bad picks = 0", badPick, 0);
  const zhongchu = await tagIdByName("中出");
  const zhongwen = await tagIdByName("中文对白");
  let ok23 = true;
  for (let i = 0; i < 20; i++) {
    const r = await api(`/api/random?tags=${zhongchu},${zhongwen}&chinese=1`);
    if (r.status !== 200) { ok23 = false; break; }
    const names = r.data.link.tags.map((t) => t.name);
    if (!names.includes("中出") || !names.includes("中文对白")) { ok23 = false; break; }
  }
  check("B2-I4 random + tags ALL + chinese", ok23);
  const seenIds = new Set();
  for (let i = 0; i < 50; i++) {
    const r = await api("/api/random");
    if (r.status !== 200) { check("B2-I4 random no-filter 200", false, `status ${r.status}`); break; }
    seenIds.add(r.data.link.id);
  }
  check("B2-I4 random no-filter sees >= 10 distinct ids in 50 draws", seenIds.size >= 10, `saw ${seenIds.size}`);
  // sort=random list: same set, random order, chinese filter respected
  const first = await api("/api/links?sort=random");
  eq("B2-I4 sort=random count 26", first.data?.count, 26);
  const ids1 = first.data.links.map((l) => l.id);
  check("B2-I4 sort=random set complete", new Set(ids1).size === 26);
  let orderVaried = false;
  for (let i = 0; i < 9; i++) {
    const r = await api("/api/links?sort=random");
    if (JSON.stringify(r.data.links.map((l) => l.id)) !== JSON.stringify(ids1)) { orderVaried = true; break; }
  }
  check("B2-I4 sort=random order varies across calls", orderVaried);
  const cn = await api("/api/links?sort=random&chinese=1");
  eq("B2-I4 sort=random chinese count 3", cn.data?.count, 3);
  check("B2-I4 sort=random chinese all Chinese",
    (cn.data?.links || []).every((l) => l.tags.some((t) => t.name === "中文对白") || /中文|国语|国产/.test(l.title || "")));
}

console.log("== B2-I5 duplicate-URL race: 10 concurrent POSTs, same URL ==");
{
  const before = await count();
  const url = "https://example.com/batch2-race/1";
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    api("/api/links", { method: "POST", body: { url, title: "race", tags: ["中出"] } })));
  const okCount = results.filter((r) => r.status === 201).length; // Batch 5: create returns 201 (ok() fix)
  const conflictCount = results.filter((r) => r.status === 409).length;
  eq("B2-I5 exactly 1 success", okCount, 1);
  eq("B2-I5 exactly 9 conflicts", conflictCount, 9);
  check("B2-I5 no 500s", results.every((r) => r.status === 201 || r.status === 409), JSON.stringify(results.map((r) => r.status)));
  eq("B2-I5 count +1 only", await count(), before + 1);
  const created = results.find((r) => r.status === 201);
  check("B2-I5 winner has its tag", JSON.stringify(created.data?.link?.tags.map((t) => t.name)) === '["中出"]');
  // cleanup: delete the race winner
  const del = await api(`/api/links/${created.data.link.id}`, { method: "DELETE" });
  eq("B2-I5 cleanup delete 200", del.status, 200);
  eq("B2-I5 count back to 26", await count(), 26);
}

console.log("== B2-I6 PATCH atomicity ==");
{
  const list = await api("/api/links");
  const target = list.data.links.find((l) => l.url === "https://example.com/batch2-test/5");
  const bad = await api(`/api/links/${target.id}`, { method: "PATCH", body: { title: "本应不写入", rating: 9 } });
  eq("B2-I6 bad PATCH 400", bad.status, 400);
  const afterBad = await api(`/api/links/${target.id}`);
  eq("B2-I6 title unchanged after bad PATCH", afterBad.data?.link?.title, target.title);
  eq("B2-I6 rating unchanged after bad PATCH", afterBad.data?.link?.rating, target.rating);
  const good = await api(`/api/links/${target.id}`, {
    method: "PATCH",
    body: { title: "改后标题", note: "改后备注", rating: 5, favorite: true, tags: ["新标签二", "中出"] },
  });
  eq("B2-I6 good PATCH 200", good.status, 200);
  eq("B2-I6 title applied", good.data?.link?.title, "改后标题");
  eq("B2-I6 note applied", good.data?.link?.note, "改后备注");
  eq("B2-I6 rating applied", good.data?.link?.rating, 5);
  eq("B2-I6 favorite applied", good.data?.link?.favorite, true);
  check("B2-I6 tags replaced exactly",
    JSON.stringify(good.data?.link?.tags.map((t) => t.name).sort()) === JSON.stringify(["中出", "新标签二"]));
  // restore: put the original tags back (keeps the seed intact for later checks)
  const restore = await api(`/api/links/${target.id}`, {
    method: "PATCH", body: { title: target.title, note: target.note, rating: target.rating, favorite: target.favorite, tags: target.tags.map((t) => t.name) },
  });
  eq("B2-I6 restore 200", restore.status, 200);
  // bad coverKey must not clobber scalar fields either
  const badCover = await api(`/api/links/${target.id}`, { method: "PATCH", body: { title: "也不应写入", coverKey: "not-a-key" } });
  eq("B2-I6 bad coverKey 400", badCover.status, 400);
  const afterBadCover = await api(`/api/links/${target.id}`);
  eq("B2-I6 title unchanged after bad cover PATCH", afterBadCover.data?.link?.title, target.title);
}

console.log("== B2-I7 DELETE link/tag leave no orphans (via tag counts) ==");
{
  const tagsBefore = await api("/api/tags");
  const zhongwenCount = tagsBefore.data.tags.find((t) => t.name === "中文对白").count;
  eq("B2-I7 中文对白 count before = 3", zhongwenCount, 3);
  const list = await api("/api/links");
  const victim = list.data.links.find((l) => l.url === "https://example.com/batch2-test/1");
  const del = await api(`/api/links/${victim.id}`, { method: "DELETE" });
  eq("B2-I7 delete link 200", del.status, 200);
  eq("B2-I7 count 25", await count(), 25);
  const tagsAfter = await api("/api/tags");
  eq("B2-I7 中文对白 count after delete = 2", tagsAfter.data.tags.find((t) => t.name === "中文对白").count, 2);
  eq("B2-I7 素人 count after delete = 6", tagsAfter.data.tags.find((t) => t.name === "素人").count, 6);
  eq("B2-I7 中出 count after delete = 25", tagsAfter.data.tags.find((t) => t.name === "中出").count, 25);
  // restore the deleted link via merge import (its own cover is re-created
  // from the 1x1 PNG; the link itself is synthetic test data)
  const re = await api("/api/import", { method: "POST", body: { mode: "merge", links: [makeLink(1, { tags: ["中出", "素人", "中文对白"], chinese: true, cover: true })] } });
  eq("B2-I7 restore merged 1", re.data?.imported, 1);
  eq("B2-I7 count back to 26", await count(), 26);
  // delete a tag: links stay, associations go
  const zwId = await tagIdByName("中文对白");
  const delTag = await api(`/api/tags/${zwId}`, { method: "DELETE" });
  eq("B2-I7 delete tag 200", delTag.status, 200);
  eq("B2-I7 count still 26 after tag delete", await count(), 26);
  const listAfterTagDel = await api("/api/links");
  check("B2-I7 no link still lists 中文对白",
    (listAfterTagDel.data?.links || []).every((l) => !l.tags.some((t) => t.name === "中文对白")));
  check("B2-I7 tag gone from /api/tags",
    !(await api("/api/tags")).data.tags.some((t) => t.name === "中文对白"));
  // restore the tag + its 3 associations via merge of the 3 links
  const re2 = await api("/api/import", { method: "POST", body: { mode: "merge", links: [1, 2, 3].map((i) => makeLink(i, { tags: ["中出", "素人", "中文对白"], chinese: true })) } });
  eq("B2-I7 re-import 3 links skipped (already there)", re2.data?.skipped, 3);
  // merge skips existing URLs, so tags are NOT re-attached; use PATCH instead
  const listNow = await api("/api/links");
  for (const i of [1, 2, 3]) {
    const l = listNow.data.links.find((x) => x.url === `https://example.com/batch2-test/${i}`);
    const cur = l.tags.map((t) => t.name);
    if (!cur.includes("中文对白")) {
      const p = await api(`/api/links/${l.id}`, { method: "PATCH", body: { tags: [...cur, "中文对白"] } });
      check(`B2-I7 re-attach 中文对白 to link ${i}`, p.status === 200);
    }
  }
  const tagsFinal = await api("/api/tags");
  eq("B2-I7 中文对白 count restored = 3", tagsFinal.data.tags.find((t) => t.name === "中文对白")?.count, 3);
}

console.log("== B2-I8 concurrent tag creation: same new name ==");
{
  const name = "并发标签";
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    api("/api/tags", { method: "POST", body: { name } })));
  check("B2-I8 all 200/201", results.every((r) => r.status === 200 || r.status === 201), JSON.stringify(results.map((r) => r.status))); // first create 201, rest return existing 200
  const ids = new Set(results.map((r) => r.data?.tag?.id));
  eq("B2-I8 single tag id returned by all", ids.size, 1);
  const tags = await api("/api/tags");
  eq("B2-I8 exactly one tag with that name", tags.data.tags.filter((t) => t.name === name).length, 1);
  const tid = await tagIdByName(name);
  const del = await api(`/api/tags/${tid}`, { method: "DELETE" });
  eq("B2-I8 cleanup delete 200", del.status, 200);
}

console.log(`\n==== BATCH2 INTEGRATION RESULT: ${pass} passed, ${fail} failed ====`);
if (fail) { console.log("failures:", failures); process.exitCode = 1; }
