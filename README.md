# 链接收藏 — Cloudflare 独立版

与 Space 版「链接收藏」功能一致的独立网页版：只存链接和自己的标签，不下载、不托管、不转存视频；封面是唯一存的图片，缩小后存进自己的 R2。

## 能不能直接帮你部署到你的 Cloudflare 账号？

**不能。** 我没有你的 Cloudflare 账号登录权限，也没有办法替你登录 Cloudflare 控制台、创建 D1 / R2、或设置密钥。把账号密码发给我也不行——按规则我不能替你登录，也不会收你的密码。

所以交付方式是：**完整项目文件 + 面向 Windows 的部署步骤**（见 DEPLOY.md），你按步骤在自己的电脑上跑，每一步等你确认再继续。部署本身是免费额度内可完成的（见下）。

## 技术方案

| 层 | 服务 | 说明 |
|---|---|---|
| 前端 | Cloudflare Pages（纯静态） | `public/`，原生 JS，无构建步骤，无 npm 依赖 |
| 后端 | Pages Functions | `functions/api/`，每个文件一个接口 |
| 数据库 | D1（SQLite） | 绑定 `DB`，表见 `schema.sql` |
| 封面 | R2 | 绑定 `COVERS`，只存封面原图/浏览器缩好的图 |
| 密钥 | Pages secret `API_KEY` | 存在 Cloudflare 环境变量，**不写进代码** |

## 目录结构

```
link-collection-cloudflare/
├── wrangler.toml            # Pages 项目 link-collection，D1 + R2 绑定
├── schema.sql               # D1 建表（links / tags / link_tags）
├── README.md                # 本文件
├── DEPLOY.md                # Windows 部署步骤（编号，按顺序做）
├── SELFTEST.md              # 部署后自测清单
├── .gitignore
├── data/
│   └── sample-backup-note.md  # 说明：26 条现有数据不在仓库里，怎么导入
├── scripts/
│   └── import-backup.mjs    # 命令行导入 Space 导出 JSON
├── public/
│   ├── index.html           # 单页应用骨架
│   ├── styles.css           # 深棕/暖灰底，柔和暖色强调
│   └── app.js               # 全部前端逻辑
└── functions/api/
    ├── _middleware.js       # 所有 /api/* 要求 x-api-key == env.API_KEY
    ├── _lib.js              # 公网 URL 校验、og 解析、FxTwitter、R2、D1 助手
    ├── links.js             # GET 列表（搜索/标签/中文/收藏/稍后看/未看/评分/排序），POST 新建
    ├── links/[id].js        # GET 单条+相关，PATCH 修改，DELETE 删除
    ├── tags.js              # GET 带条数，POST 新建
    ├── tags/[id].js         # PATCH 改名，DELETE 删除
    ├── random.js            # GET 随机一条（可限定当前标签/中文）
    ├── fetch-metadata.js    # POST 抓 og 标题/封面（X 走 FxTwitter）
    ├── upload-cover.js      # POST 浏览器缩好的封面 dataUrl → R2
    ├── covers/[key].js      # GET 从 R2 读封面
    ├── check-links.js       # POST 手动失效检测（HEAD→GET），不删除
    ├── backfill-covers.js   # POST 给无封面条目补抓封面
    ├── export.js            # GET 导出 Space 格式备份（?covers=1 打包封面）
    └── import.js            # POST 导入 Space 格式备份（merge / replace）
```

## 功能（与 Space 版一致）

