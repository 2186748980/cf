// 链接收藏 — Cloudflare Pages 前端（原生 JS，无构建步骤）
// API 密钥存在本机 localStorage (lc_api_key)，每次请求带 x-api-key 请求头。
// 无 PIN，不模糊封面。封面上传前在浏览器里缩到最长边 640px、JPEG 0.82。

const $ = (s) => document.querySelector(s);
const KEY_NAME = "lc_api_key";
const state = {
  links: [], tags: [], selectedTags: new Set(), chinese: false,
  sort: "recent", minRating: 0, unseenOnly: false, search: "",
  favTab: "fav", detailId: null, addTags: new Set(), addCoverKey: null, addCoverUrl: null,
};

function getKey() { return localStorage.getItem(KEY_NAME) || ""; }
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.remove("hidden"); setTimeout(() => t.classList.add("hidden"), 2500); }

// Combine a caller-provided abort signal with the 30 s timeout so a
// superseded request is actually cancelled instead of racing the new one.
function requestSignal(external) {
  const timeout = AbortSignal.timeout(30000);
  if (!external) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([external, timeout]);
  const c = new AbortController();
  external.addEventListener("abort", () => c.abort(external.reason), { once: true });
  timeout.addEventListener("abort", () => c.abort(timeout.reason), { once: true });
  return c.signal;
}

// Wrap an async event handler so a failed request shows a toast instead of
// leaving an unhandled promise rejection. Aborted (superseded) requests
// and 401s (the key modal is already shown by api()) stay silent.
function guarded(fn) {
  return (...args) => {
    Promise.resolve()
      .then(() => fn(...args))
      .catch((e) => {
        if (e && (e.name === "AbortError" || e.message === "unauthorized")) return;
        toast(e && e.message ? e.message : "请求失败");
      });
  };
}
// Safety net: nothing may fail silently or as an uncaught rejection.
window.addEventListener("unhandledrejection", (e) => {
  const err = e && e.reason;
  e.preventDefault();
  if (err && err.name === "AbortError") return;
  toast(err && err.message ? err.message : "请求失败");
});

// Loading indicators: a counter for the home list because loadAll and
// loadFiltered can overlap; single flags for fav/detail (newest wins).
let listLoadingCount = 0;
function setListLoading(on) {
  listLoadingCount = Math.max(0, listLoadingCount + (on ? 1 : -1));
  $("#listLoading").classList.toggle("hidden", listLoadingCount === 0);
}
function setFavLoading(on) { $("#favLoading").classList.toggle("hidden", !on); }
function setDetailLoading(on) { $("#detailLoading").classList.toggle("hidden", !on); }

// Share one in-flight GET per URL so identical concurrent requests (e.g.
// two fav-tab clicks, or a refresh racing an in-flight filter) do not hit
// the API twice. Only in-flight promises are shared; settled results are
// never cached, so a later call always refetches.
const inflightGets = new Map();
function dedupGet(key, fn) {
  if (inflightGets.has(key)) return inflightGets.get(key);
  const p = fn();
  inflightGets.set(key, p);
  const clear = () => { if (inflightGets.get(key) === p) inflightGets.delete(key); };
  p.then(clear, clear);
  return p;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "content-type": "application/json", "x-api-key": getKey(), ...(opts.headers || {}) },
    signal: requestSignal(opts.signal),
  });
  if (res.status === 401) { showKeyModal("密钥不对或已过期，请重新输入"); throw new Error("unauthorized"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || ("请求失败 " + res.status));
  return data;
}

function showKeyModal(msg) {
  if (msg) $("#keyMsg").textContent = msg;
  $("#keyModal").classList.remove("hidden");
}
$("#keySaveBtn").addEventListener("click", async () => {
  const k = $("#keyInput").value.trim();
  if (!k) { $("#keyMsg").textContent = "请先输入密钥"; return; }
  localStorage.setItem(KEY_NAME, k);
  $("#keyModal").classList.add("hidden");
  $("#keyInput").value = "";
  try { await loadAll(); toast("已进入"); } catch (e) { if (e.message !== "unauthorized") toast(e.message); }
});
$("#changeKeyBtn").addEventListener("click", () => { localStorage.removeItem(KEY_NAME); showKeyModal(""); });

