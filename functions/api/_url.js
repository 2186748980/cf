// URL validation / SSRF protection + image magic + cover-key path validation.
// Batch 1 (Rev 2): strict decimal IPv4, IPv6 expansion incl. ::ffff: mapped
// and NAT64, port 80/443 only, credentials rejected, raw-host extraction
// BEFORE new URL() normalisation, IANA special-address ranges.
// Residual risk (NOT fixed here): DNS rebinding — Workers has no DNS API,
// so a hostname cannot be resolved and checked before fetch. Mitigations:
// per-hop re-validation, credential-less GET, 10 s/hop + 30 s global
// timeout, body caps, and the fetch endpoints require x-api-key.
// See docs/security-audit.md SEC-04.

// ---------------------------------------------------------------------------
// Raw host extraction (A-layer): run BEFORE new URL() normalises the input.
// WHATWG URL silently rewrites 0x7f000001 / 0177.0.0.1 / 127.1 / 2130706433 /
// %31%32%37.0.0.1 into 127.0.0.1, so the original spelling must be kept and
// checked separately.
// ---------------------------------------------------------------------------
export function extractRawHost(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^\/?#]*)/);
  if (!m) return null;
  let auth = m[1];
  const at = auth.lastIndexOf("@");
  if (at >= 0) auth = auth.slice(at + 1); // strip userinfo
  if (auth.startsWith("[")) {
    const close = auth.indexOf("]");
    if (close < 0) return auth; // malformed; let new URL() reject it
    return auth.slice(0, close + 1);
  }
  const colon = auth.lastIndexOf(":");
  if (colon >= 0) auth = auth.slice(0, colon); // strip port
  return auth;
}

export function normalizeHost(host) {
  if (host == null) return null;
  let h = String(host).trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

// ---------------------------------------------------------------------------
// Strict decimal dotted-quad IPv4.
// Returns { parts } on a valid strict address, { notIp: true } when the host
// is clearly not an IPv4 attempt, or { invalid: true } when it looks like an
// IPv4 attempt (digits/dots, hex, single integer) but is not a strict
// 4-segment decimal address with no leading zeros. Invalid forms are
// rejected outright — never interpreted with inet_aton semantics.
// ---------------------------------------------------------------------------
const IPV4_LIKE = /^(?:0[xX][0-9a-fA-F]+|[0-9]+)(?:\.(?:0[xX][0-9a-fA-F]+|[0-9]+))*$/;
export function parseIPv4Strict(host) {
  const h = String(host || "");
  if (!IPV4_LIKE.test(h)) return { notIp: true };
  const segs = h.split(".");
  if (segs.length !== 4) return { invalid: true };
  const parts = [];
  for (const s of segs) {
    if (!/^(0|[1-9][0-9]*)$/.test(s)) return { invalid: true }; // leading 0 / hex
    const n = Number(s);
    if (n > 255) return { invalid: true };
    parts.push(n);
  }
  return { parts };
}

// ---------------------------------------------------------------------------
// IPv6 expansion. Returns { groups: [8 x 16-bit], embeddedV4: [a,b,c,d]|null }
// or null when the input is not parseable IPv6. Handles :: compression,
// embedded dotted IPv4 (::ffff:192.168.0.1) and hex-embedded IPv4
// (::ffff:c0a8:1 — the form new URL() normalises to).
// ---------------------------------------------------------------------------
export function parseIPv6(host) {
  let h = String(host || "").toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h.includes(":")) return null;
  let embeddedV4 = null;
  // Dotted embedded IPv4 at the end, e.g. ::ffff:192.168.0.1
  const dotM = h.match(/:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotM) {
    const p = parseIPv4Strict(dotM[1]);
    if (!p.parts) return null;
    embeddedV4 = p.parts;
    h = h.slice(0, h.length - dotM[1].length) + "0:0";
  }
  if (!/^[0-9a-f:]+$/.test(h)) return null;
  if ((h.match(/::/g) || []).length > 1) return null;
  let left = [], right = [];
  if (h.includes("::")) {
    const [l, r] = h.split("::");
    left = l ? l.split(":") : [];
    right = r ? r.split(":") : [];
    if (left.length + right.length > 7) return null;
    const missing = 8 - left.length - right.length;
    const groups = [...left, ...Array(missing).fill("0"), ...right];
    return { groups: groups.map((g) => parseInt(g, 16)), embeddedV4 };
  }
  const groups = h.split(":");
  if (groups.length !== 8) return null;
  return { groups: groups.map((g) => parseInt(g, 16)), embeddedV4 };
}

