// Batch 4 frontend tests — Node's built-in runner, no dependencies.
// Loads the real public/app.js in a vm with stubbed DOM/localStorage/fetch
// and drives it through its own event listeners. All data is synthetic
// (example.com); nothing here touches production D1/R2.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

const APP_SRC = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const HTML_SRC = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unhandled = [];
process.on("unhandledRejection", (r) => unhandled.push(r));

// ---- minimal DOM stubs ----
function makeEl(tag = "div") {
  const listeners = {};
  const classes = new Set();
  let html = "";
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : force;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
      contains: (c) => classes.has(c),
    },
    dataset: {},
    style: {},
    value: "",
    textContent: "",
    files: [],
    checked: false,
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    removeEventListener: () => {},
    appendChild: (child) => { el.children.push(child); return child; },
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    click: () => fire(el, "click"),
    _listeners: listeners,
    _classes: classes,
  };
  Object.defineProperty(el, "innerHTML", {
    get: () => html,
    set: (v) => { html = v; if (v === "") el.children.length = 0; },
  });
  return el;
}

function fire(el, type, event = {}) {
  for (const fn of el._listeners[type] || []) fn({ ...event, target: el, stopPropagation() {} });
}

// Synthetic API payloads (example.com only).
function defaultImpl(url, opts = {}) {
  const u = new URL(url, "https://x.test");
  let payload;
  if (u.pathname === "/api/links") {
    const q = u.searchParams.get("search");
    payload = q
      ? { links: [{ id: 99, url: "https://example.com/" + q, title: "t-" + q, tags: [], favorite: false, watchLater: false, seen: false, rating: 0 }] }
      : { links: [{ id: 1, url: "https://example.com/a", title: "Alpha", tags: [], favorite: false, watchLater: false, seen: false, rating: 0 }] };
  } else if (u.pathname === "/api/tags") {
    payload = { tags: [{ id: 1, name: "测试", count: 1 }] };
  } else if (/^\/api\/links\/\d+$/.test(u.pathname) && (opts.method || "GET") === "GET") {
    payload = { link: { id: 1, url: "https://example.com/a", title: "Alpha", note: "", tags: [], favorite: false, watchLater: false, seen: false, rating: 0, createdAt: "2026-01-01" }, related: [] };
  } else {
    payload = { ok: true };
  }
  return Promise.resolve({ status: 200, ok: true, json: async () => payload });
}

function delayedImpl(delayMs) {
  return (url, opts = {}) => new Promise((resolve, reject) => {
    const sig = opts.signal;
    if (sig?.aborted) return reject(new DOMException("aborted", "AbortError"));
    const onAbort = () => { clearTimeout(t); reject(new DOMException("aborted", "AbortError")); };
    sig?.addEventListener("abort", onAbort, { once: true });
    const t = setTimeout(() => {
      sig?.removeEventListener("abort", onAbort);
      defaultImpl(url, opts).then(resolve, reject);
    }, delayMs);
  });
}