- 首页：手机 2 列、电脑 5 列大封面网格；顶部搜索 + 横向标签胶囊多选筛选；「中文」胶囊排第一（匹配标签「中文对白」或标题含 中文/国语/国产）
- 添加：粘贴后自动抓封面和标题，保存前必须先选标签；抓不到可手动填标题、粘贴图片地址或上传封面（浏览器端缩到最长边 640px、JPEG 0.82 后再上传）
- 标签页：新建、重命名、删除、显示条数；点标签筛首页
- 详情页：大封面、可改标题、增删标签、备注、1–5 星评分（点同一颗星清除）、来源链接、「打开原站」（新标签页打开**并**标已看）、同标签相关条目
- 收藏页：收藏 / 稍后看切换，同首页网格；卡片左上角星标、右下角稍后看按钮、左下角「已看」标记
- 排序：最近添加 / 评分最高 / 随机，默认最近添加；评分筛选、「未看过」筛选；「随机一条」限定当前标签/中文
- 失效检测：设置里手动触发，被反爬挡住的标「未知」，不自动删除
- 导入导出：设置里导出 JSON（可选封面一起打包为 base64），导入前选合并或覆盖，重复链接跳过；接受 Space 版导出格式
- 快速隐藏：右上角一点切到普通时钟备忘页，有恢复按钮
- 不做 PIN，不模糊封面

## 抓取规则

- 普通链接：读 `og:title` / `og:image`，过滤头像和站点通用图（含 `profile_images`、`avatar`、`/logo`、`favicon`、`default`、`banner` 等的图不用）
- x.com / twitter.com 的 `/status/` 链接：先走 `api.fxtwitter.com`，失败换 `api.vxtwitter.com`，取推文自带图或视频 `thumbnail_url` 作封面、推文正文作标题；再失败回落通用抓取；再失败提示手动填
- 只允许 http/https 公网地址；每次重定向后都重新校验目标地址，禁止内网和私有地址（10/8、172.16/12、192.168/16、169.254/16、100.64/10、127/8、::1、fe80::/10、fc00::/7 等）；超时 10 秒；HTML 上限 2 MB；封面只接受 `image/*` 且 ≤ 5 MB
- **不在服务端缩图**：Workers 免费版每次调用 CPU 时间只有约 10 ms，服务端缩图会超时。封面两种来源都不在服务端缩图：① 服务端抓到的 og 图直接存原图进 R2；② 用户上传的图在浏览器里用 canvas 缩好再上传

## 访问保护

- 所有 `/api/*` 要求请求头 `x-api-key` 等于环境变量 `API_KEY`，不对返回 401 JSON；密钥绝不写进前端代码、不记日志。唯一例外：`GET /api/covers/<key>` 不要求请求头，改为 12 小时 HMAC 签名 URL（`?exp=&sig=`，密钥为 Pages secret `COVER_SIGN_SECRET`，与 `API_KEY` 分离）；无签名/错签/过期一律 401，`x-api-key` 请求头不能代替签名
- 封面响应头：`cache-control: private, max-age=43200`（与签名有效期对齐，不设 `immutable`）；签名过期后，已缓存在浏览器里的图片在 `max-age` 到达前仍可能显示——过期只保证新的未授权请求拿不到图
- 前端首次打开弹出密钥输入框，保存在本机 `localStorage`（键名 `lc_api_key`），之后自动带上；401 时重新弹出
- 改用 Cloudflare Access 保护整个站点的方法（见 DEPLOY.md 第 6 节）：在 Cloudflare 控制台 Zero Trust → Access → Applications 里给 `link-collection.pages.dev`（或你的自定义域名）加一条应用，只允许你的邮箱登录；这样整站（包括静态页面）都要先过 Cloudflare 登录，`API_KEY` 仍可保留作为第二层。注意：Access 是整站登录，和“本机 localStorage 存密钥”是两种保护，可以只用其中一种，也可以都用

## 费用（Cloudflare 免费额度内）

- Pages：免费，500 次构建/月
- Pages Functions（Workers）：免费版每天 10 万次请求，CPU 约 10 ms/次——本项目每次请求只做少量 D1 + 最多一次外部抓取，符合
- D1：免费版每天 10 万次读、5 万次写，数据库 5 GB
- R2：免费版每月 10 GB 存储、100 万次 A 类操作；封面是缩小的 JPG，26 条约几 MB
- 超出免费额度才会收费；个人收藏量级基本不会超

