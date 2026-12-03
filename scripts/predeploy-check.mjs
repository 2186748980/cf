// Pre-deploy check (Batch 5, P2-09). One command, fails loudly:
//   node scripts/predeploy-check.mjs
// Steps:
//   1. Syntax check every deployable + test + script JS file (node --check)
//   2. Full test suite (node --test "tests/*.test.mjs") — offline, synthetic data
//   3. Migration / config sanity: wrangler.toml bindings + schema.sql applies
//      cleanly to a throwaway in-memory SQLite DB with the expected tables
//   4. Sensitive-information scan: no real API key / secret / token value in
//      any file that gets deployed (functions/, public/, wrangler.toml)
// Exit code 0 only when every check passes. Run this before every deploy;
// `wrangler pages deploy` is never run without it passing first.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const notes = [];

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(name);
}
function listFiles(dir, exts) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (["node_modules", ".wrangler", ".git"].includes(e.name)) continue;
        walk(p);
      } else if (exts.some((x) => p.endsWith(x))) out.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

// ---- 1. syntax ---------------------------------------------------------------
{
  const files = [
    ...listFiles(path.join(ROOT, "functions"), [".js"]),
    ...listFiles(path.join(ROOT, "public"), [".js"]),
    ...listFiles(path.join(ROOT, "scripts"), [".mjs", ".js"]),
    ...listFiles(path.join(ROOT, "tests"), [".mjs"]),
  ];
  let bad = 0;
  for (const f of files) {
    try {
      await run(process.execPath, ["--check", f]);
    } catch (e) {
      bad++;
      console.log(`  syntax error in ${path.relative(ROOT, f)}: ${(e.stderr || e.message).trim().split("\n").slice(0, 3).join(" ")}`);
    }
  }
  check(`syntax check (${files.length} files)`, bad === 0, bad ? `${bad} file(s) failed` : "");
}

// ---- 2. test suite -------------------------------------------------------------
{
  try {
    await run(process.execPath, ["--test", "tests/*.test.mjs"], { cwd: ROOT, timeout: 300000 });
    check("test suite (node --test \"tests/*.test.mjs\")", true);
  } catch (e) {
    check("test suite (node --test \"tests/*.test.mjs\")", false, "see output above");
    console.log((e.stdout || "").trim().split("\n").slice(-25).join("\n"));
  }
}

// ---- 3. config + schema sanity ----------------------------------------------
{
  const toml = fs.readFileSync(path.join(ROOT, "wrangler.toml"), "utf8");
  const hasDb = /\[\[d1_databases\]\][\s\S]*?binding\s*=\s*"DB"/.test(toml);
  const dbId = toml.match(/database_id\s*=\s*"([^"]+)"/)?.[1] || "";
  const hasR2 = /\[\[r2_buckets\]\][\s\S]*?binding\s*=\s*"COVERS"/.test(toml);
  const bucketOk = /bucket_name\s*=\s*"link-collection-covers"/.test(toml);
  const outDirOk = /pages_build_output_dir\s*=\s*"public"/.test(toml);
  check("wrangler.toml: D1 binding DB + database_id is a UUID", hasDb && /^[0-9a-f-]{36}$/i.test(dbId), dbId || "missing");
  check("wrangler.toml: R2 binding COVERS + bucket link-collection-covers", hasR2 && bucketOk);
  check("wrangler.toml: pages_build_output_dir = public", outDirOk);
  check("wrangler.toml: no secret VALUES in config (names only)", !/API_KEY\s*=\s*"[^"]+"/.test(toml) && !/COVER_SIGN_SECRET\s*=\s*"[^"]+"/.test(toml));
  const gitignore = fs.existsSync(path.join(ROOT, ".gitignore")) ? fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8") : "";
  check(".gitignore covers .dev.vars and .wrangler", gitignore.includes(".dev.vars") && gitignore.includes(".wrangler"));

  // schema.sql must apply cleanly to a throwaway DB and create the tables.
  let schemaOk = false;
  let schemaDetail = "";
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec(fs.readFileSync(path.join(ROOT, "schema.sql"), "utf8"));
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
    const tags = db.prepare("SELECT name FROM tags ORDER BY id").all().map((r) => r.name);
    schemaOk = ["links", "tags", "link_tags"].every((t) => tables.includes(t)) && tags.includes("中出") && tags.includes("中文对白");
    schemaDetail = `tables: ${tables.join(", ")}; seed tags: ${tags.join(", ")}`;
  } catch (e) {
    schemaDetail = `node:sqlite unavailable or schema failed: ${e.message}`;
  }
  check("schema.sql applies cleanly; links/tags/link_tags + seed tags exist", schemaOk, schemaDetail);
  const migDir = path.join(ROOT, "migrations");
  notes.push(fs.existsSync(migDir) ? `migrations/ present (${fs.readdirSync(migDir).length} file(s)) — apply in order before deploy` : "migrations/: none (no schema change in Batches 1–5)");
}

// ---- 4. sensitive-information scan --------------------------------------------
{
  const deployable = [
    ...listFiles(path.join(ROOT, "functions"), [".js"]),
    ...listFiles(path.join(ROOT, "public"), [".js", ".html", ".css"]),
    path.join(ROOT, "wrangler.toml"),
  ];
  // Real secret VALUES from local .dev.vars (never committed, gitignored).
  // The scan fails if any of those values appears in a deployable file.
  const secretValues = [];
  const devVars = path.join(ROOT, ".dev.vars");
  if (fs.existsSync(devVars)) {
    for (const line of fs.readFileSync(devVars, "utf8").split("\n")) {
      const m = line.match(/^\s*[A-Z0-9_]+\s*=\s*(.+?)\s*$/);
      if (m && m[1].length >= 8) secretValues.push(m[1]);
    }
  } else {
    notes.push(".dev.vars not present locally — real-value scan skipped (pattern scan still ran)");
  }
  const patterns = [
    [/ghp_[A-Za-z0-9]{20,}/, "GitHub personal access token"],
    [/github_pat_[A-Za-z0-9_]{20,}/, "GitHub fine-grained token"],
    [/sk-[A-Za-z0-9]{20,}/, "OpenAI-style API key"],
    [/xox[baprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
    [/AKIA[0-9A-Z]{16}/, "AWS access key id"],
    [/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, "private key block"],
    [/(api[_-]?key|cover[_-]?sign[_-]?secret)\s*[:=]\s*["'][^"'\s]{12,}["']/i, "hardcoded key/secret assignment"],
  ];
  let hits = [];
  for (const f of deployable) {
    const src = fs.readFileSync(f, "utf8");
    const rel = path.relative(ROOT, f);
    for (const v of secretValues) {
      if (src.includes(v)) hits.push(`${rel}: contains a value from .dev.vars`);
    }
    for (const [re, label] of patterns) {
      if (re.test(src)) hits.push(`${rel}: matches ${label}`);
    }
  }
  // Test-only literals (tests/, scripts/) are NOT deployable and are not
  // scanned here; deployable code must contain no secret at all, not even
  // a test one.
  check(`sensitive-information scan (${deployable.length} deployable files)`, hits.length === 0, hits.slice(0, 5).join("; "));
}

for (const n of notes) console.log(`NOTE  ${n}`);
console.log(failures.length ? `\nPREDEPLOY CHECK FAILED: ${failures.join("; ")}` : "\nPREDEPLOY CHECK PASSED");
process.exit(failures.length ? 1 : 0);