// ---------------- views ----------------
function showView(name) {
  for (const v of ["home", "tags", "fav", "add", "detail", "settings"]) $("#view-" + v).classList.add("hidden");
  $("#view-" + name).classList.remove("hidden");
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  $("#pageTitle").textContent = { home: "链接收藏", tags: "标签", fav: "收藏", add: "添加", detail: "详情", settings: "设置" }[name] || "链接收藏";
  if (name === "tags") renderTagList();
  if (name === "fav") renderFav();
  if (name === "add") renderAddTagPicker();
}
document.querySelectorAll(".nav-btn").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));

// ---------------- home ----------------
// In-flight loadAll is shared: concurrent callers (e.g. a mutation refresh
// racing the boot load) get the same promise instead of firing duplicate
// /api/links + /api/tags pairs.
let loadAllInflight = null;
async function loadAll() {
  if (loadAllInflight) return loadAllInflight;
  setListLoading(true);
  loadAllInflight = (async () => {
    try {
      const [linksRes, tagsRes] = await Promise.all([api("/api/links"), api("/api/tags")]);
      state.links = linksRes.links; state.tags = tagsRes.tags;
      renderCapsules(); renderGrid();
    } finally { setListLoading(false); loadAllInflight = null; }
  })();
  return loadAllInflight;
}
function renderCapsules() {
  const box = $("#tagCapsules"); box.innerHTML = "";
  const cn = document.createElement("button");
  cn.className = "cap" + (state.chinese ? " active" : ""); cn.textContent = "中文";
  cn.addEventListener("click", () => { state.chinese = !state.chinese; loadFiltered(); renderCapsules(); });
  box.appendChild(cn);
  for (const t of state.tags) {
    const b = document.createElement("button");
    b.className = "cap" + (state.selectedTags.has(t.id) ? " active" : "");
    b.textContent = `${t.name} ${t.count}`;
    b.addEventListener("click", () => {
      state.selectedTags.has(t.id) ? state.selectedTags.delete(t.id) : state.selectedTags.add(t.id);
      loadFiltered(); renderCapsules();
    });
    box.appendChild(b);
  }
}
// Filtered list load: aborts the previous in-flight request, ignores any
// response superseded by a newer one, and never rejects — failures show a
// toast and clear the loading state instead of failing silently.
let listController = null, listSeq = 0;
async function loadFiltered() {
  const q = new URLSearchParams();
  if (state.search) q.set("search", state.search);
  if (state.selectedTags.size) q.set("tags", [...state.selectedTags].join(","));
  if (state.chinese) q.set("chinese", "1");
  if (state.minRating) q.set("minRating", String(state.minRating));
  if (state.unseenOnly) q.set("unseen", "1");
  q.set("sort", state.sort);
  const url = "/api/links?" + q.toString();
  return dedupGet(url, async () => {
    if (listController) listController.abort();
    const controller = new AbortController();
    listController = controller;
    const mySeq = ++listSeq;
    setListLoading(true);
    try {
      const res = await api(url, { signal: controller.signal });
      if (mySeq !== listSeq) return; // superseded by a newer filter change
      state.links = res.links; renderGrid();
    } catch (e) {
      if (e && e.name === "AbortError") return;
      if (mySeq !== listSeq) return;
      toast(e && e.message ? e.message : "加载失败");
    } finally {
      setListLoading(false);
    }
  });
}
function cardEl(l) {
  const d = document.createElement("div"); d.className = "card";
  const host = (() => { try { return new URL(l.url).hostname; } catch { return ""; } })();
  d.innerHTML = `
    ${l.cover ? `<img class="cover" src="${escapeHtml(l.cover)}" alt="" loading="lazy">` : `<div class="cover" style="display:flex;align-items:center;justify-content:center;color:var(--muted)">${host}</div>`}
    <button class="star ${l.favorite ? "on" : ""}" title="收藏">★</button>
    ${l.healthStatus === "dead" ? `<span class="health">已失效</span>` : l.healthStatus === "redirect" ? `<span class="health">已跳转</span>` : l.healthStatus === "unknown" ? `<span class="health">未知</span>` : ""}
    ${l.rating ? `<span class="rating-badge">★ ${l.rating}</span>` : ""}
    <button class="later ${l.watchLater ? "on" : ""}" title="稍后看">◷</button>
    ${l.seen ? `<span class="seen-mark">已看</span>` : ""}
    <div class="title">${escapeHtml(l.title || l.url)}</div>
    <div class="meta">${escapeHtml(host)}${l.tags && l.tags.length ? " · " + escapeHtml(l.tags.map((t) => t.name).join(" ")) : ""}</div>`;
  d.querySelector(".star").addEventListener("click", async (e) => { e.stopPropagation(); await toggleField(l.id, "favorite", !l.favorite); });
  d.querySelector(".later").addEventListener("click", async (e) => { e.stopPropagation(); await toggleField(l.id, "watchLater", !l.watchLater); });
  d.addEventListener("click", () => openDetail(l.id));
  return d;
}
function escapeHtml(s) { return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
async function toggleField(id, field, value) {
  try {
    await api("/api/links/" + id, { method: "PATCH", body: JSON.stringify({ [field]: value }) });
    await loadFiltered();
  } catch (e) {
    if (e && e.name === "AbortError") return;
    toast(e && e.message ? e.message : "操作失败");
  }
}
function renderGrid() {
  const g = $("#grid"); g.innerHTML = "";
  $("#emptyMsg").classList.toggle("hidden", state.links.length > 0);
  for (const l of state.links) g.appendChild(cardEl(l));
}
// Search is debounced 300 ms so typing does not fire a request per keystroke.
let searchTimer = null;
$("#searchInput").addEventListener("input", (e) => {
  state.search = e.target.value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { loadFiltered(); }, 300);
});
$("#sortSelect").addEventListener("change", (e) => { state.sort = e.target.value; loadFiltered(); });
$("#ratingFilter").addEventListener("change", (e) => { state.minRating = Number(e.target.value); loadFiltered(); });
$("#unseenFilter").addEventListener("change", (e) => { state.unseenOnly = e.target.checked; loadFiltered(); });
$("#randomBtn").addEventListener("click", async () => {
  const q = new URLSearchParams();
  if (state.selectedTags.size) q.set("tags", [...state.selectedTags].join(","));
  if (state.chinese) q.set("chinese", "1");
  try { const r = await api("/api/random?" + q.toString()); openDetail(r.link.id); }
  catch (e) { toast(e.message); }
});

