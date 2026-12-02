# 部署步骤（Windows，按顺序做，每一步等你确认再继续）

> 目标：把 `link-collection-cloudflare/` 部署成 `https://link-collection.pages.dev`（名字可改），数据进 D1，封面进 R2。
> 全程不把密钥写进任何文件。遇到报错先停下，把报错原文发给我再继续。

## 准备：需要安装的东西

### 步骤 0 — 安装 Node.js（只需要做一次）
1. 打开 https://nodejs.org ，下载 LTS 版（文件名类似 `node-v22.x.x-x64.msi`），双击安装，一路下一步。
2. 装完打开 PowerShell（按 `Win + X` → Windows PowerShell），输入：
   ```powershell
   node -v
   npm -v
   ```
   两个都显示版本号就是装好了（node 建议 18 以上，22 更好）。
3. 安装 Wrangler（Cloudflare 的命令行工具，只装一次）：
   ```powershell
   npm install -g wrangler
   wrangler --version
   ```
   显示版本号即可。

## 步骤 1 — 注册 / 登录 Cloudflare

1. 打开 https://dash.cloudflare.com ，用邮箱注册一个账号（已有账号直接登录）。
2. 不需要买域名、不需要把域名转进来，Pages 自带的 `*.pages.dev` 域名就够用。
3. 回到 PowerShell，登录 Wrangler：
   ```powershell
   wrangler login
   ```
   会自动打开浏览器让你点“允许”（Allow），授权给 Wrangler。看到 `Successfully logged in` 即可。

## 步骤 2 — 创建 D1 数据库

1. 在 PowerShell 里，进入项目目录（把路径换成你自己的实际路径，例如 `D:\link-collection-cloudflare`）：
   ```powershell
   cd D:\link-collection-cloudflare
   ```
2. 创建数据库：
   ```powershell
   npx wrangler d1 create link-collection-db
   ```
3. 命令会输出一段 `[[d1_databases]]` 配置，里面有一个 `database_id`（一串 UUID）。**把这个 id 复制下来**，打开 `wrangler.toml`，把 `REPLACE_WITH_YOUR_D1_DATABASE_ID` 替换成它，保存。
4. 建表：
   ```powershell
   npx wrangler d1 execute link-collection-db --file=./schema.sql
   ```
   看到 `Executed ... commands` / 没有报错就是成功。
   （如果提示找不到数据库，检查第 3 步的 id 是否贴对。）

## 步骤 3 — 创建 R2 存储桶

1. 在 PowerShell 里：
   ```powershell
   npx wrangler r2 bucket create link-collection-covers
   ```
   看到 `Created bucket link-collection-covers` 即可。
2. 不需要改任何设置，桶名要和 `wrangler.toml` 里的 `bucket_name = "link-collection-covers"` 一致。

## 步骤 4 — 部署到 Pages

1. 在项目目录里执行：
   ```powershell
   npx wrangler pages deploy public --project-name link-collection
   ```
   第一次会问是否创建项目，选 Yes。等它上传完，会给一个地址，类似：
   ```
   https://link-collection.pages.dev
   ```
   先别急着打开，密钥还没设，打开会看到 401 或密钥输入框——这是正常的。

## 步骤 5 — 设置 API 密钥（API_KEY）

1. 先自己想一个密钥：建议 32 位以上随机字符，例如在 PowerShell 里生成一个：
   ```powershell
   -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
   ```
   把生成的字符串复制保存好（记事本即可，不要发给别人）。
2. 设置成 Pages secret：
   ```powershell
   npx wrangler pages secret put API_KEY --project-name link-collection
   ```
   它会提示输入，把密钥粘贴进去回车。**不要**把密钥写进 `wrangler.toml` 或任何代码文件。
3. 重新部署一次让 secret 生效：
   ```powershell
   npx wrangler pages deploy public --project-name link-collection
   ```
4. 打开 `https://link-collection.pages.dev`，第一次会弹出密钥输入框，输入刚才的密钥，点“保存并进入”。之后这台手机会自动记住（存在浏览器 localStorage 里）。

## 步骤 6 —（可选）改用 Cloudflare Access 保护整个站点

如果你不想每次靠密钥，也可以（或同时）用 Cloudflare Access 把整站锁起来，只允许你的邮箱登录：