function ipv4InRanges(p) {
  const [a, b, c] = p;
  if (a === 10) return true; // 10/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 127) return true; // 127/8 loopback
  if (a === 169 && b === 254) return true; // 169.254/16 link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 0) return true; // 0/8
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0/24 (NAT64 well-known, etc.)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2/24 TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113/24 TEST-NET-3
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 benchmarking
  if (a === 192 && b === 31 && c === 196) return true; // 192.31.196/24 AS112
  if (a === 192 && b === 52 && c === 193) return true; // 192.52.193/24 AMT
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99/24 6to4 relay (deprecated)
  if (a === 192 && b === 175 && c === 48) return true; // 192.175.48/24 AS112 direct
  if (a >= 224) return true; // 224/4 multicast, 240/4 reserved (incl. 255.255.255.255)
  return false;
}

// B-layer: check a NORMALISED host (new URL().hostname, lowercased, trailing
// dot stripped). Returns true when the host is private / reserved / special.
export function isPrivateOrReservedIp(host) {
  const h = normalizeHost(host);
  if (!h) return true;
  if (h === "localhost") return true;
  const v4 = parseIPv4Strict(h);
  if (v4.parts) return ipv4InRanges(v4.parts);
  if (v4.invalid) return true; // non-standard form reaching this layer: reject
  if (h.includes(":")) {
    const v6 = parseIPv6(h);
    if (!v6) return true; // unparseable IPv6 literal: reject
    const g = v6.groups;
    const isZero = (i, n) => g.slice(0, i).every((x) => x === 0) && g[i] === n;
    if (g.every((x) => x === 0)) return true; // ::/128
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1/128
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (g[0] === 0x2002) return true; // 2002::/16 6to4 (embedded IPv4 in g[1..2])
    if (g[0] === 0x2001 && g[1] < 0x0200) return true; // 2001::/23 (Teredo, benchmarking, AMT, AS112, ORCHIDv2)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    if (g[0] === 0x2620 && g[1] === 0x004f && g[2] === 0x8000) return true; // 2620:4f:8000::/48 AS112
    if (g[0] === 0x3fff && g[1] < 0x1000) return true; // 3fff::/20 documentation
    if (g[0] === 0x5f00) return true; // 5f00::/16 SRv6 SID
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 1) return true; // 100:0:0:1::/64 dummy
    // IPv4-mapped ::ffff:0:0/96 — reject the whole mapped form outright,
    // even when the embedded IPv4 is public (mapped addresses are not a
    // normal public form; rejecting avoids parser-difference bypasses).
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return true;
    // NAT64 64:ff9b::/96 and 64:ff9b:1::/48: embedded IPv4 is the last 32 bits.
    if (g[0] === 0x0064 && g[1] === 0xff9b && (g[2] === 0 || g[2] === 1)) {
      const emb = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
      if (ipv4InRanges(emb)) return true;
      return false; // NAT64 to a public IPv4 is a legitimate translation
    }
    // Dotted embedded IPv4 (e.g. ::ffff:192.168.0.1 handled above via the
    // mapped check; any other embedded form is re-checked here).
    if (v6.embeddedV4 && ipv4InRanges(v6.embeddedV4)) return true;
    return false;
  }
  return false;
}

// A-layer: check the RAW host (pre-normalisation). Returns a reason string
// when the raw spelling itself is an attack signal, else null.
export function rawHostProblem(rawHost) {
  const h = rawHost == null ? "" : String(rawHost);
  if (!h) return "主机名为空";
  if (/%/.test(h)) return "主机名含百分号编码"; // %31%32%37.0.0.1 etc.
  if (/[\s\x00-\x1f\x7f]/.test(h)) return "主机名含空白或控制字符";
  if (h.includes("_")) return "主机名含下划线";
  // Trailing-dot IPv4 literal (127.0.0.1.) normalises to 127.0.0.1.
  const noDot = h.endsWith(".") ? h.slice(0, -1) : h;
  const stripped = noDot.startsWith("[") && noDot.endsWith("]") ? noDot.slice(1, -1) : noDot;
  if (h.endsWith(".") && parseIPv4Strict(stripped).parts) return "IP 地址后带多余的点";
  const p = parseIPv4Strict(stripped);
  if (p.invalid) return "IP 地址写法不标准";
  return null;
}