// ---------------- tags page ----------------
function renderTagList() {
  const box = $("#tagList"); box.innerHTML = "";
  for (const t of state.tags) {
    const row = document.createElement("div"); row.className = "tag-row";
    row.innerHTML = `<span>${escapeHtml(t.name)}（${t.count}）</span><span>
      <button class="btn small" data-act="filter">筛选</button>
      <button class="btn small" data-act="rename">改名</button>
      <button class="btn small danger" data-act="del">删除</button></span>`;
    row.querySelector('[data-act="filter"]').addEventListener("click", () => {
      state.selectedTags = new Set([t.id]); state.chinese = false; showView("home"); loadFiltered(); renderCapsules();
    });
    row.querySelector('[data-act="rename"]').addEventListener("click", guarded(async () => {
      const name = prompt("新标签名", t.name); if (!name || name.trim() === t.name) return;
      await api("/api/tags/" + t.id, { method: "PATCH", body: JSON.stringify({ name: name.trim() }) });
      await loadAll(); renderTagList();
    }));
    row.querySelector('[data-act="del"]').addEventListener("click", guarded(async () => {
      if (!confirm(`删除标签「${t.name}」？条目本身不会被删除。`)) return;
      await api("/api/tags/" + t.id, { method: "DELETE" }); await loadAll(); renderTagList();
    }));
    box.appendChild(row);
  }
}
$("#createTagBtn").addEventListener("click", guarded(async () => {
  const name = $("#newTagInput").value.trim(); if (!name) return;
  await api("/api/tags", { method: "POST", body: JSON.stringify({ name }) });
  $("#newTagInput").value = ""; await loadAll(); renderTagList();
}));

