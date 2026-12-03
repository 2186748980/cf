# 优化实施最终报告（Batch 0–5）

- 项目：链接收藏（Cloudflare Pages + D1 `link-collection-db` + R2 `link-collection-covers`）
- 线上：https://link-collection-b7w.pages.dev/ ，库 26 条，标签 中出 26 / 中文对白 3 / 素人 7
- 完成日期：2026-12-03
- 原则（全程遵守）：功能不退化、每批独立提交、不经确认不碰生产数据；测试只用合成数据（example.com），永不连生产 D1/R2

## Batch 1 — 安全修复（P0/P1 + 全部 P2 安全项）

Batch 1 的代码随仓库初始导入一起落地（根提交 `bc96851`），测试套件在 Batch 5 才并入仓库（见 `docs/test-report.md`）。

| 改动 | 之前 | 之后 |
|---|---|---|
| 封面鉴权 P1-01 | `/api/covers/:key` 凭 `x-api-key` 直访，`<img>` 无法带 header，封面 401 | 12 h HMAC-SHA256 短期签名 URL（`signCoverUrl` / `verifyCoverSignature`）；无签名 401，有签名 200；密钥轮换即失效；未配 `COVER_SIGN_SECRET` 时一律 401，永不放行 |
| SSRF 加强 P1-02 | `fetch` 跟随重定向、URL 只做常规校验 | `_url.js`：手动重定向循环（≤5 跳、逐跳重验）、严格十进制 IPv4、IPv6 展开（含 `::ffff:` 映射与 NAT64）、只放 80/443 端口、拒带用户名密码、原始 host 在 `new URL()` 归一化之前先验；DNS Rebinding 记为残留风险（Workers 无 DNS API，见安全审计 SEC-04） |
| 导入安全 P1-03 | replace 直接删库再导，坏条目可导一半 | 流式 10 MB 体上限 → 全量预校验（零写）→ Dry Run 只算不写 → replace 需 `confirmed: true` → 同请求内重新核对后 `batch()` 分批写；`atomic` 仅当主写单批完成时为 true |
| XSS SEC-06 | `coverUrl` 可存任意远程地址 | 只接受校验过的站内 `/api/covers/` 路径或已上传的 `coverKey`；含 `onerror` 的 coverUrl 无法入库；API 统一返回 `application/json; nosniff` |
| 请求体上限 SEC-07 | 先读全再判大小 | 流式读 + 字节计数，超限立即取消读取：import 10 MB、upload-cover 7 MB、links/tags 256 KB |
| 校验 / 安全头 | 评分 NaN、超长标题可入库 | 统一长度/范围/类型校验（标题 ≤200、备注 ≤2000、标签名 ≤30、一次 ≤20 标签、评分 1–5 整数）；响应带 CSP 与 `X-Content-Type-Options: nosniff` |
| 中间件 T02 | 封面路由豁免不精确 | 豁免仅当 GET + 单段 + `covers%2F<时间戳>-<随机>.<ext>` 全满足；`/api/covers/sign` 等一律要 key；handler 内二次验签，中间件失误也打不开未签名封面 |

## Batch 2 — 数据库优化（`af58adc`）

| 改动 | 之前 | 之后 |
|---|---|---|
| N+1（DB-01） | 列表每条链接单独查一次标签（26 条 = 26+ 次 D1 读） | `getTagsForLinks`：一次批量取标签（100 id 一组）；26 条列表恰好 2 次 prepare（主查询 + 标签） |
| 随机（PERF-02） | `ORDER BY RANDOM()` 全表扫描；先抽样后筛选，中文随机约 21% 假 404 | COUNT + 随机偏移取 1 条（`/api/random`）；`sort=random` 取 id 后内存洗牌；筛选全进 SQL WHERE；中文随机 50 次抽查 0 假 404 |
| 事务化（DB-02） | PATCH 边校验边写，坏字段可留一半 | PATCH 先全量校验、再单次 `batch()` 写 UPDATE + 标签替换；POST 链接行 + 标签行同批写 |
| 重复竞态（DB-04） | 并发重复创建报 500 | 预分配 id + UNIQUE 冲突识别：URL 冲突 → 409；id 冲突 → 重试一次；标签同名并发创建 → 返回已有标签 |
| 外键复核（RV-01） | 未验证 D1 是否强制外键 | 实测 + 文档确认 D1 强制外键（含 ON DELETE CASCADE）；删除接口仍在同批里显式清 `link_tags`（双保险，plain SQLite 下也正确） |
| 索引 | 未验证 | 600 行本地 EXPLAIN：全部查询路径命中已有索引；结论是不加新索引（唯一全扫描是 `cover_key IS NULL`，属 Batch 3 范围） |

## Batch 3 — R2 与备份优化（`0c481f1`）