function boot({ key = "", impl = defaultImpl } = {}) {
  const store = new Map(key ? [["lc_api_key", key]] : []);
  const elements = new Map();
  const calls = [];
  let currentImpl = impl;
  const sandbox = {
    document: {
      querySelector: (sel) => { if (!elements.has(sel)) elements.set(sel, makeEl()); return elements.get(sel); },
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    fetch: (url, opts = {}) => {
      calls.push({ url, method: opts.method || "GET", signal: opts.signal });
      return currentImpl(url, opts);
    },
    setTimeout, clearTimeout,
    URL, URLSearchParams, AbortController, AbortSignal, DOMException, Blob, console,
    prompt: () => null, confirm: () => true, alert: () => {},
    Image: class { constructor() { setTimeout(() => { if (this.onload) this.onload(); }, 0); } },
  };
  sandbox.window = { ...sandbox, addEventListener: () => {}, open: () => {} };
  vm.createContext(sandbox);
  vm.runInContext(APP_SRC, sandbox, { filename: "app.js" });
  unhandled.length = 0;
  return {
    el: (sel) => sandbox.document.querySelector(sel),
    calls,
    setImpl: (fn) => { currentImpl = fn; },
    clearCalls: () => { calls.length = 0; },
  };
}

test("search debounce: typing 3 chars fires exactly one search request", async () => {
  const app = boot({ key: "k" });
  await sleep(50);
  app.clearCalls();
  const input = app.el("#searchInput");
  for (const v of ["a", "ab", "abc"]) { input.value = v; fire(input, "input"); await sleep(50); }
  await sleep(500);
  const searches = app.calls.filter((c) => c.url.includes("search="));
  assert.equal(searches.length, 1, `expected 1 search request, got ${searches.length}: ${JSON.stringify(searches.map((c) => c.url))}`);
  assert.ok(searches[0].url.includes("search=abc"), "the one request must carry the latest input");
  assert.ok(app.el("#listLoading")._classes.has("hidden"), "loading indicator cleared after success");
  assert.equal(unhandled.length, 0, "no unhandled rejections");
});

test("stale search is aborted and its response never overwrites newer results", async () => {
  const app = boot({ key: "k", impl: delayedImpl(500) });
  await sleep(650); // boot load settles
  app.clearCalls();
  const input = app.el("#searchInput");
  input.value = "x"; fire(input, "input");
  await sleep(450); // debounce fires, first request in flight
  input.value = "xy"; fire(input, "input");
  await sleep(500); // debounce fires, second request starts and aborts the first
  assert.equal(app.calls.length, 2, "two search requests fired");
  assert.equal(app.calls[0].signal.aborted, true, "first request's signal was aborted");
  await sleep(700); // second request resolves (500 ms delay + timer slack under parallel load)
  const grid = app.el("#grid");
  assert.equal(grid.children.length, 1, "grid shows one result");
  assert.ok(grid.children[0].innerHTML.includes("t-xy"), "grid shows the newer result, not the stale one");
  assert.ok(app.el("#listLoading")._classes.has("hidden"), "loading indicator cleared");
  assert.equal(unhandled.length, 0, "no unhandled rejections");
});

test("failed search toasts the error, clears loading, no unhandled rejection", async () => {
  const app = boot({ key: "k" });
  await sleep(50);
  app.setImpl((url, opts) => {
    if (url.includes("search=")) return Promise.reject(new Error("boom"));
    return defaultImpl(url, opts);
  });
  app.clearCalls();
  const input = app.el("#searchInput");
  input.value = "z"; fire(input, "input");
  await sleep(500);
  assert.ok(app.el("#toast").textContent.includes("boom"), `toast should show the error, got: ${app.el("#toast").textContent}`);
  assert.ok(app.el("#listLoading")._classes.has("hidden"), "loading indicator cleared on error");
  assert.equal(unhandled.length, 0, "no unhandled rejections");
});

test("concurrent loadAll shares one in-flight request (no duplicate links+tags)", async () => {
  const app = boot({ key: "" }); // boot shows key modal, no fetch
  await sleep(20);
  app.el("#keyInput").value = "k";
  fire(app.el("#keySaveBtn"), "click");
  fire(app.el("#keySaveBtn"), "click");
  await sleep(100);
  assert.equal(app.calls.filter((c) => c.url === "/api/links").length, 1, "one /api/links call");
  assert.equal(app.calls.filter((c) => c.url === "/api/tags").length, 1, "one /api/tags call");
  assert.equal(unhandled.length, 0, "no unhandled rejections");
});

test("detail open shows loading, then populates from the live response", async () => {
  const app = boot({ key: "k" });
  await sleep(50);
  app.setImpl(delayedImpl(300));
  const card = app.el("#grid").children[0];
  assert.ok(card, "boot rendered a card");
  fire(card, "click");
  await sleep(50);
  assert.ok(!app.el("#detailLoading")._classes.has("hidden"), "detail loading visible while fetching");
  await sleep(400);
  assert.equal(app.el("#detailTitle").value, "Alpha", "detail populated with the fetched title");
  assert.ok(app.el("#detailLoading")._classes.has("hidden"), "detail loading cleared");
  assert.equal(unhandled.length, 0, "no unhandled rejections");
});

test("export HTTP failure toasts instead of failing silently", async () => {
  const app = boot({ key: "k" });
  await sleep(50);
  app.setImpl((url, opts) => {
    if (url.startsWith("/api/export")) return Promise.resolve({ status: 500, ok: false, json: async () => ({}) });
    return defaultImpl(url, opts);
  });
  fire(app.el("#exportBtn"), "click");
  await sleep(100);
  assert.ok(app.el("#toast").textContent.includes("导出失败 500"), `toast should report the export failure, got: ${app.el("#toast").textContent}`);
  assert.equal(unhandled.length, 0, "no unhandled rejections");
});

test("source contains the Batch 4 mechanisms and loading elements exist", () => {
  for (const needle of [
    "AbortController", "AbortSignal.any", "setTimeout(() => { loadFiltered(); }, 300)",
    "unhandledrejection", "dedupGet", "loadAllInflight", "listLoading", "favLoading", "detailLoading",
  ]) assert.ok(APP_SRC.includes(needle), `app.js missing: ${needle}`);
  for (const id of ["listLoading", "favLoading", "detailLoading"]) {
    assert.ok(HTML_SRC.includes(`id="${id}"`), `index.html missing #${id}`);
  }
});