// ---------------- favorites ----------------
$("#favTabFav").addEventListener("click", () => { state.favTab = "fav"; $("#favTabFav").classList.add("active"); $("#favTabLater").classList.remove("active"); renderFav(); });
$("#favTabLater").addEventListener("click", () => { state.favTab = "later"; $("#favTabLater").classList.add("active"); $("#favTabFav").classList.remove("active"); renderFav(); });
// Fav list: identical concurrent loads share one request; a stale response
// (older tab) never overwrites a newer one; failures toast and clear the
// loading state instead of failing silently.
let favSeq = 0;
async function renderFav() {
  const url = state.favTab === "fav" ? "/api/links?favorite=1" : "/api/links?watchLater=1";
  const mySeq = ++favSeq;
  setFavLoading(true);
  try {
    const res = await dedupGet(url, () => api(url));
    if (mySeq !== favSeq) return; // superseded by a newer tab switch
    const g = $("#favGrid"); g.innerHTML = "";
    $("#favEmpty").classList.toggle("hidden", res.links.length > 0);
    for (const l of res.links) g.appendChild(cardEl(l));
  } catch (e) {
    if (e && e.name === "AbortError") return;
    if (mySeq !== favSeq) return;
    toast(e && e.message ? e.message : "加载失败");
  } finally {
    if (mySeq === favSeq) setFavLoading(false);
  }
}