export function validatePublicUrl(raw) {
  const input = String(raw || "").trim();
  // A-layer: raw host, before new URL() normalisation.
  const rawHost = extractRawHost(input);
  if (rawHost !== null) {
    const problem = rawHostProblem(rawHost);
    if (problem) return { ok: false, reason: "不允许抓取内网或保留地址" };
  }
  let u;
  try { u = new URL(input); } catch { return { ok: false, reason: "链接格式不正确" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: "只允许 http/https 链接" };
  if (u.username || u.password) return { ok: false, reason: "链接里不能带用户名或密码" };
  // Port whitelist: 80 / 443 only (or the URL default, i.e. no port written).
  if (u.port && u.port !== "80" && u.port !== "443") return { ok: false, reason: "只允许 80 / 443 端口" };
  const host = u.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") ||
      host.endsWith(".lan") || host.endsWith(".localhost")) {
    return { ok: false, reason: "不允许抓取内网或保留地址" };
  }
  // B-layer: normalised hostname against the IANA special-address table.
  if (isPrivateOrReservedIp(host)) return { ok: false, reason: "不允许抓取内网或保留地址" };
  return { ok: true, url: u.toString() };
}

// ---------------------------------------------------------------------------
// Manual redirect loop shared by cover download and page fetch.
// Every hop is re-validated. Max 5 redirects, 10 s per hop, 30 s global.
// Returns { ok, status, headers, finalUrl, body: Uint8Array }.
// ---------------------------------------------------------------------------
export async function fetchWithSafeRedirects(rawUrl, { accept = "*/*", maxBytes = 2 * 1024 * 1024, referer, timeoutMs = 10000 } = {}) {
  const startedAt = Date.now();
  let current = rawUrl;
  for (let hop = 0; hop <= 5; hop++) {
    const v = validatePublicUrl(current);
    if (!v.ok) return { ok: false, reason: v.reason };
    const remain = 30000 - (Date.now() - startedAt);
    if (remain <= 0) return { ok: false, reason: "请求超时" };
    let res;
    try {
      res = await fetch(v.url, {
        method: "GET",
        redirect: "manual",
        headers: { accept, referer: referer || undefined, "user-agent": "Mozilla/5.0 (compatible; LinkCollection/1.0)" },
        signal: AbortSignal.timeout(Math.min(timeoutMs, remain)),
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
    const len = Number(res.headers.get("content-length") || 0);
    if (len > maxBytes) return { ok: false, reason: "内容过大" };
    const reader = res.body ? res.body.getReader() : null;
    if (!reader) return { ok: false, reason: "没有返回内容" };
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) { try { await reader.cancel(); } catch {} return { ok: false, reason: "内容过大" }; }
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
// Image magic bytes. Returns { ok, format } with format in
// jpeg|png|webp|gif. The magic result — never Content-Type or a data-URL
// declaration — decides the stored extension and content type.
// ---------------------------------------------------------------------------
export function checkImageMagic(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ok: true, format: "jpeg" };
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return { ok: true, format: "png" };
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return { ok: true, format: "gif" };
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { ok: true, format: "webp" };
  return { ok: false, reason: "不是支持的图片格式" };
}

// ---------------------------------------------------------------------------
// Cover-key path validation (Rev 2: decode + normalise, then re-check).
// validateCoverKeyPath: full site-local path "/api/covers/<encoded key>".
// validateCoverKey: the bare (possibly still encoded) key itself.
// Both return { ok, key } with the decoded normalised key "covers/<file>",
// or { ok: false, reason }.
// ---------------------------------------------------------------------------
const COVER_FILE_RE = /^[0-9]+-[a-z0-9]+\.(jpg|png|webp|gif)$/;
function validateDecodedKey(decoded) {
  if (decoded.includes("%")) return { ok: false, reason: "封面地址编码不正确" }; // double encoding
  const parts = decoded.split("/");
  if (parts.length !== 2 || parts[0] !== "covers") return { ok: false, reason: "封面地址不正确" };
  const file = parts[1];
  if (!COVER_FILE_RE.test(file)) return { ok: false, reason: "封面地址不正确" };
  if (file.includes("..") || file.includes("\\") || /[\s\x00-\x1f\x7f?#]/.test(file)) {
    return { ok: false, reason: "封面地址不正确" };
  }
  return { ok: true, key: decoded };
}
export function validateCoverKey(raw) {
  if (typeof raw !== "string" || !raw) return { ok: false, reason: "封面地址不正确" };
  let decoded;
  try { decoded = decodeURIComponent(raw); } catch { return { ok: false, reason: "封面地址编码不正确" }; }
  return validateDecodedKey(decoded);
}
export function validateCoverKeyPath(raw) {
  if (typeof raw !== "string" || !raw.startsWith("/api/covers/")) {
    return { ok: false, reason: "封面地址不正确" };
  }
  return validateCoverKey(raw.slice("/api/covers/".length));
}