| 改动 | 之前 | 之后 |
|---|---|---|
| 孤儿巡检（P2-05） | 无从知道 R2 里哪些封面无人引用 | 新增只读 `GET /api/orphans`：D1 `cover_key` 集 vs R2 全量 listing 对比，报 orphans（含大小）与 missing；默认不删，清理需人工确认 |
| 备份与恢复（P2-06） | 导出无版本号、无上限 | 导出带 `format` / `version: 1` / `exportedAt` / `total`；导入拒收未来版本；导出按 100 行分页读；封面打包上限 200 条 |
| 批量任务分批（P2-03） | backfill 全量 `Promise.all`，易超时 | backfill 每批 ≤10 条、并发 ≤3–5、可断点续跑（`afterId` 游标 + `hasMore`）；单条失败隔离统计，不中断整批 |
| 换封面回收旧文件 | 换封面必留孤儿 | PATCH 换封面后，仅当旧 key 无任何链接引用时才删 R2 对象；共用图不误删；同 key 重设不删；删除链接仍保留封面 blob（防误删） |

## Batch 4 — 前端优化（`aa2f130`）

| 改动 | 之前 | 之后 |
|---|---|---|
| 搜索防抖 + 竞态（P2-04） | 每敲一字发一次请求；旧响应可覆盖新结果 | 防抖 200–300 ms + `AbortController` 取消旧请求；旧响应永不覆盖 |
| 错误处理 | 部分操作失败无提示、可能有未捕获 rejection | toggleField、标签、评分、详情 change 等补 try/catch + toast；失败可感知 |
| 重复请求 | 详情页操作后全量 `loadAll` | 局部更新为主，操作后请求数下降 |
| 加载态 | 列表加载时无提示 | 列表加载提示；无新增控制台错误 |
| UI | — | 风格不变 |

## Batch 5 — 自动化测试与部署优化（本批）

| 改动 | 之前 | 之后 |
|---|---|---|
| 测试体系（P2-08） | 套件散落在 `~/workspace/cf-batch2-work/`（仓库外），无统一入口；`tests/` 只有 Batch 4 前端测试 | `tests/` 统一收口：`npm test`（`node --test "tests/*.test.mjs"`）一键跑 151 个离线测试；`tests/integration/` 三套 live 测试（需本地 dev 服务器）；全部用 Node 自带 runner，零新依赖 |
| 部署检查（P2-09） | 无部署前检查，靠人工逐项核对 | 新增 `scripts/predeploy-check.mjs`（`npm run predeploy`）：语法检查 + 全量测试 + wrangler.toml/ schema 校验 + 敏感信息扫描，任一失败即 exit 1；并用 planted-secret 做过否定测试 |
| 文档 | README/DEPLOY/SELFTEST 为初版部署手册 | 新增 `docs/optimization-report.md`（本文件）、`docs/test-report.md`（全量测试结果）、`docs/deployment-guide.md`（安全部署 + 回滚）；README/DEPLOY 补测试与 predeploy 入口 |
| 顺带修复（测试发现的真实缺陷） | `ok()` 忽略第二个参数：`POST /api/links` 与 `POST /api/tags` 明明传了 201，实际返回 200；Batch 1/2 的旧测试把 200 当成正确值写死了 | `functions/api/_lib.js`：`ok(data, status = 200)` 现在真正按 status 返回；创建成功返回 201；六处旧测试断言同步修正为 201（Batch 1 live 4 处、Batch 2 live 2 处、Batch 2 单元 1 处） |
| 前端测试加固 | `frontend.test.mjs` 的 stale-search 用例卡在 500 ms 边界，并行跑时偶发失败 | 仅测试侧放宽等待时间（450/500/700 ms），不改业务代码；连续 3 次全过 |

## 已知遗留（未修，需人工决策 / 后续批次）

1. **线上孤儿封面** `covers/1796211463428-7ks7s5.jpg`（67,191 字节）：Batch 2 live 验证时导入又删除的合成测试链接的封面，删除链接时按当时策略保留了 blob；`GET /api/orphans` 确认其确实无人引用（referencedCount 26、r2Count 27、orphanCount 1、missingCount 0）。**未删除**——清理需人工确认，仓库里也没有删除接口（有意为之，防误删）。
2. **`check-links.js` 未分批**：仍是串行逐条探测（HEAD + GET fallback），Batch 3 只分批了 backfill-covers。26 条规模无影响；库变大后如需批量死链检查，应按 backfill 的模式（分批 + 有限并发 + 断点续跑）改造，记为后续项。
3. **残留风险 DNS Rebinding**：见 Batch 1 一节，Workers 无 DNS API，无法根治；缓解措施是逐跳重验 + 超时 + 体上限 + 全部抓取接口需 `x-api-key`。
4. **导出分页的 OFFSET 漂移**：导出中途并发写入可使 OFFSET 窗口错位一行（备份场景可接受，见 `export.js` 注释）。