// ---------------- add ----------------
function renderAddTagPicker() {
  const box = $("#addTagPicker"); box.innerHTML = "";
  for (const t of state.tags) {
    const b = document.createElement("button");
    b.className = "cap" + (state.addTags.has(t.name) ? " active" : ""); b.textContent = t.name;
    b.addEventListener("click", () => { state.addTags.has(t.name) ? state.addTags.delete(t.name) : state.addTags.add(t.name); renderAddTagPicker(); });
    box.appendChild(b);
  }
}
// Browser-side shrink: max 640 px wide, JPEG 0.82. No server-side resizing.
async function shrinkImage(file) {
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
  const scale = Math.min(1, 640 / img.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale); canvas.height = Math.round(img.height * scale);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.82);
}
$("#fetchBtn").addEventListener("click", async () => {
  const url = $("#addUrl").value.trim(); if (!url) { $("#fetchMsg").textContent = "请先粘贴链接"; return; }
  $("#fetchMsg").textContent = "正在抓取…";
  try {
    const r = await api("/api/fetch-metadata", { method: "POST", body: JSON.stringify({ url }) });
    if (!r.ok) { $("#fetchMsg").textContent = "抓取失败：" + (r.reason || "未知原因") + "，可以手动填写标题和封面。"; return; }
    if (r.title) $("#addTitle").value = r.title;
    state.addCoverKey = r.coverKey || null; state.addCoverUrl = r.coverUrl || null;
    if (r.coverUrl) { $("#fetchCover").src = r.coverUrl; $("#fetchTitle").textContent = r.title || ""; $("#fetchPreview").classList.remove("hidden"); }
    $("#fetchMsg").textContent = r.title || r.coverKey ? "已抓到，请确认后保存。" : "没有抓到标题和封面，请手动填写。";
  } catch (e) { $("#fetchMsg").textContent = "抓取失败：" + e.message + "，可以手动填写。"; }
});
$("#addCoverFile").addEventListener("change", async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const dataUrl = await shrinkImage(f);
    const r = await api("/api/upload-cover", { method: "POST", body: JSON.stringify({ dataUrl }) });
    state.addCoverKey = r.coverKey; state.addCoverUrl = r.coverUrl;
    $("#fetchCover").src = r.coverUrl; $("#fetchPreview").classList.remove("hidden");
    toast("封面已上传（浏览器端已缩小）");
  } catch (err) { toast("封面上传失败：" + err.message); }
});
$("#saveBtn").addEventListener("click", async () => {
  const url = $("#addUrl").value.trim();
  if (!url) { $("#addMsg").textContent = "请先粘贴链接"; return; }
  if (!state.addTags.size) { $("#addMsg").textContent = "保存前必须先选至少一个标签"; return; }
  let coverKey = state.addCoverKey, coverUrl = state.addCoverUrl;
  const coverInput = $("#addCoverUrl").value.trim();
  if (coverInput && !coverKey) {
    // Manual cover URL: server fetches it as a cover (same public-URL validation as og images).
    try { const r = await api("/api/upload-cover", { method: "POST", body: JSON.stringify({ imageUrl: coverInput }) }); coverKey = r.coverKey; coverUrl = r.coverUrl; }
    catch (e) { $("#addMsg").textContent = "封面地址抓取失败：" + e.message + "，可不填封面直接保存。"; return; }
  }
  try {
    await api("/api/links", { method: "POST", body: JSON.stringify({ url, title: $("#addTitle").value.trim() || url, tags: [...state.addTags], coverKey, coverUrl }) });
    $("#addUrl").value = ""; $("#addTitle").value = ""; $("#addCoverUrl").value = "";
    state.addTags.clear(); state.addCoverKey = null; state.addCoverUrl = null;
    $("#fetchPreview").classList.add("hidden"); $("#addMsg").textContent = "";
    toast("已保存"); await loadAll(); showView("home");
  } catch (e) { $("#addMsg").textContent = e.message; }
});

