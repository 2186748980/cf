# 部署指南（安全部署 + 回滚）

- 项目：链接收藏（Cloudflare Pages + D1 `link-collection-db` + R2 `link-collection-covers`）
- 线上：https://link-collection-b7w.pages.dev/
- 部署方式：**GitHub `main` 分支推送即触发 Pages 自动部署**（仓库 2186748980/cf，`main`）。没有手动 `wrangler pages deploy` 步骤。
- 绑定名**不可改**：D1 绑定 `DB`（数据库 `link-collection-db`，id `d1f4febb-9c9d-4118-8648-bdf813cc9e10`）、R2 绑定 `COVERS`（桶 `link-collection-covers`）。Secrets（`API_KEY`、`COVER_SIGN_SECRET`）只存在于 Cloudflare Pages secrets 与本地 `.dev.vars`，**永不进仓库、永不进聊天记录**。

## 部署前（每次必做）

1. **备份生产库**（部署是生产影响操作，先备份再推）：
   ```bash
   curl -s -H "x-api-key: $LC_API_KEY" \
     https://link-collection-b7w.pages.dev/api/export \
     -o ~/workspace/cf-deploy-work/backup-before-<batch>-<YYYY-MM-DD>.json
   # 核对：total 应为 26，标签 中出 26 / 中文对白 3 / 素人 7
   ```
   密钥只从环境变量取，不写进命令历史以外的文件，不贴到聊天里。
2. **跑部署前检查**（任一失败即停，不推）：
   ```bash
   npm run predeploy   # node scripts/predeploy-check.mjs
   ```
   检查内容：全部 JS 语法 → 全量离线测试（151 个）→ wrangler.toml 绑定/输出目录/无密钥值 → `.gitignore` 覆盖 `.dev.vars` → `schema.sql` 干净建表 → 待部署文件敏感信息扫描。PASS 才继续。
3. **核对 diff**：`git diff` 逐项看；确认没有业务逻辑外的改动、没有密钥、没有生产数据文件。
4. **确认远程 HEAD 未动**：读 `GET /repos/2186748980/cf/commits/main`，推送时以该 SHA 为 parent；若已移动，先停下核对对方改了什么。

## 部署（推送）

- 一个批次 = 一个 commit，提交信息 `Batch N: ...`，不 force push、不改写历史。
- 推送后在 Cloudflare Dashboard（Pages → link-collection → Deployments）等本次部署变 **Success**，记下 deploy id；失败则看日志，先不要重推——先定位。
- 本地工作目录不是 git remote 推送口径时，用 GitHub git database API（create blobs → tree → commit → PATCH ref，`force: false`）；推送前再次 GET 远程 HEAD 校验。

## 部署后验证（逐项打勾，全部通过才算完成）

```bash
BASE=https://link-collection-b7w.pages.dev
curl -s -o /dev/null -w "home: %{http_code}\n" $BASE/                       # 200
curl -s -H "x-api-key: $LC_API_KEY" $BASE/api/links | head -c 200          # 26 条
curl -s $BASE/api/links -o /dev/null -w "no-key: %{http_code}\n"           # 401
```

- 首页 200；`/api/links` 无 key 401、有 key 200 且 26 条，标签计数 中出 26 / 中文对白 3 / 素人 7。
- 取一条有封面的链接的签名 `cover` URL：**不带** `x-api-key` 直接访问返回 200；去掉 `?exp=&sig=` 后访问返回 401。
- 中文随机 10 次：`GET /api/random?chinese=1`，10 次全部 200，0 假 404。
- `/api/export`：`version: 1`、`total: 26`。
- `/api/orphans`：记录 orphanCount（已知遗留孤儿 `covers/1796211463428-7ks7s5.jpg` 1 个，67,191 字节——见下；数字变了先停下核对，不要直接删）。

## 回滚

### 代码回滚（首选）

部署本身不碰 D1/R2 数据，回滚代码只需把 `main` 指回上一个已知良好的 commit：

1. 在 GitHub 上确认上一个良好 commit SHA（部署历史里找，或 `git log`）。
2. 用同一 git database API 流程建一个新 commit（内容 = 旧版文件树，parent = 当前 HEAD），或直接在 Dashboard 上对旧部署点 **Rollback** / 重新部署该部署。
3. **不要 force push、不改写历史**——回滚也是一个正常的新提交/新部署。
4. 回滚后重跑上面的“部署后验证”全套。

### 数据回滚（仅当生产数据被破坏时）

- **只用事前备份恢复**：先用 `/api/export` 再导一份当前库（留作事故现场），再以 `mode: "replace", confirmed: true` 导入备份文件（导入前先 Dry Run 预览，核对 `wouldImport`）。
- **禁止事项**：永不删除 D1 数据库或 R2 桶；永不直接清空生产库；永不在生产上跑未经 Dry Run 的 replace；不要用 Space 旧备份覆盖（coverFetchUrl 是旧站相对路径，封面带不过来）。
- replace 导入的 `atomic` 字段含义：仅当主写单批完成时为 true；多批导入中途失败时，已提交的批次**不会**回滚——按返回的 `completedBatches` / `imported` 核对，再用备份重导恢复。

### 回滚后仍有问题

- 先停下，把部署日志与验证结果原文保留，不要连续重推。
- 若怀疑是某一批引入的问题，按 `docs/optimization-report.md` 的批次表逐批对照改动文件定位。

## 已知遗留（部署时不要“顺手”修）

- 线上孤儿封面 `covers/1796211463428-7ks7s5.jpg`（67,191 字节，Batch 2 合成测试遗留，确实无人引用）：**不要在部署时删除**，删除需人工单独决策；仓库里没有删除接口是有意的。
- `check-links.js` 仍是串行探测：不要在部署里顺带重构它，记为后续项。
- `wrangler.toml` 的 `database_id` 与生产 D1 一一对应；本地开发用 `--local`，不要把本地 id 写进生产配置。
