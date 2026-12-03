// Shared helpers for the link-collection Pages Functions.
// Files starting with "_" are not routed by Cloudflare Pages.
// Every API returns JSON { ok: true, ... } or { ok: false, error: "..." }.

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
export function ok(data = {}, status = 200) { return json({ ok: true, ...data }, status); }
export function fail(message, status = 400) { return json({ ok: false, error: message }, status); }

// ---------------------------------------------------------------------------
// URL validation / SSRF protection lives in _url.js; _lib.js only re-exports
// it so existing import paths (import.js, links.js, ...) do not change.
// ---------------------------------------------------------------------------
export {
  validatePublicUrl, fetchWithSafeRedirects, checkImageMagic,
  validateCoverKey, validateCoverKeyPath, isPrivateOrReservedIp,
  extractRawHost, parseIPv4Strict, parseIPv6,
} from "./_url.js";
import { fetchWithSafeRedirects, checkImageMagic, validateCoverKeyPath, validatePublicUrl } from "./_url.js";

// ---------------------------------------------------------------------------
// Streaming request-body size limit (Batch 1 Rev 2).
// NEVER read the whole body first and check the length afterwards — by then
// an oversized body has already consumed the memory. Content-Length is only
// an early-reject hint (it may be missing or lying); the streamed byte count
// is authoritative. On overflow the reader is cancelled immediately.
// Returns { ok: true, text } or { ok: false, status, reason }.
// ---------------------------------------------------------------------------
export async function readBodyWithLimit(request, maxBytes) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes) return { ok: false, status: 413, reason: `请求体过大（上限 ${Math.round(maxBytes / 1024 / 1024 * 10) / 10} MB）` };
  const reader = request.body ? request.body.getReader() : null;
  if (!reader) return { ok: true, text: "" };
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        return { ok: false, status: 413, reason: `请求体过大（上限 ${Math.round(maxBytes / 1024 / 1024 * 10) / 10} MB）` };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, reason: "读取请求体失败" };
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return { ok: true, text: new TextDecoder().decode(buf) };
}

// Parse a JSON body through readBodyWithLimit. Returns the parsed object,
// null for an empty body, or { __error: <fail Response> } — callers check
// `body.__error` first. Oversize -> 413, malformed JSON -> 400.
export async function readJsonBody(request, maxBytes) {
  const r = await readBodyWithLimit(request, maxBytes);
  if (!r.ok) return { __error: fail(r.reason, r.status) };
  if (!r.text.trim()) return null;
  try { return JSON.parse(r.text); } catch { return { __error: fail("请求体不是合法 JSON", 400) }; }
}

