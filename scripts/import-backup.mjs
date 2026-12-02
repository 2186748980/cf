// Import a Space export JSON into the deployed Cloudflare site.
// Usage (Windows PowerShell / cmd):
//   set LC_API_KEY=你的密钥
//   set LC_BASE_URL=https://link-collection.pages.dev
//   node scripts/import-backup.mjs ./backup.json --mode merge
//   node scripts/import-backup.mjs ./backup.json --mode replace
// --mode merge (default): skip URLs already in the DB.
// --mode replace: wipe the new DB's links first. No undo — be sure.
//   Batch 1: replace now requires confirmed: true in the request body
//   (mis-operation guard; the server returns 400 without it). This script
//   does NOT send it — run a Dry Run first (POST { mode, dryRun: true })
//   and only then call the real import with confirmed: true, or use the
//   Settings page import flow which does both steps for you.
// The script POSTs the backup JSON to /api/import. It does NOT try to
// download coverFetchUrl: Space cover URLs are relative ./blobs/... paths
// that do not exist on the new host, so covers are left empty here —
// run 补抓封面 in Settings afterwards. If the backup was exported with
// "封面一起打包", coverData (base64) IS included and will be uploaded.
import { readFile } from "node:fs/promises";

const file = process.argv[2];
const modeArg = process.argv.find((a) => a.startsWith("--mode="));
const mode = modeArg ? modeArg.split("=")[1] : "merge";
const base = (process.env.LC_BASE_URL || "").replace(/\/$/, "");
const key = process.env.LC_API_KEY;
if (!file) { console.error("用法: node scripts/import-backup.mjs <backup.json> [--mode=merge|replace]"); process.exit(1); }
if (!base) { console.error("请先设置环境变量 LC_BASE_URL，例如 https://link-collection.pages.dev"); process.exit(1); }
if (!key) { console.error("请先设置环境变量 LC_API_KEY（不要把密钥写进文件或命令历史里）"); process.exit(1); }
if (mode !== "merge" && mode !== "replace") { console.error("--mode 只能是 merge 或 replace"); process.exit(1); }

const backup = JSON.parse(await readFile(file, "utf-8"));
if (!Array.isArray(backup.links)) { console.error("备份文件里没有 links 数组"); process.exit(1); }
console.log(`导入 ${backup.links.length} 条，模式=${mode}，目标=${base}`);
const res = await fetch(`${base}/api/import`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-api-key": key },
  body: JSON.stringify({ mode, links: backup.links }),
  signal: AbortSignal.timeout(120000),
});
const data = await res.json().catch(() => ({}));
if (!res.ok || data.ok === false) {
  console.error("导入失败：", res.status, data.error || data);
  process.exit(1);
}
console.log(`完成：导入 ${data.imported} 条，跳过 ${data.skipped} 条`);
if (data.errors && data.errors.length) console.log("错误：", JSON.stringify(data.errors.slice(0, 10), null, 2));
console.log("提示：封面没有随 Space 备份带过来（coverFetchUrl 是旧站相对路径），请在新站设置里点「补抓封面」。");