// ---------------- detail ----------------
// Detail load: shows the detail view with a loading state immediately,
// aborts a previous in-flight detail request, and never leaves a stale
// response or a silent failure — errors toast and return to home.
let detailController = null, detailSeq = 0;
async function openDetail(id) {
  state.detailId = id;
  if (detailController) detailController.abort();
  const controller = new AbortController();
  detailController = controller;
  const mySeq = ++detailSeq;
  showView("detail");
  setDetailLoading(true);
  // Clear the previous entry's content while the new one loads.
  $("#detailCover").style.display = "none";
  $("#detailTitle").value = ""; $("#detailNote").value = ""; $("#detailMeta").textContent = "";
  $("#detailTagPicker").innerHTML = ""; $("#relatedGrid").innerHTML = "";
  let r;
  try {
    r = await api("/api/links/" + id, { signal: controller.signal });
  } catch (e) {
    if (mySeq === detailSeq) setDetailLoading(false);
    if (e && e.name === "AbortError") return;
    if (mySeq !== detailSeq) return;
    toast(e && e.message ? e.message : "加载失败");
    showView("home");
    return;
  }
  if (mySeq !== detailSeq) return; // superseded by a newer detail open
  setDetailLoading(false);
  const l = r.link;
  $("#detailCover").src = l.cover || "";
  $("#detailCover").style.display = l.cover ? "" : "none";
  $("#detailCoverMsg").textContent = "";
  $("#detailTitle").value = l.title || "";
  $("#detailNote").value = l.note || "";
  $("#detailMeta").textContent = `${l.url} · 添加于 ${l.createdAt || ""}${l.seenAt ? " · 已看 " + l.seenAt : ""}${l.healthStatus ? " · 链接状态：" + l.healthStatus : ""}`;
  renderStars(l.rating);
  const box = $("#detailTagPicker"); box.innerHTML = "";
  const current = new Set(l.tags.map((t) => t.name));
  for (const t of state.tags) {
    const b = document.createElement("button");
    b.className = "cap" + (current.has(t.name) ? " active" : ""); b.textContent = t.name;
    b.addEventListener("click", guarded(async () => {
      current.has(t.name) ? current.delete(t.name) : current.add(t.name);
      await api("/api/links/" + id, { method: "PATCH", body: JSON.stringify({ tags: [...current] }) });
      openDetail(id); await loadAll();
    }));
    box.appendChild(b);
  }
  $("#detailFavBtn").textContent = l.favorite ? "已收藏 ★" : "收藏";
  $("#detailLaterBtn").textContent = l.watchLater ? "已在稍后看" : "稍后看";
  const rg = $("#relatedGrid"); rg.innerHTML = "";
  for (const rel of r.related || []) rg.appendChild(cardEl(rel));
  showView("detail");
}
function renderStars(rating) {
  const box = $("#detailStars"); box.innerHTML = "";
  for (let i = 1; i <= 5; i++) {
    const s = document.createElement("span"); s.textContent = "★"; s.className = rating && i <= rating ? "lit" : "";
    s.addEventListener("click", guarded(async () => {
      const next = rating === i ? null : i;
      await api("/api/links/" + state.detailId, { method: "PATCH", body: JSON.stringify({ rating: next }) });
      renderStars(next); await loadAll();
    }));
    box.appendChild(s);
  }
}
$("#backBtn").addEventListener("click", () => showView("home"));
$("#detailTitle").addEventListener("change", guarded(async (e) => { await api("/api/links/" + state.detailId, { method: "PATCH", body: JSON.stringify({ title: e.target.value }) }); await loadAll(); }));
$("#detailNote").addEventListener("change", guarded(async (e) => { await api("/api/links/" + state.detailId, { method: "PATCH", body: JSON.stringify({ note: e.target.value }) }); }));
$("#openOriginalBtn").addEventListener("click", guarded(async () => {
  const r = await api("/api/links/" + state.detailId);
  window.open(r.link.url, "_blank", "noopener");
  await api("/api/links/" + state.detailId, { method: "PATCH", body: JSON.stringify({ seen: true }) });
  await loadAll();
}));
$("#detailFavBtn").addEventListener("click", guarded(async () => { const r = await api("/api/links/" + state.detailId); await toggleField(state.detailId, "favorite", !r.link.favorite); openDetail(state.detailId); }));
$("#detailLaterBtn").addEventListener("click", guarded(async () => { const r = await api("/api/links/" + state.detailId); await toggleField(state.detailId, "watchLater", !r.link.watchLater); openDetail(state.detailId); }));
$("#detailDeleteBtn").addEventListener("click", guarded(async () => {
  if (!confirm("确定删除这条链接吗？")) return;
  await api("/api/links/" + state.detailId, { method: "DELETE" });
  await loadAll(); showView("home");
}));
// Replace the cover of an existing entry: pick a local image (shrunk in
// the browser, like the add page) or paste a remote image URL. The file is
// uploaded via /api/upload-cover first, then PATCH sets the R2 coverKey.
$("#detailCoverFile").addEventListener("change", async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const dataUrl = await shrinkImage(f);
    const r = await api("/api/upload-cover", { method: "POST", body: JSON.stringify({ dataUrl }) });
    await api("/api/links/" + state.detailId, { method: "PATCH", body: JSON.stringify({ coverKey: r.coverKey }) });
    $("#detailCoverMsg").textContent = "封面已更换";
    openDetail(state.detailId); await loadAll();
  } catch (err) { $("#detailCoverMsg").textContent = "封面更换失败：" + err.message; }
  e.target.value = "";
});
$("#detailCoverUrlBtn").addEventListener("click", async () => {
  const u = $("#detailCoverUrl").value.trim();
  if (!u) { $("#detailCoverMsg").textContent = "请先粘贴封面图片地址"; return; }
  try {
    await api("/api/links/" + state.detailId, { method: "PATCH", body: JSON.stringify({ coverImageUrl: u }) });
    $("#detailCoverMsg").textContent = "封面已更换";
    $("#detailCoverUrl").value = "";
    openDetail(state.detailId); await loadAll();
  } catch (err) { $("#detailCoverMsg").textContent = "封面更换失败：" + err.message; }
});