// ---------------------------------------------------------------------------
// Cover signing (Batch 1, P1-01): HMAC-SHA256 short-lived signed URLs.
// Signature input is the fixed string `v1|{coverKey}|{exp}`; output is
// lowercase hex. Validity 12 h; sign requests with exp > now + 24 h are
// refused. COVER_SIGN_SECRET is a server-only secret, never the API_KEY.
// If the secret is not configured, signing returns null (callers answer
// 500) and verification returns false (covers answer 401, never open).
// ---------------------------------------------------------------------------
const SIGN_TTL_S = 12 * 3600;
async function hmacKey(secret) {
  let bytes;
  try {
    const b64 = secret.replace(/-/g, "+").replace(/_/g, "/");
    const pad = (4 - (b64.length % 4)) % 4;
    const bin = atob(b64 + "=".repeat(pad));
    bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    if (!bytes.length) throw new Error("empty");
  } catch {
    bytes = new TextEncoder().encode(secret);
  }
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function signCoverUrl(env, key) {
  const secret = env.COVER_SIGN_SECRET;
  if (!secret || !key) return null;
  const exp = Math.floor(Date.now() / 1000) + SIGN_TTL_S;
  const sig = toHex(await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(`v1|${key}|${exp}`)));
  return `/api/covers/${encodeURIComponent(key)}?exp=${exp}&sig=${sig}`;
}
export async function verifyCoverSignature(env, key, exp, sig) {
  const secret = env.COVER_SIGN_SECRET;
  if (!secret || !key || !sig) return false;
  const expNum = Number(exp);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(expNum) || expNum <= now || expNum > now + 24 * 3600) return false;
  if (!/^[0-9a-f]{64}$/.test(sig)) return false;
  const expected = toHex(await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(`v1|${key}|${expNum}`)));
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Fetch with manual redirects (Batch 1: fetchPublic now delegates to the
// shared safe loop in _url.js — one loop, no drift between callers).
// Max 5 redirects, 10 s per hop, 30 s global, HTML cap 2 MB.
// ---------------------------------------------------------------------------
export async function fetchPublic(rawUrl, { accept = "*/*", maxBytes = 2 * 1024 * 1024 } = {}) {
  return fetchWithSafeRedirects(rawUrl, { accept, maxBytes });
}

// ---------------------------------------------------------------------------
// og parsing + avatar / generic-image filtering
// ---------------------------------------------------------------------------
const BAD_IMAGE_PATTERNS = ["profile_images", "avatar", "/logo", "favicon", "default", "banner", "og-image-default", "placeholder", "no-image"];
export function isBadCoverImage(url) {
  if (!url) return true;
  const u = String(url).toLowerCase();
  return BAD_IMAGE_PATTERNS.some((p) => u.includes(p));
}
export function parseOg(html) {
  const getMeta = (key) => {
    const re = new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]+content=["']([^"']+)["']`, "i");
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${key}["']`, "i");
    return (html.match(re) || html.match(re2) || [])[1] || null;
  };
  const title = getMeta("og:title") || getMeta("twitter:title") || (html.match(/<title[^>]*>([^<]+)<\/title>/i) || [])[1] || null;
  const image = getMeta("og:image") || getMeta("og:image:secure_url") || getMeta("twitter:image") || null;
  return { title: title ? title.trim() : null, image: image ? image.trim() : null };
}
function decodeEntities(s) {
  return s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

// ---------------------------------------------------------------------------
// FxTwitter / VxTwitter for x.com / twitter.com /status/ links
// (Batch 1: manual redirects + 1 MB body cap, same safe loop.)
// ---------------------------------------------------------------------------
export function parseTweetUrl(rawUrl) {
  const m = String(rawUrl).match(/^(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com)\/([^/]+)\/status\/(\d+)/i);
  return m ? { user: m[1], id: m[2] } : null;
}
async function fetchFxLike(base, user, id) {
  const r = await fetchWithSafeRedirects(`${base}/${user}/status/${id}`, {
    accept: "application/json", maxBytes: 1024 * 1024,
  });
  if (!r.ok) return null;
  const data = JSON.parse(new TextDecoder().decode(r.body));
  const tweet = data && (data.tweet || data);
  if (!tweet || typeof tweet !== "object") return null;
  const text = tweet.text || tweet.full_text || null;
  const media = tweet.media || {};
  let cover = null;
  if (Array.isArray(media.photos) && media.photos.length) cover = media.photos[0].url || media.photos[0].src || null;
  if (!cover && Array.isArray(media.videos) && media.videos.length) {
    cover = media.videos[0].thumbnail_url || media.videos[0].thumbnail || null;
  }
  if (!cover && tweet.thumbnail_url) cover = tweet.thumbnail_url;
  if (cover && isBadCoverImage(cover)) cover = null; // never use an avatar as cover
  return { title: text ? String(text).trim() : null, cover };
}
export async function fetchTweetMetadata(rawUrl) {
  const t = parseTweetUrl(rawUrl);
  if (!t) return null;
  for (const base of ["https://api.fxtwitter.com", "https://api.vxtwitter.com"]) {
    try {
      const r = await fetchFxLike(base, t.user, t.id);
      if (r && (r.title || r.cover)) return r;
    } catch { /* try next */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cover download -> R2 (stores the ORIGINAL image; no server-side resizing.
// Workers free plan CPU is ~10 ms per request, so shrinking happens in the
// browser before upload, see public/app.js shrinkImage()).
// Batch 1: manual safe redirects, streaming 5 MB cap, magic-bytes check.
// The stored extension / content type come from the magic bytes, never from
// the Content-Type header or a data-URL declaration.
// ---------------------------------------------------------------------------
export async function downloadCoverToR2(env, imageUrl, referer) {
  const r = await fetchWithSafeRedirects(imageUrl, { accept: "image/*", maxBytes: 5 * 1024 * 1024, referer });
  if (!r.ok) return { ok: false, reason: r.reason || "封面下载失败" };
  const ct = (r.headers.get("content-type") || "").toLowerCase();
  if (ct && !ct.startsWith("image/")) return { ok: false, reason: "封面不是图片" };
  const buf = r.body;
  if (buf.byteLength === 0) return { ok: false, reason: "封面为空" };
  const magic = checkImageMagic(buf);
  if (!magic.ok) return { ok: false, reason: "封面不是支持的图片格式" };
  const ext = magic.format === "jpeg" ? "jpg" : magic.format;
  const contentType = `image/${magic.format === "jpg" ? "jpeg" : magic.format}`;
  const key = `covers/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await env.COVERS.put(key, buf, { httpMetadata: { contentType } });
  return { ok: true, coverKey: key, coverUrl: `/api/covers/${encodeURIComponent(key)}` };
}

// Full fetch-metadata pipeline shared by fetch-metadata.js and backfill-covers.js
export async function fetchMetadataForUrl(env, rawUrl) {
  const v = validatePublicUrl(rawUrl);
  if (!v.ok) return { ok: false, reason: v.reason };
  const url = v.url;
  let title = null;
  let coverKey = null;
  let coverUrl = null;
  // 1) X / Twitter status links: FxTwitter first, then VxTwitter.
  if (parseTweetUrl(url)) {
    const tw = await fetchTweetMetadata(url);
    if (tw) {
      title = tw.title;
      if (tw.cover && !isBadCoverImage(tw.cover)) {
        const d = await downloadCoverToR2(env, tw.cover, url);
        if (d.ok) { coverKey = d.coverKey; coverUrl = d.coverUrl; }
      }
    }
    if (title || coverKey) return { ok: true, title, coverKey, coverUrl, finalUrl: url };
    // else fall through to generic scraping
  }
  // 2) Generic og scraping.
  const page = await fetchPublic(url, { accept: "text/html,application/xhtml+xml" });
  if (!page.ok) return { ok: false, reason: page.reason || "抓取失败，可能是年龄验证、反爬或需要登录" };
  const ct = (page.headers.get("content-type") || "").toLowerCase();
  if (ct && !ct.includes("html") && !ct.includes("text")) {
    return { ok: false, reason: "该链接不是网页" };
  }
  const html = new TextDecoder().decode(page.body);
  const og = parseOg(html);
  title = og.title ? decodeEntities(og.title) : null;
  if (og.image && !isBadCoverImage(og.image)) {
    let imgUrl = og.image;
    try { imgUrl = new URL(imgUrl, page.finalUrl).toString(); } catch {}
    const d = await downloadCoverToR2(env, imgUrl, page.finalUrl);
    if (d.ok) { coverKey = d.coverKey; coverUrl = d.coverUrl; }
  }
  if (!title && !coverKey) return { ok: false, reason: "没有抓到标题和封面，可能是年龄验证、反爬或需要登录，请手动填写" };
  return { ok: true, title, coverKey, coverUrl, finalUrl: page.finalUrl };
}

// ---------------------------------------------------------------------------
// D1 helpers
// ---------------------------------------------------------------------------
export function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
// Escape LIKE wildcards so a search term is matched literally (SEC-11).
export function escapeLikeTerm(s) {
  return String(s || "").replace(/[\\%_]/g, (c) => "\\" + c);
}
export async function getOrCreateTag(env, name) {
  const n = String(name || "").trim();
  if (!n) return null;
  let row = await env.DB.prepare("SELECT id, name FROM tags WHERE name = ?").bind(n).first();
  if (row) return row;
  // INSERT OR IGNORE + re-SELECT: two concurrent creates of the same new
  // tag no longer surface as a 500 (same duplicate-race class as DB-04).
  await env.DB.prepare("INSERT OR IGNORE INTO tags (name) VALUES (?)").bind(n).run();
  row = await env.DB.prepare("SELECT id, name FROM tags WHERE name = ?").bind(n).first();
  return row || null;
}
// Resolve tag names to ids, creating missing tags. Batched: one SELECT per
// 100-name chunk, one INSERT OR IGNORE batch for the missing names, then
// one re-SELECT per chunk (same pattern as import.js ensureTags — kept
// separate so Batch 1's tested import path stays untouched).
// The tags table is a shared dictionary: a tag created here but never
// referenced (e.g. the caller's main batch later fails) is harmless, so
// these writes are NOT part of the caller's atomic batch — same honest
// boundary as import.js (R-07).
export async function ensureTagIds(env, names) {
  const unique = [...new Set((names || []).map((t) => String(t).trim()).filter(Boolean))];
  const idByName = new Map();
  if (!unique.length) return idByName;
  const selectChunk = async (chunk) => {
    const sql = `SELECT id, name FROM tags WHERE name IN (${chunk.map(() => "?").join(",")})`;
    const { results } = await env.DB.prepare(sql).bind(...chunk).all();
    for (const r of results || []) idByName.set(r.name, r.id);
  };
  for (const chunk of chunkArray(unique, 100)) await selectChunk(chunk);
  const missing = unique.filter((n) => !idByName.has(n));
  if (missing.length) {
    const stmts = [];
    for (const chunk of chunkArray(missing, 100)) { // 1 param per row
      stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO tags (name) VALUES ${chunk.map(() => "(?)").join(",")}`).bind(...chunk));
    }
    await env.DB.batch(stmts);
    for (const chunk of chunkArray(missing, 100)) await selectChunk(chunk);
  }
  return idByName;
}
// Prepared statements that replace one link's tag rows: DELETE the old
// rows, then multi-row INSERT OR IGNORE (2 params per row, ≤ 50 rows per
// statement, keeping each statement ≤ 100 bound params per Rev 2 rule
// 2.4a). The caller runs these inside its own batch() together with the
// link row write, so the tag replacement is atomic with the link write.
export function buildLinkTagStatements(env, linkId, tagIds) {
  const stmts = [env.DB.prepare("DELETE FROM link_tags WHERE link_id = ?").bind(linkId)];
  const ids = [...new Set((tagIds || []).filter((x) => x != null))];
  for (const chunk of chunkArray(ids, 50)) {
    const binds = [];
    const rows = chunk.map((tagId) => { binds.push(linkId, tagId); return "(?, ?)"; });
    stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES ${rows.join(",")}`).bind(...binds));
  }
  return stmts;
}
export async function setLinkTags(env, linkId, tagNames) {
  const names = [...new Set((tagNames || []).map((t) => String(t).trim()).filter(Boolean))];
  const idByName = await ensureTagIds(env, names);
  const tagIds = names.map((n) => idByName.get(n)).filter((x) => x != null);
  // Batch 2 (DB-02): DELETE + INSERTs in ONE batch() — a failure can no
  // longer leave half the tags replaced.
  await env.DB.batch(buildLinkTagStatements(env, linkId, tagIds));
  return names;
}
export async function getLinkTags(env, linkId) {
  const { results } = await env.DB.prepare(
    "SELECT t.id, t.name FROM tags t JOIN link_tags lt ON lt.tag_id = t.id WHERE lt.link_id = ? ORDER BY t.id"
  ).bind(linkId).all();
  return results || [];
}
// Batch 2 (DB-01): batched tag fetch — ONE query for any number of links
// (chunked at 100 ids per query, Rev 2 rule 2.4a). Returns
// Map<linkId, [{id, name}]> with every requested id present (empty array
// when a link has no tags). This is what kills the N+1: list / detail /
// export / random now do 1 main query + 1 tag query, independent of N.
export async function getTagsForLinks(env, linkIds) {
  const ids = [...new Set((linkIds || []).map(Number).filter(Boolean))];
  const byLink = new Map(ids.map((id) => [id, []]));
  for (const chunk of chunkArray(ids, 100)) {
    const { results } = await env.DB.prepare(
      `SELECT lt.link_id, t.id, t.name FROM tags t JOIN link_tags lt ON lt.tag_id = t.id WHERE lt.link_id IN (${chunk.map(() => "?").join(",")}) ORDER BY lt.link_id, t.id`
    ).bind(...chunk).all();
    for (const r of results || []) {
      const list = byLink.get(r.link_id);
      if (list) list.push({ id: r.id, name: r.name });
    }
  }
  return byLink;
}
// Attach tags (one batched query) + signed covers to already-fetched
// rows. Signing is per-row HMAC CPU work, not D1 — the D1 read count
// stays 1 (tags) however many rows there are.
export async function rowsToLinksSigned(env, rows) {
  const list = rows || [];
  const tagsByLink = await getTagsForLinks(env, list.map((r) => r.id));
  const out = [];
  for (const row of list) out.push(await rowToLinkSigned(env, row, tagsByLink.get(row.id) || []));
  return out;
}
export function rowToLink(row, tags = []) {
  if (!row) return null;
  return {
    id: row.id, url: row.url, title: row.title,
    cover: row.cover_url || (row.cover_key ? `/api/covers/${encodeURIComponent(row.cover_key)}` : null),
    coverBlobKey: row.cover_key || null, coverUrl: row.cover_url || null,
    note: row.note || "", rating: row.rating ?? null,
    favorite: !!row.favorite, watchLater: !!row.watch_later,
    seen: !!row.seen, seenAt: row.seen_at || null,
    healthStatus: row.health_status || null, healthCheckedAt: row.health_checked_at || null,
    createdAt: row.created_at, tags,
  };
}
// Signed variant (Batch 1): the `cover` field is a 12 h HMAC-signed URL.
// rowToLink() is unchanged — export/backup still uses the unsigned form.
export async function rowToLinkSigned(env, row, tags = []) {
  const link = rowToLink(row, tags);
  if (!link) return null;
  let key = row.cover_key || null;
  if (!key && row.cover_url) {
    const p = validateCoverKeyPath(row.cover_url);
    if (p.ok) key = p.key;
  }
  if (key) {
    const signed = await signCoverUrl(env, key);
    link.cover = signed; // null when COVER_SIGN_SECRET is not configured
  } else if (row.cover_url && !row.cover_url.startsWith("/api/covers/")) {
    link.cover = row.cover_url; // legacy remote cover (no longer writable)
  } else if (!key) {
    link.cover = null;
  }
  return link;
}
export const CHINESE_TITLE_RE = /中文|国语|国产/;

// ---------------------------------------------------------------------------
// Backup format version (Batch 3, P2-06). Export stamps this version;
// import accepts exports with no version (pre-Batch 3 / Space format)
// and version 1, and rejects anything newer so a future format change
// fails loudly instead of silently mis-importing.
// ---------------------------------------------------------------------------
export const EXPORT_FORMAT_VERSION = 1;

// ---------------------------------------------------------------------------
// Old-cover recycling (Batch 3). Delete an R2 object ONLY when no link
// still references it — callers invoke this AFTER the D1 row has been
// updated, so the check sees the new state. `excludeLinkId` is the link
// whose cover just changed (it may still reference the key when the
// caller re-set the same cover — callers skip that case, this is
// belt-and-braces). Returns true only when the object was deleted.
// A leftover file is harmless (the orphan sweep reports it), so a
// delete failure never throws — the caller's request still succeeds.
// ---------------------------------------------------------------------------
export async function recycleCoverIfUnreferenced(env, oldKey, excludeLinkId) {
  if (!oldKey) return false;
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM links WHERE cover_key = ? AND id != ?"
  ).bind(oldKey, excludeLinkId).first();
  if (Number(row?.n || 0) > 0) return false; // still referenced elsewhere
  try {
    await env.COVERS.delete(oldKey);
    return true;
  } catch { return false; }
}
