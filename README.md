# Readwise Reader → Gety 连接器

将 [Readwise Reader](https://readwise.io/read)
书库中的文章、PDF、EPUB、推文、视频、邮件、RSS 条目及高亮/笔记索引为 Gety
可搜索文档。

## 核心特性

- **完整书库同步**：Reader
  文档一页一文档；标题、正文、作者、标签、阅读进度与元数据均可检索。
- **高亮与笔记独立索引**：每条高亮、笔记生成独立文档，通过 `parent_id`
  挂在所属文档下；划线带上原文标题与作者 byline，`metadata.parent_title` /
  `parent_author` 支持按来源书籍或文章检索。
- **正文提取增强**：`html_content` 转为 Markdown；Ghostreader
  摘要与个人笔记置顶；图片保留为 Markdown（丢弃 1×1
  追踪像素）；YouTube/播客字幕在 30 秒窗口内合并为连贯文本。
- **增量同步**：每 5 分钟轮询一次；基于 `updated_after`（回退 5
  分钟重叠）只拉取变更；周期对账清理已移除文档，并带大批量删除保护与 `reindex`
  手动刷新（`all` / 文档 ID / `read.readwise.io` 链接 / `reconcile-force`）。
- **可选经典书摘**：可开启 `include_v2_book_highlights` 通过 Readwise v2 API
  纳入 Kindle、Apple Books 与纸质书导入的高亮（默认关闭）。
- **限流与离线容错**：请求间隔 3.2 秒（Reader 限流 20 请求/分钟）；尊重
  `Retry-After`；断网/休眠唤醒瞬态离线自动跳过，不产生失败记录。

## 快速安装

要求 **Gety 0.8.0** 或更高版本。

### 推荐：通过 Gety 界面安装

在 Gety 客户端添加远程 GitHub 连接器，粘贴仓库地址：

```text
https://github.com/buildaworld/gety-readwise-connector
```

按表单填写：

- **访问令牌（Access Token）**：在 <https://readwise.io/access_token> 获取你的
  Readwise Access Token；
- 按需调整
  `include_highlights`、`fetch_full_content`、`max_content_kb`、`include_feed`、`include_v2_book_highlights`
  等开关（默认已适合多数用户）。

保存后连接器会自动启动首轮全量同步。Reader 限制每分钟 20
次请求，大书库首次同步受该限流影响；之后增量同步很快。

### 命令行安装

安装时用 `--secret` 交互读取 Token，不会写入命令历史：

```bash
gety connector install --github https://github.com/buildaworld/gety-readwise-connector \
  --secret token \
  --yes
```

非交互环境可改用 `--secret-file token=/path/to/readwise-token.txt`；也可追加
`--set 'include_feed=true'` 等配置项，或者安装后在 Gety 的连接器设置界面填 Token
与调整开关。

## 权限与隐私

连接器声明最小沙盒网络权限：

```json
{
	"permissions": {
		"net": ["readwise.io"]
	}
}
```

- 仅访问 Readwise API（`https://readwise.io/api/v3` 与可选的
  `/api/v2`）；不读取本地文件、不执行外部命令、不上传书库内容到第三方服务。
- Access Token 由 Gety 本地保存，仅随请求发送给 `readwise.io`。
- 文档中的 `read.readwise.io`
  链接仅作为元数据保存，点击时由浏览器打开，连接器本身不会预取这些页面。

## 配置项

| 字段                         | 默认值  | 说明                                                                                                                                          |
| ---------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`                      | —       | 必填；Readwise Access Token                                                                                                                   |
| `include_highlights`         | `true`  | 将每条高亮/笔记索引为子文档                                                                                                                   |
| `fetch_full_content`         | `true`  | 抓取 `html_content` 并转为 Markdown；关闭后仅索引标题、作者、摘要与笔记                                                                       |
| `max_content_kb`             | `512`   | 单篇正文上限（KiB，32–8192）；超出部分截断并标注                                                                                              |
| `include_feed`               | `false` | 是否包含仍留在 RSS 收件箱的未读条目                                                                                                           |
| `include_v2_book_highlights` | `false` | 通过经典 v2 API 纳入书籍高亮（默认关闭）                                                                                                      |
| `reconcile_deletes`          | `true`  | 定期全量对账并删除 Reader 已移除的文档                                                                                                        |
| `reconcile_interval_polls`   | `288`   | 每 N 次轮询执行一次删除对账（5 分钟一轮约每天一次）                                                                                           |
| `reindex`                    | 空      | 一次性刷新：`all` 重建全部；填文档 ID（可粘贴 `read.readwise.io/read/<id>` 链接）只刷新指定文档；`reconcile-force` 强制执行被安全阀拦下的删除 |

修改影响文档集合或正文构建方式的配置（如
`include_highlights`、`include_feed`、`fetch_full_content`）会触发重新同步；仅改
Token 不会重索引。

## 文档与元数据

- 文档类型：`readwise_reader:document`、`readwise_reader:highlight`、`readwise_reader:note`、`readwise_reader:book_highlight`。
- `metadata.url` 固定为 `https://read.readwise.io/read/<id>`；高亮/笔记通过
  `parent_id` 挂在父文档下。
- 常用可检索字段：`parent_title`、`category`、`location`、`author`、`site_name`、`tags`、`note`、`read_status`（`unread`
  / `reading` / `read`）、`reading_time`。
- 正文头部会优先展示 AI
  摘要与个人笔记，随后接完整正文；高亮文档附带作者与来源标题，便于 RAG
  引用溯源。
- 子文档始终在父文档之后写出，且更新只发 `upsert`，避免 Gety
  递归删除导致笔记丢失。

## 限流与同步策略

- 默认每 5 分钟同步一次；增量接口单次通常只需 1 个请求。
- 请求按 3.2 秒间隔节流（20 请求/分钟），30 秒超时；对 429（支持秒数或 HTTP-Date
  的 `Retry-After`）、5xx 与断连自动退避重试。
- 完全断网或休眠唤醒瞬间无网络时跳过本轮，保留上次状态，等待下一轮自动恢复。
- 删除对账若发现索引文档突然减少超过一半，会先保护性跳过并退避；连续三次相同结果才放行，或可用
  `reindex=reconcile-force` 强制执行。
- 分页达到安全上限时会保存续传游标，下一轮从断点继续，不会静默提交截断结果。

## 已知边界

- Reader
  不提供删除事件流，删除只会在下一次全量对账时发现；一次对账要遍历整个书库并受限流影响。
- Gety 文档预览不抓取远程文件正文，点击结果由浏览器打开 Reader 页面。
- 仅图片、无文字的高亮没有可索引正文，只保留标题占位。
- 增量同步只处理 Reader 报告发生更新的文档；若提取逻辑升级，需要提升
  `EXTRACT_VERSION` 或通过 `reindex=all` 重建一次。

## 本地开发与测试

```bash
deno task check   # 类型检查
deno task test    # 单元测试
deno task build   # 构建 dist/main.js（含 sourcemap）
```

本地联调可复制 `.env.example` 为 `.env` 并填入 Token 后运行
`deno task runner -- --polls 1`；`.env`、本地运行快照与测试缓存均已忽略，不会提交。

## License

[MIT](LICENSE) © buildaworld
