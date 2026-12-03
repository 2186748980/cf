// Batch 3 integration tests against local `wrangler pages dev --local`.
// Synthetic data only. NEVER run against production.
// Usage: node tests/integration/batch3-live.mjs   (server must be up on 127.0.0.1:8789)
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
const pngDataUrl = `data:image/png;base64,${PNG_1X1}`;
function makeLink(i, { tags = ["中出"], chinese = false, cover = false } = {}) {
  return {
    url: `https://example.com/batch3-test/${i}`,
    title: chinese ? `中文测试标题 ${i} 国语` : `测试链接 ${i}`,
    tags, rating: (i % 5) + 1, note: `note ${i}`,
    favorite: i % 3 === 0, watchLater: false, seen: false, seenAt: null,
    createdAt: new Date(Date.now() - i * 1000).toISOString(),
    coverBlobKey: null, coverUrl: null, coverFetchUrl: null,
    ...(cover ? { coverData: pngDataUrl } : {}),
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
async function orphans() {
  return api("/api/orphans");
}

console.log("== B3-I1 orphan endpoint: report-only, counts, auth ==");
{
  await replaceWith(seed26());
  eq("B3-I1 seed 26", await count(), 26);
  const o1 = await orphans();
  eq("B3-I1 orphans 200", o1.status, 200);
  eq("B3-I1 referencedCount 3", o1.data?.referencedCount, 3);
  // Delta-based: the local R2 bucket may already hold orphans from
  // earlier test runs (replace wipes D1, not R2), so assert deltas.
  const baseOrphans = o1.data?.orphanCount;
  const baseR2 = o1.data?.r2Count;
  eq("B3-I1 missingCount 0", o1.data?.missingCount, 0);
  eq("B3-I1 no key 401", (await api("/api/orphans", { key: null })).status, 401);
  eq("B3-I1 wrong key 401", (await api("/api/orphans", { key: "wrong-key" })).status, 401);

  // Upload a cover without attaching it -> exactly 1 more orphan, reported not deleted.
  const up = await api("/api/upload-cover", { method: "POST", body: { dataUrl: pngDataUrl } });
  eq("B3-I1 upload 200", up.status, 200);
  const orphanKey = up.data.coverKey;
  const o2 = await orphans();
  eq("B3-I1 orphanCount +1 after stray upload", o2.data?.orphanCount, baseOrphans + 1);
  eq("B3-I1 r2Count +1", o2.data?.r2Count, baseR2 + 1);
  check("B3-I1 orphan key listed", (o2.data?.orphans || []).some((o) => o.key === orphanKey));
  check("B3-I1 orphan has size", (o2.data?.orphans || []).find((o) => o.key === orphanKey)?.size > 0);
  // A second report changes nothing (still report-only).
  const o3 = await orphans();
  eq("B3-I1 report is stable", o3.data?.orphanCount, baseOrphans + 1);

  // Attach the orphan to a coverless link -> orphanCount back to baseline.
  const list = await api("/api/links");
  const bare = list.data.links.find((l) => !l.coverBlobKey);
  const p = await api(`/api/links/${bare.id}`, { method: "PATCH", body: { coverKey: orphanKey } });
  eq("B3-I1 attach orphan 200", p.status, 200);
  const o4 = await orphans();
  eq("B3-I1 orphanCount back to baseline after attach", o4.data?.orphanCount, baseOrphans);
  eq("B3-I1 referencedCount 4 after attach", o4.data?.referencedCount, 4);
}

console.log("== B3-I2 PATCH recycling live: old file deleted, shared file kept ==");
{
  await replaceWith(seed26());
  const baseline = await orphans();
  const baseR2 = baseline.data?.r2Count;
  const baseOrphans = baseline.data?.orphanCount;
  eq("B3-I2 baseline referencedCount 3", baseline.data?.referencedCount, 3);
  // Replace link 1's cover with a fresh upload: old file must be deleted.
  const up = await api("/api/upload-cover", { method: "POST", body: { dataUrl: pngDataUrl } });
  const newKey = up.data.coverKey;
  const oldKey = (await api("/api/links/1")).data.link.coverBlobKey;
  const p = await api("/api/links/1", { method: "PATCH", body: { coverKey: newKey } });
  eq("B3-I2 replace 200", p.status, 200);
  eq("B3-I2 oldCoverRecycled true", p.data?.oldCoverRecycled, true);
  eq("B3-I2 new cover stored", p.data?.link?.coverBlobKey, newKey);
  const after = await orphans();
  eq("B3-I2 r2Count back to baseline (old deleted, new kept)", after.data?.r2Count, baseR2);
  eq("B3-I2 orphanCount unchanged", after.data?.orphanCount, baseOrphans);
  eq("B3-I2 referencedCount still 3", after.data?.referencedCount, 3);
  // The old key is really gone: signing it now 404s (sign checks R2
  // existence), while the new key still signs and loads.
  const signOld = await api("/api/covers/sign", { method: "POST", body: { keys: [oldKey] } });
  eq("B3-I2 signing the deleted old key 404s", signOld.status, 404);
  const signedNew = p.data.link.cover;
  eq("B3-I2 new signed cover 200", (await api(signedNew, { key: null })).status, 200);

  // Share link 1's key with link 2 (link 2's own old key A2 is
  // unreferenced after this, so it is recycled). Then replace link 1
  // again: the shared key must survive because link 2 still references it.
  const sharedKey = newKey;
  const p2 = await api("/api/links/2", { method: "PATCH", body: { coverKey: sharedKey } });
  eq("B3-I2 share cover 200", p2.status, 200);
  eq("B3-I2 link2 old key recycled", p2.data?.oldCoverRecycled, true);
  const oMid = await orphans();
  eq("B3-I2 r2Count baseline-1 after sharing (A2 deleted)", oMid.data?.r2Count, baseR2 - 1);
  eq("B3-I2 referencedCount 2 while shared", oMid.data?.referencedCount, 2);
  const up2 = await api("/api/upload-cover", { method: "POST", body: { dataUrl: pngDataUrl } });
  const p3 = await api("/api/links/1", { method: "PATCH", body: { coverKey: up2.data.coverKey } });
  eq("B3-I2 shared oldCoverRecycled false", p3.data?.oldCoverRecycled, false);
  const oShared = await orphans();
  eq("B3-I2 r2Count baseline after shared replace", oShared.data?.r2Count, baseR2);
  eq("B3-I2 referencedCount 3 after shared replace", oShared.data?.referencedCount, 3);
  eq("B3-I2 orphanCount unchanged after shared replace", oShared.data?.orphanCount, baseOrphans);
  // Clear link 2's cover (it held the shared key alone now) -> recycled.
  const p4 = await api("/api/links/2", { method: "PATCH", body: { coverKey: null } });
  eq("B3-I2 clear shared cover recycles", p4.data?.oldCoverRecycled, true);
  const oEnd = await orphans();
  eq("B3-I2 r2Count baseline-1 after clear", oEnd.data?.r2Count, baseR2 - 1);
  eq("B3-I2 referencedCount 2 after clear", oEnd.data?.referencedCount, 2);
}

console.log("== B3-I3 export version + import version gate ==");
{
  await replaceWith(seed26());
  const exp = await api("/api/export");
  eq("B3-I3 export 200", exp.status, 200);
  eq("B3-I3 version 1", exp.data?.version, 1);
  eq("B3-I3 format field", exp.data?.format, "link-collection-backup");
  eq("B3-I3 total 26", exp.data?.total, 26);
  eq("B3-I3 links 26", exp.data?.links.length, 26);
  check("B3-I3 exportedAt present", typeof exp.data?.exportedAt === "string");
  // Importing our own version-1 export round-trips (merge: all skipped).
  const r1 = await api("/api/import", { method: "POST", body: { mode: "merge", version: 1, links: exp.data.links } });
  eq("B3-I3 version-1 merge imported 0", r1.data?.imported, 0);
  eq("B3-I3 version-1 merge skipped 26", r1.data?.skipped, 26);
  // Version 2 rejected, DB untouched.
  const r2 = await api("/api/import", { method: "POST", body: { mode: "merge", version: 2, links: [makeLink(999)] } });
  eq("B3-I3 version-2 rejected 400", r2.status, 400);
  check("B3-I3 version-2 error mentions version", /版本 2 不支持/.test(r2.data?.error || ""));
  eq("B3-I3 count still 26", await count(), 26);
  // Legacy export without a version still imports.
  const legacy = exp.data.links.map(({ coverData, ...rest }) => rest);
  const r3 = await api("/api/import", { method: "POST", body: { mode: "merge", links: legacy } });
  eq("B3-I3 legacy no-version merge ok", r3.status, 200);
}

console.log("== B3-I4 backfill resume live (offline env: all fetches fail, mechanics still provable) ==");
{
  await replaceWith(seed26());
  // 23 coverless links. Default limit 10 -> 3 batches via cursor.
  const b1 = await api("/api/backfill-covers", { method: "POST", body: {} });
  eq("B3-I4 batch1 200", b1.status, 200);
  eq("B3-I4 batch1 attempted 10", b1.data?.attempted, 10);
  eq("B3-I4 batch1 filled 0 offline", b1.data?.filled, 0);
  eq("B3-I4 batch1 failed 10", b1.data?.failed.length, 10);
  eq("B3-I4 batch1 totalMissing 23", b1.data?.totalMissing, 23);
  eq("B3-I4 batch1 hasMore true", b1.data?.hasMore, true);
  check("B3-I4 batch1 nextCursor is a link id", typeof b1.data?.nextCursor === "number" && b1.data.nextCursor > 0);
  eq("B3-I4 batch1 remainingMissing 13", b1.data?.remainingMissing, 13);
  const b2 = await api("/api/backfill-covers", { method: "POST", body: { afterId: b1.data.nextCursor } });
  eq("B3-I4 batch2 attempted 10", b2.data?.attempted, 10);
  eq("B3-I4 batch2 hasMore true", b2.data?.hasMore, true);
  eq("B3-I4 batch2 remainingMissing 3", b2.data?.remainingMissing, 3);
  const b3 = await api("/api/backfill-covers", { method: "POST", body: { afterId: b2.data.nextCursor } });
  eq("B3-I4 batch3 attempted 3", b3.data?.attempted, 3);
  eq("B3-I4 batch3 hasMore false", b3.data?.hasMore, false);
  eq("B3-I4 batch3 remainingMissing 0", b3.data?.remainingMissing, 0);
  check("B3-I4 all 23 ids attempted exactly once across batches",
    b1.data.failed.length + b2.data.failed.length + b3.data.failed.length === 23 &&
    new Set([...b1.data.failed, ...b2.data.failed, ...b3.data.failed].map((f) => f.id)).size === 23);
  // Custom limit respected, and a failed backfill changes nothing in R2.
  const oBefore = (await orphans()).data;
  const b4 = await api("/api/backfill-covers", { method: "POST", body: { limit: 5 } });
  eq("B3-I4 limit 5 attempted 5", b4.data?.attempted, 5);
  eq("B3-I4 limit 5 hasMore true", b4.data?.hasMore, true);
  // Still 26 links, none gained a cover offline, nothing deleted.
  eq("B3-I4 count still 26", await count(), 26);
  const oAfter = (await orphans()).data;
  eq("B3-I4 orphan report unchanged by failed backfill", oAfter?.orphanCount, oBefore?.orphanCount);
}

console.log(`\n==== BATCH3 INTEGRATION RESULT: ${pass} passed, ${fail} failed ====`);
if (failures.length) console.log("failures:", failures.join(" | "));
process.exit(fail ? 1 : 0);