// ---------------- settings ----------------
$("#exportBtn").addEventListener("click", guarded(async () => {
  const withCovers = $("#exportCovers").checked ? "?covers=1" : "";
  const res = await fetch("/api/export" + withCovers, { headers: { "x-api-key": getKey() }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error("导出失败 " + res.status);
  const data = await res.json();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = `link-collection-backup-${new Date().toISOString().slice(0, 10)}.json`; a.click();
  toast("已导出 " + (data.links ? data.links.length : 0) + " 条");
}));
$("#importBtn").addEventListener("click", async () => {
  const f = $("#importFile").files[0]; if (!f) { toast("请先选择备份 JSON 文件"); return; }
  let backup;
  try { backup = JSON.parse(await f.text()); } catch { toast("文件不是有效的 JSON"); return; }
  if (!Array.isArray(backup.links)) { toast("备份里没有 links 数组"); return; }
  const mode = confirm("点「确定」= 合并（跳过重复链接），点「取消」= 覆盖（先清空现有链接，不可撤销）") ? "merge" : "replace";
  try {
    // Batch 1: Dry Run preview first, then confirm, then the real import.
    const preview = await api("/api/import", { method: "POST", body: JSON.stringify({ mode, dryRun: true, links: backup.links }) });
    const errLines = (preview.errors || []).slice(0, 5).map((e) => `第 ${e.index + 1} 条：${e.reason}`).join("\n");
    const warnLines = (preview.warnings || []).slice(0, 5).map((w) => `警告：${w.reason}`).join("\n");
    if (preview.errors && preview.errors.length) {
      toast(`校验失败 ${preview.errors.length} 条，未导入`);
      alert(`备份校验失败，整单未导入：\n${errLines}`);
      return;
    }
    const summary = `预览：共 ${preview.total} 条，将导入 ${preview.wouldImport} 条，跳过 ${preview.wouldSkip} 条` +
      (mode === "replace" ? `，将清空现有 ${preview.currentCount} 条` : "") +
      (warnLines ? `\n${warnLines}` : "");
    if (!confirm(summary + "\n\n确定执行导入吗？")) return;
    if (mode === "replace") {
      // Replace recovery: download a backup of the CURRENT library first
      // and keep it on this machine — if the replace goes wrong, re-import
      // that file in replace mode to restore.
      try {
        const res = await fetch("/api/export", { headers: { "x-api-key": getKey() }, signal: AbortSignal.timeout(60000) });
        const data = await res.json();
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `link-collection-before-replace-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        toast("已先导出当前备份，覆盖后可用它恢复");
      } catch { /* export is best-effort; the import still asks below */ }
      if (!confirm("覆盖会先清空现有全部链接，确定继续吗？")) return;
    }
    const r = await api("/api/import", { method: "POST", body: JSON.stringify({ mode, links: backup.links, confirmed: mode === "replace", dryRunCurrentCount: preview.currentCount }) });
    const warnMsg = (r.warnings || []).length ? `（${r.warnings.length} 条警告）` : "";
    toast(`导入完成：${r.imported} 条，跳过 ${r.skipped} 条${warnMsg}`);
    await loadAll();
  } catch (e) { toast("导入失败：" + e.message); }
});
$("#checkLinksBtn").addEventListener("click", async () => {
  $("#maintMsg").textContent = "正在检查…";
  try { const r = await api("/api/check-links", { method: "POST", body: JSON.stringify({}) }); $("#maintMsg").textContent = `检查完成：共 ${r.checked} 条，正常 ${r.summary.ok}，跳转 ${r.summary.redirect}，失效 ${r.summary.dead}，未知 ${r.summary.unknown}（被反爬挡住的标「未知」，不会删除）`; await loadAll(); }
  catch (e) { $("#maintMsg").textContent = "检查失败：" + e.message; }
});
$("#backfillBtn").addEventListener("click", async () => {
  // Batch 3: backfill runs in bounded batches of 10 with a server-side
  // resume cursor; loop here until the server says there is nothing
  // left (max 20 batches), updating progress after each batch. A batch
  // that fills nothing and still has failures stops the loop — those
  // links stay coverless and are retried by the next manual run.
  let afterId = 0, filled = 0, failed = 0, skipped = 0, attempted = 0, batches = 0;
  try {
    for (;;) {
      const r = await api("/api/backfill-covers", { method: "POST", body: JSON.stringify({ afterId }) });
      batches++;
      attempted += r.attempted; filled += r.filled; failed += r.failed.length; skipped += r.skipped;
      $("#maintMsg").textContent = `补抓进行中：第 ${batches} 批，已尝试 ${attempted} 条，成功 ${filled} 条，失败 ${failed} 条，剩余 ${r.remainingMissing} 条…`;
      if (!r.hasMore || batches >= 20) break;
      if (r.attempted === 0) break;
      if (r.filled === 0 && r.failed.length > 0 && !r.hasMore) break;
      afterId = r.nextCursor;
      if (r.filled === 0 && r.failed.length === r.attempted && r.attempted > 0) break; // no progress: stop, retry manually later
    }
    $("#maintMsg").textContent = `补抓完成：共 ${batches} 批，尝试 ${attempted} 条，成功 ${filled} 条，跳过（无封面）${skipped} 条，失败 ${failed} 条`;
    await loadAll();
  } catch (e) { $("#maintMsg").textContent = "补抓失败：" + e.message; }
});
$("#orphanBtn").addEventListener("click", async () => {
  // Batch 3: orphan report is READ-ONLY — it only lists R2 objects no
  // link references (and D1 references whose R2 object is missing).
  // Nothing is deleted by this check, or by any button in the app.
  $("#orphanMsg").textContent = "正在巡检孤儿封面…";
  try {
    const r = await api("/api/orphans");
    const size = r.orphanTotalSize >= 1024 * 1024 ? `${(r.orphanTotalSize / 1024 / 1024).toFixed(1)} MB` : `${Math.round(r.orphanTotalSize / 1024)} KB`;
    let msg = `巡检完成：R2 共 ${r.r2Count} 个文件，被引用 ${r.referencedCount} 个，孤儿 ${r.orphanCount} 个（${size}），缺失引用 ${r.missingCount} 个`;
    if (r.orphanCount > 0) msg += "。孤儿文件未删除，仅列出供人工确认：" + r.orphans.slice(0, 5).map((o) => o.key).join("、") + (r.orphanCount > 5 ? ` 等 ${r.orphanCount} 个` : "");
    if (r.missingCount > 0) msg += "。缺失封面的链接：" + r.missing.slice(0, 5).map((m) => `#${m.linkId}`).join("、");
    $("#orphanMsg").textContent = msg;
  } catch (e) { $("#orphanMsg").textContent = "巡检失败：" + e.message; }
});

// ---------------- quick hide ----------------
$("#quickHideBtn").addEventListener("click", () => {
  $("#app").classList.add("hidden"); $("#hidePage").classList.remove("hidden");
  tickClock();
});
$("#restoreBtn").addEventListener("click", () => { $("#hidePage").classList.add("hidden"); $("#app").classList.remove("hidden"); });
function tickClock() {
  const el = $("#hideClock"); if (!el) return;
  el.textContent = new Date().toLocaleString("zh-CN", { hour12: false });
  if (!$("#hidePage").classList.contains("hidden")) setTimeout(tickClock, 1000);
}

// ---------------- boot ----------------
if (!getKey()) showKeyModal("");
else loadAll().catch((e) => { if (e.message !== "unauthorized") toast(e.message); });
