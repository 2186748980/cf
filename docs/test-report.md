# 测试报告（Batch 1–5 全量）

- 日期：2026-12-03（Batch 5 收尾时重跑）
- 环境：Node v24.22.1；离线套件用 `node:sqlite` 假 D1（外键 ON，`batch()` 单事务）+ 内存模拟 R2 + stubbed fetch；live 套件用本地 `wrangler pages dev --local`（127.0.0.1:8789，全新本地 D1，先施加 `schema.sql`）
- 数据：全部合成（example.com），**从不使用真实 26 条链接、不连生产 D1/R2**

## 一、离线套件：`npm test`（`node --test "tests/*.test.mjs"`）

151 / 151 通过，0 失败。注意：`node --test tests/` 在此 Node 版本下会把目录当模块加载而报错，统一入口是带引号的 glob `tests/*.test.mjs`（`package.json` 的 `test` 脚本即如此写；Node 自己展开 glob，Windows 也可用）。

| 文件 | 数量 | 来源 | 覆盖内容 |
|---|---|---|---|
| `tests/api.test.mjs` | 20 | Batch 5 新增 | 创建/重复 409/修改/删除、标签 CRUD、搜索（LIKE 通配符转义）、筛选组合、排序、随机、导入 merge/replace/Dry Run、导出往返 |
| `tests/security.test.mjs` | 14 | Batch 5 新增 | 中间件 401、封面豁免精确形状、sign 端点 handler 内二次鉴权、签名封面 401/200 边界、SSRF 端到端拒绝、恶意重定向、超大/非图片封面、upload-cover 魔数不符/超限、XSS coverUrl 无法入库、超大体 413、密钥轮换失效 |
| `tests/data.test.mjs` | 14 | Batch 5 新增 | 标签关联一致性（FK 检查）、26 条批量导入、中途失败诚实报告与单批回滚、重复导入、replace 恢复、R2↔D1 一致性（orphans 报告）、删链接/删标签无孤儿行、换封面仅当无引用时回收 |
| `tests/batch1-unit.test.mjs` | 61 | Batch 1 套件并入 | SSRF 拒绝矩阵（T13，含 0x/0177/十进制/百分号编码/`::ffff:`/NAT64）、原始 host 提取（T27）、封面 key 路径校验（T28）、魔数（T16）、签名/篡改/过期/轮换（T03/T26）、恶意重定向与超大响应（T14/T15）、中间件豁免正则（T02） |
| `tests/batch2-unit.test.mjs` | 19 | Batch 2 套件并入 | N+1 消除（26 行恰好 2 次 prepare）、sort=random 无 `RANDOM()`、COUNT+OFFSET 随机、PATCH 全校验零写/单批写、POST 重复竞态 409 与 id 冲突重试、DELETE 无孤儿、外键级联、标签并发创建 |
| `tests/batch3-unit.test.mjs` | 13 | Batch 3 套件并入 | orphans 报告（共用 key、missing、空库）、导出版本字段与 250 行分页、导入版本门（缺省/1 通过、2 拒绝）、backfill 分批/游标/并发上限/失败隔离、换封面回收三态 |
| `tests/fault-injection.test.mjs` | 3 | Batch 1 套件并入 | 导入中途失败（T32）、id 冲突重试成功/重试耗尽（T34） |
| `tests/frontend.test.mjs` | 7 | Batch 4（已在仓库） | 初始化、添加、修改、搜索防抖、竞态取消、错误 toast、并发去重、加载态 |
| **合计** | **151** | | |

### 本批新增套件的关键断言（抽查）

- API：中文随机 20 次抽查 0 假 404；`search=%` / `search=_` 不匹配全库；标签 ALL 筛选 `tags=2,3` 恰好 3 条；`sort=rating` 严格降序。
- 安全：10 个私有/保留/非 HTTP 目标在 `fetch-metadata` 端到端被拒；302 到 169.254 的封面重定向被拒且 R2 零写入；`x-api-key` 单独不能打开封面（401）。
- 数据：450 条导入在第 2 个主 batch 失败时，报告 `completedBatches 1 / imported 400 / batches 2`，库内恰好 400 条，与报告一致；首批失败时 0 条入库；单条坏 URL 导致整单拒绝且库逐行一致。

### 合并时发现并修复的问题