## 不确定 / 无法验证的事

见 SELFTEST.md 末尾的「不确定清单」，以及 DEPLOY.md 第 7 节。最主要的三点：

1. **没有真实 Cloudflare 账号验证过部署**：`wrangler.toml`、`schema.sql`、Functions 路由都按官方文档写法写成，本地只做了 `node --check` 语法检查，没有跑过 `wrangler pages dev` / 真实部署，首次部署时按 DEPLOY.md 的报错逐条处理
2. **FxTwitter / VxTwitter 是第三方免费接口**：可能随时限流、改格式或下线；代码里已做 Fx→Vx→通用抓取→手动填的四级回落，推文封面抓不到时不会阻塞保存
3. **公网 URL 校验对域名无法做 DNS 解析**：Workers 里没有 DNS API，域名形式的内网地址（如指向 192.168.x.x 的域名）无法在校验阶段发现；依赖每次重定向后重新校验 + 超时 + 大小上限。不要把这个站点的抓取接口暴露给不可信的人。Batch 1 已把该风险记为残余风险（见 `docs/security-audit.md` SEC-04），不声称已解决

## Batch 1（2026-12-02）新增说明

- **封面签名密钥 `COVER_SIGN_SECRET`**：32 字节随机值（base64url），设为 Pages secret（生产 + 预览）：`npx wrangler pages secret put COVER_SIGN_SECRET --project-name link-collection`。轮换后旧签名在 ≤12h 内失效；未配置时签发接口 500、封面读取 401。
- **导入流程**：先 Dry Run 预览（`dryRun: true`），再正式导入；`replace` 模式必须带 `confirmed: true`（只是防手滑，不是安全认证；安全仍靠 `x-api-key`）。正式 replace 前，前端会先下载一份当前库的导出备份到本机——若 replace 后数据不对，用该备份以 replace 模式重导即可恢复。`scripts/import-backup.mjs` 的 `--mode replace` 也需在请求体里补 `confirmed: true`，否则返回 400（脚本本身未改，需手动确认后调用）。replace 后 id 从 1 重编号，旧 id 不保留（id 无业务含义）。
- **导入上限**：单次最多 500 条；请求体 10 MB；`atomic: true` 仅表示全部 D1 写操作在同一次 `batch()` 内完成，不覆盖 R2 上传与标签预处理；多批导入（`atomic: false`）中途失败会留下部分数据，响应如实报告 `batches` / `completedBatches`。

## Batch 2–5（2026-12-03）与当前部署状态

- **已上线**：https://link-collection-b7w.pages.dev/（GitHub 仓库 2186748980/cf，推 `main` 即自动部署）。库 26 条，标签 中出 26 / 中文对白 3 / 素人 7。上面「不确定」一节第 1 条（“没有真实 Cloudflare 账号验证过部署”）已过时：已在真实账号部署并逐项验证通过，见 `docs/deployment-guide.md` 的部署后验证清单。
- **测试**（零新依赖，全用 Node 自带 runner，合成数据，永不连生产）：
  - `npm test` —— 离线套件 151 个（API / 安全 / 数据一致性 / Batch 1–3 单元 / 故障注入 / 前端）
  - `npm run test:integration` —— 本地 `wrangler pages dev --local` live 套件 291 个检查（需先建本地表，见 `tests/integration/README.md`）
  - 完整结果见 `docs/test-report.md`
- **部署前检查**：`npm run predeploy`（语法 + 全量测试 + 配置/schema 校验 + 敏感信息扫描，任一失败即退出 1）。每次推送前先备份生产库，流程与回滚见 `docs/deployment-guide.md`；五批改动总览见 `docs/optimization-report.md`。
- **已知遗留**：线上孤儿封面 `covers/1796211463428-7ks7s5.jpg`（67,191 字节，确实无人引用，**未删除**，需人工决策）；`check-links.js` 仍是串行探测，记为后续项。
