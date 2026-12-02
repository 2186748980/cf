// Shared helpers for the link-collection Pages Functions.
// Files starting with "_" are not routed by Cloudflare Pages.
// Every API returns JSON { ok: true, ... } or { ok: false, error: "..." }.

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
export function ok(data = {}) { return json({ ok: true, ...data }); }
export function fail(message, status = 400) { return json({ ok: false, error: message }, status); }

// ---------------------------------------------------------------------------
// Public-URL validation (SSRF protection).
// Rejects non-http(s), localhost, .local/.internal/.lan, and literal
// private / reserved / loopback / link-local / CGNAT IPv4 and IPv6 addresses.
// NOTE: for a hostname (not a literal IP) Workers has no DNS API, so the
// hostname itself cannot be resolved and checked here. The redirect loop
// below re-validates every hop by URL string, and fetches use a 10 s timeout
// and a size cap. DNS-rebinding is therefore a residual risk; see README.md.
// ---------------------------------------------------------------------------
function ipv4Parts(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((n) => n > 255)) return null;
  return p;
}
function isPrivateIp(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost") return true;
  const v4 = ipv4Parts(h);
  if (v4) {
    const [a, b] = v4;
    if (a === 10) return true; // 10/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
    if (a === 192 && b === 168) return true; // 192.168/16
    if (a === 127) return true; // 127/8 loopback
    if (a === 169 && b === 254) return true; // 169.254/16 link-local
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
    if (a === 0 || a >= 224) return true; // 0/8, multicast, reserved
    return false;
  }
  if (h.includes(":")) {
    if (h === "::1" || h === "::") return true;
    if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true; // fe80::/10
    if (h.startsWith("fc") || h.startsWith("fd")) return true; // fc00::/7 ULA
    if (h.startsWith("ff")) return true; // multicast
    return false;
  }
  return false;
}
export function validatePublicUrl(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { return { ok: false, reason: "链接格式不正确" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: "只允许 http/https 链接" };
  const host = u.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) {
    return { ok: false, reason: "不允许抓取内网或保留地址" };
  }
  if (isPrivateIp(host)) return { ok: false, reason: "不允许抓取内网或保留地址" };
  return { ok: true, url: u.toString() };
}

// Fetch with manual redirects. Every hop is re-validated with
// validatePublicUrl. Max 5 redirects, 10 s per request, HTML cap 2 MB.
export async function fetchPublic(rawUrl, { accept = "*/*", maxBytes = 2 * 1024 * 1024 } = {}) {
  let current = rawUrl;
  for (let hop = 0; hop <= 5; hop++) {
    const v = validatePublicUrl(current);
    if (!v.ok) return { ok: false, reason: v.reason };
    let res;
    try {
      res = await fetch(v.url, {
        method: "GET",
        redirect: "manual",
        headers: { accept, "user-agent": "Mozilla/5.0 (compatible; LinkCollection/1.0)" },
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      return { ok: false, reason: "请求失败或超时" };
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return { ok: false, reason: "重定向地址缺失" };
      if (hop === 5) return { ok: false, reason: "重定向次数过多" };
      try { current = new URL(loc, v.url).toString(); } catch { return { ok: false, reason: "重定向地址无效" }; }
      continue;
    }
    // Non-redirect response: read with a size cap.
    const reader = res.body ? res.body.getReader() : null;
    if (!reader) return { ok: false, reason: "没有返回内容" };
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) { try { await reader.cancel(); } catch {} return { ok: false, reason: "页面过大" }; }
        chunks.push(value);
      }
    } catch { return { ok: false, reason: "读取内容失败或超时" }; }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    return { ok: true, status: res.status, headers: res.headers, finalUrl: v.url, body: buf };
  }
  return { ok: false, reason: "重定向次数过多" };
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
// ---------------------------------------------------------------------------
export function parseTweetUrl(rawUrl) {
  const m = String(rawUrl).match(/^(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com)\/([^/]+)\/status\/(\d+)/i);
  return m ? { user: m[1], id: m[2] } : null;
}
async function fetchFxLike(base, user, id) {
  const res = await fetch(`${base}/${user}/status/${id}`, {
    headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; LinkCollection/1.0)" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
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
// ---------------------------------------------------------------------------
export async function downloadCoverToR2(env, imageUrl, referer) {
  const v = validatePublicUrl(imageUrl);
  if (!v.ok) return { ok: false, reason: v.reason };
  let res;
  try {
    res = await fetch(v.url, {
      headers: { accept: "image/*", referer: referer || undefined, "user-agent": "Mozilla/5.0 (compatible; LinkCollection/1.0)" },
      signal: AbortSignal.timeout(10000),
    });
  } catch { return { ok: false, reason: "封面下载失败或超时" }; }
  if (!res.ok) return { ok: false, reason: "封面下载失败" };
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.startsWith("image/")) return { ok: false, reason: "封面不是图片" };
  const len = Number(res.headers.get("content-length") || 0);
  if (len > 5 * 1024 * 1024) return { ok: false, reason: "封面过大" };
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > 5 * 1024 * 1024) return { ok: false, reason: "封面过大" };
  if (buf.byteLength === 0) return { ok: false, reason: "封面为空" };
  const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : ct.includes("gif") ? "gif" : "jpg";
  const key = `covers/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await env.COVERS.put(key, buf, { httpMetadata: { contentType: ct.split(";")[0] } });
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
export async function getOrCreateTag(env, name) {
  const n = String(name || "").trim();
  if (!n) return null;
  let row = await env.DB.prepare("SELECT id, name FROM tags WHERE name = ?").bind(n).first();
  if (row) return row;
  const r = await env.DB.prepare("INSERT INTO tags (name) VALUES (?)").bind(n).run();
  return { id: r.meta.last_row_id, name: n };
}
export async function setLinkTags(env, linkId, tagNames) {
  await env.DB.prepare("DELETE FROM link_tags WHERE link_id = ?").bind(linkId).run();
  const names = [...new Set((tagNames || []).map((t) => String(t).trim()).filter(Boolean))];
  for (const name of names) {
    const tag = await getOrCreateTag(env, name);
    if (tag) await env.DB.prepare("INSERT OR IGNORE INTO link_tags (link_id, tag_id) VALUES (?, ?)").bind(linkId, tag.id).run();
  }
  return names;
}
export async function getLinkTags(env, linkId) {
  const { results } = await env.DB.prepare(
    "SELECT t.id, t.name FROM tags t JOIN link_tags lt ON lt.tag_id = t.id WHERE lt.link_id = ? ORDER BY t.id"
  ).bind(linkId).all();
  return results || [];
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
export const CHINESE_TITLE_RE = /中文|国语|国产/;