1. 打开 Cloudflare 控制台 → 左侧 Zero Trust → Access → Applications → Add an application → Self-hosted。
2. Application name 随便填（如 `link-collection`），Session Duration 按默认。
3. Application domain 里填你的 Pages 域名，例如 `link-collection.pages.dev`（或你绑的自定义域名）。
4. Policy：点 Add a policy，Policy name 如 `only-me`，Action 选 Allow，Include 选 Emails，填你自己的邮箱，保存。
5. 保存应用。之后打开站点会先跳到 Cloudflare 登录页，用该邮箱收验证码登录，通过后才能看到页面。
6. 注意：开了 Access 后，`API_KEY` 仍然有效（双保险）；如果你只想用 Access、不用密钥，可以保留密钥逻辑不动，不影响使用。手机浏览器第一次登录 Access 后一般会记住一段时间。

## 步骤 7 — 把旧数据导入新库

两种方法，选一种即可：

### 方法 A：在新站设置页导入（推荐，不用命令行）
1. 打开 Space 版「链接收藏」→ 设置 → 导出备份，下载 JSON 文件。
2. 打开新站 → 设置 → 导入备份 → 选择刚才的 JSON → 选“合并”（第一次导入选合并即可）。
3. 导入完成后在设置里点「补抓封面」：Space 版的封面是旧站相对路径（`./blobs/...`），新站拿不到，导入时封面会留空，补抓会重新抓取并存进 R2。
4. 如果导出时勾了“封面一起打包”，封面会随 JSON 以 base64 形式带过来，导入时直接存进 R2，不用补抓。

### 方法 B：命令行导入
1. 在 PowerShell 里设置环境变量（每次新开窗口都要重新设置，**不要**写进文件）：
   ```powershell
   $env:LC_BASE_URL = "https://link-collection.pages.dev"
   $env:LC_API_KEY = "你第 5 步设置的密钥"
   ```
2. 执行：
   ```powershell
   node scripts/import-backup.mjs .\backup.json --mode merge
   ```
   看到 `完成：导入 X 条，跳过 Y 条` 就是成功。`--mode replace` 会先清空新库，第一次用不到就别用。
3. 同样，导入后去新站设置里点「补抓封面」。

## 步骤 8 — 部署后自测

按 SELFTEST.md 的清单逐项过一遍（打开首页、加一条链接、打分、收藏、导出再导入、检查失效链接等），有一项不通过就停下，把现象发给我。

## Batch 1（2026-12-02）补充

- 新增 Pages secret `COVER_SIGN_SECRET`：32 字节随机值（base64url），生产 + 预览各设一次：`npx wrangler pages secret put COVER_SIGN_SECRET --project-name link-collection`。值永不写进代码、仓库或聊天。轮换后旧签名在 ≤12h 内失效。
- 导入改为 Dry Run 预览 → 确认 → 正式导入；`replace` 必须带 `confirmed: true`。正式 replace 前，前端会先下载一份当前库备份到本机；若 replace 后数据不对，用该备份以 replace 模式重导恢复。replace 后 id 从 1 重编号。
- 封面改为 12 小时签名 URL；无签名访问封面返回 401；`POST /api/covers/sign`（批量补签，上限 50 个）仍要求 `x-api-key`。

## 常见报错

| 现象 | 原因 / 做法 |
|---|---|
| `wrangler d1 create` 报错找不到账号 | 重新跑 `wrangler login`，确认浏览器里登录的是同一个 Cloudflare 账号 |
| `database_id` 贴错 / 找不到数据库 | 打开 `wrangler.toml` 核对 id 是否和第 2 步输出的一致，注意不要多空格 |
| 打开站点一直弹密钥输入框 | 密钥输错了，或第 5 步的 secret 没设到同一个项目（检查 `--project-name link-collection`） |
| 抓封面失败，提示手动填 | 对方站有年龄验证 / 反爬 / 需要登录，这是正常的，按提示手动填标题和封面 |
| 推文封面抓不到 | FxTwitter / VxTwitter 第三方接口限流或下线，等一会儿重试，或手动传封面 |
| `wrangler pages deploy` 提示没有 `public` 目录 | 确认 PowerShell 当前目录是项目根目录（`cd` 到 `link-collection-cloudflare` 再执行） |