1. **`ok()` 丢弃状态码（真实缺陷）**：`functions/api/_lib.js` 的 `ok()` 不接受 status 参数，`POST /api/links` 与 `POST /api/tags` 传了 201 却返回 200。已修复为 `ok(data, status = 200)`；6 处旧测试断言（Batch 1 live 4 处、Batch 2 live 2 处、Batch 2 单元 1 处）同步改为 201。原先写 200 的那处 Batch 1 live 注释（"create returns 200: the shared ok() helper has no status parameter"）已同步更新。
2. **前端 stale-search 用例时序过紧**：第二请求的 500 ms 延迟与断言等待恰好卡在同一毫秒，并行跑时偶发失败；仅测试侧放宽等待（450/500/700 ms），业务代码未动；改后连续 3 次全过。
3. **旧套件的路径是 CWD 相关的**：`readFileSync("./cf/schema.sql")` / `"./cf/.dev.vars"` 只在 `~/workspace/cf-batch2-work/` 下能跑；已改为 `import.meta.url` 相对路径，任意目录可跑。`node --test tests/` 不可用，统一入口改为 `node --test "tests/*.test.mjs"`。

## 二、Live 套件：`npm run test:integration`（本地 dev 服务器）

291 / 291 通过，0 失败。跑法：`wrangler pages dev --local --port 8789`（全新本地 D1，`wrangler d1 execute link-collection-db --local --file=./schema.sql` 先建表），再依次跑三个脚本。**绝不要把 BASE 改成生产地址**（硬编码 127.0.0.1:8789，套件会 seed 并清空本地库）。

| 文件 | 数量 | 覆盖内容 |
|---|---|---|
| `tests/integration/batch1-live.mjs` | 151 | P0 空库复位；签名封面 401/200、SSRF、导入 Dry Run/replace 门、体上限、中间件豁免、XSS、并发合并去重 |
| `tests/integration/batch2-live.mjs` | 74 | 列表查询数、sort=random、中文随机 50 次 0 假 404、10 并发 POST 同 URL 恰好 1×201 + 9×409、PATCH 原子性、DELETE 孤儿检查、10 并发建同名标签得单一 id |
| `tests/integration/batch3-live.mjs` | 66 | 孤儿报告、版本化导出、backfill 分批/游标续跑/失败隔离、limit 钳制 |
| **合计** | **291** | |

历史对照（各批报告当时记录）：Batch 1 live 151/151、Batch 2 live 74/74、Batch 3 live 66/66——本次重跑结果与之一致（除上述 201 修正外）。

## 三、部署前检查：`npm run predeploy`

`node scripts/predeploy-check.mjs`，2026-12-03 通过（9/9）：

| 检查 | 结果 |
|---|---|
| 语法检查（32 个文件：functions/public/scripts/tests） | PASS |
| 测试套件（`node --test "tests/*.test.mjs"`） | PASS（151/151） |
| wrangler.toml：D1 绑定 DB + database_id 为 UUID | PASS |
| wrangler.toml：R2 绑定 COVERS + 桶名 | PASS |
| wrangler.toml：pages_build_output_dir = public | PASS |
| wrangler.toml：无密钥值（仅名字） | PASS |
| .gitignore 覆盖 .dev.vars 与 .wrangler | PASS |
| schema.sql 干净建表（links/tags/link_tags + 种子标签） | PASS |
| 敏感信息扫描（21 个待部署文件 vs .dev.vars 真实值 + token 正则） | PASS |

否定测试（一次性验证，`/tmp` 副本，未入仓库）：往 `functions/api/tags.js` 植入一行 `API_KEY = "..."` 后重跑，扫描 FAIL、总 exit 1——检查不是摆设。

## 四、未覆盖 / 已知缺口

- **live 覆盖的是本地 miniflare，不是生产**：生产验证仍按 `docs/deployment-guide.md` 人工逐项核对（首页 200、26 条、签名封面、中文随机 10 次）。
- **DNS Rebinding**：无测试能覆盖（Workers 无 DNS API），记为残留风险，见 `docs/optimization-report.md`。
- **`check-links.js` 的串行探测**：无性能测试覆盖其超时行为；26 条规模无影响，改造时再补。
- **前端移动端 2 列布局**：计划要求但无自动化断言（需真机/浏览器视口），以人工 SELFTEST 核对为准。
