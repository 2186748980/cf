# 关于现有 26 条数据

本仓库**不包含**用户现有的 26 条收藏数据。

原因：那 26 条是用户私人的成人内容链接（17 条来自 Pornhub「内射」播放列表，9 条来自 XVideos 的已赞好 / 播放列表），只存链接和标签、不公开。把它们写进代码仓库会随仓库泄露，违反本项目“只存链接、不公开、不分享”的原则。

导入方法（部署后）：

1. 打开现有的 Space 版「链接收藏」→ 设置 → 导出备份，下载 JSON 文件。
   导出格式为 `{ exportedAt, links: [{ url, title, tags: [名称], rating, note, favorite, watchLater, seen, seenAt, createdAt, coverBlobKey, coverUrl, coverFetchUrl }] }`。
2. 在新站的设置页用「导入备份」上传该 JSON，选“合并”或“覆盖”。
   - 导入时重复链接自动跳过。
   - Space 版的封面是 `./blobs/...` 相对路径，在新站上无法直接访问，所以导入时**不会**尝试下载它；封面字段留空，之后用设置里的「补抓封面」重新抓取。
   - 也可以用命令行：`node scripts/import-backup.mjs ./backup.json --mode merge`（见 DEPLOY.md 第 5 节）。
3. 导入后在设置里点「补抓封面」，把能抓到的封面重新存进 R2。

注意：不要把导出的 JSON 提交进 git，也不要把它发给任何人。
