# gt_feedback/ai：QLAKE 工作台 AI 反馈与 MD 文档提交接口设计

## 1. 目标与范围

为 QLAKE 工作台提供一套可由 AI 助手直接调用的 md2web 写接口：

1. 提交读者反馈到 `html/md2web_feedback.html` 对应的反馈板；
2. 直接把 Markdown 文档提交到 `html/index_GT_知识库.html` 所属知识库的专有 AI 文档文件夹，并按提交年月自动归入 `YYYY-MM` 子文件夹（不存在时自动创建），使其进入站点导航和搜索索引；
3. AI 编写的文档自动写入提交当时的 IP 地址相关信息和 `Linux VER` / `Build By` 等构建作者信息；
4. QLAKE 工作台打开报告、日志、配置等弹出页面时，AI 助手始终保持在最上层且可交互，不被遮挡，也不被原生 modal 置为不可交互。

固定对外接口前缀：

```text
http://10.150.71.102:8882/gt_feedback/ai
```

推荐接口集合：

| 方法与路径 | 用途 | 所需令牌 scope |
| --- | --- | --- |
| `POST /gt_feedback/ai` | 提交反馈 | `feedback:write` |
| `POST /gt_feedback/ai/image` | 上传反馈图片（base64） | `feedback:write` |
| `POST /gt_feedback/ai/attachment` | 上传反馈附件（base64） | `feedback:write` |
| `POST /gt_feedback/ai/md` | 提交 Markdown 文档 | `md:write` |
| `GET /gt_feedback/ai` | 能力、目标和接口信息（需 Bearer 令牌） | 任意有效令牌 |

管理接口继续放在 md2web 既有内部管理命名空间，要求管理员登录与 CSRF：

```text
POST /__admin/feedback-tokens
GET  /__admin/feedback-tokens
POST /__admin/feedback-tokens/revoke
```

本方案只开放“创建反馈”和“AI 文档文件夹内新建/受控更新 MD”，不开放：

- 修改或删除已有反馈，不开放管理员状态更新；
- 任意路径写入、删除、移动、重命名文档；
- SVN 提交；
- 通过页面 Cookie 或 SVN 密码调用写接口。

---

## 2. 现状依据

### 2.1 现有反馈实现

- `server/app.py:1409-1553` 已提供 `/__feedback`、`/__feedback/image`、`/__feedback/attachment`、`/__feedback/delete`、`/__admin/feedback`。
- `web/md2web-feedback.js:725-757` 提交反馈时调用 `POST __feedback`，字段为 `title`、`body`、`page`、`images`、`attachments`。
- 写接口采用浏览器 Cookie 会话 `require_session()` 与 `X-CSRF-Token`。
- `server/database.py` 当前 `SCHEMA_VERSION = 14`；v8 创建 `feedback` 表，v9 增加 `images`、`attachments` JSON 字段。
- 反馈资产复用 `server/documents.py` 的 `save_feedback_image()`、`save_feedback_attachment()`，已经包含图片类型白名单、附件可脚本化后缀黑名单和安全路径校验。

### 2.2 现有知识库页面实现

- `setup_docsify.py:765-769` 的 `repo_page_name(repo_id)` 生成仓库入口页 `index_<仓库ID>.html`。仓库 ID 为 `GT_知识库` 时对应 `html/index_GT_知识库.html`。
- `setup_docsify.py:2417-2444` 为每个仓库生成入口页、专属侧栏 `_sidebar_<仓库ID>.md`、离线快照 `lib/offline-data_<仓库ID>.js`。
- `setup_docsify.py:2394-2412` 为子文件夹生成 `_sidebar_<仓库ID>_<文件夹>.md`、文件夹首页 `_home_*.md` 和文件夹入口页 `index_<仓库ID>_<文件夹>.html`。
- `setup_docsify.py:2466-2476` 生成全站搜索索引、导航映射和 `site-version.json`。
- 这些文件均由 `setup_docsify.py` 构建生成，不能手工维护；提交 MD 后必须触发既有重建流程。
- `server/app.py:2104-2133` 已有 `schedule_publish_rebuild()` 异步合并重建队列。
- `server/operations.py:274-303` 的 `local_publish_content()` 已实现本地仓库发布：写 SQLite `repository_documents`、物化 `docs/md`、记录 `local_history` 与 `operations`，并带 `baseHash` 乐观并发校验。
- `serve.py:39` 的只读预览模式通过写前缀拦截写接口；新增 `/gt_feedback/` 也应明确返回只读预览拒绝，而不是落入未知静态路径。

### 2.3 不直接复用现有接口的原因

- QLAKE 工作台运行在 OpenCode 服务侧或工作台后端，拿不到用户浏览器里的 `md2web_session` Cookie；
- 把 SVN 账号密码或管理员会话交给 AI 风险过大；
- 现有 `/__feedback` 与管理员接口混在内部命名空间，不适合作为对外稳定协议；
- 直接写文件会绕过本地仓库主库、版本历史和统一校验，且必须触发站点重建才能出现在 `index_GT_知识库.html`。

---

## 3. 总体架构

```text
QLAKE 工作台 / OpenCode AI 工具
        │
        │ Authorization: Bearer md2fb_xxx
        │ Idempotency-Key: <uuid>
        ▼
md2web Flask 认证服务（10.150.71.102:8882）
        │
        ├── 反馈路由 /gt_feedback/ai*
        │       ├─ 校验令牌 scope=feedback:write
        │       ├─ 复用反馈校验、附件资产校验、create_feedback
        │       └─ 写入 feedback 表，source='ai'
        │
        ├── 文档路由 /gt_feedback/ai/md
        │       ├─ 校验令牌 scope=md:write
        │       ├─ 校验目标为 GT_知识库 的本地 AI 文档目录
        │       ├─ 按 CST 提交时间计算 YYYY-MM 子目录，不存在则自动创建
        │       ├─ 采集服务端观测 IP + Build By/Linux VER，注入文档构建信息
        │       ├─ 复用 operations.local_publish_content()
        │       ├─ 写入 ai_doc_submissions 幂等、IP 与构建元数据及审计记录
        │       └─ schedule_publish_rebuild()
        │
        ▼
docs/md/GT_知识库/AI文档/YYYY-MM/<file>.md
        │
        └─ setup_docsify.py 重建
               ├─ html/index_GT_知识库.html
               ├─ html/_sidebar_GT_知识库.md
               ├─ html/_sidebar_GT_知识库_AI文档.md
               ├─ html/_sidebar_GT_知识库_AI文档_YYYY-MM.md
               ├─ html/index_GT_知识库_AI文档_YYYY-MM.html
               ├─ html/search-index.json
               └─ html/lib/offline-data_GT_知识库.js
```

反馈页面和知识库页面都保持现有访问地址：

```text
http://10.150.71.102:8882/html/md2web_feedback.html
http://10.150.71.102:8882/html/index_GT_知识库.html
```

---

## 4. 鉴权与令牌设计

### 4.1 专用 AI 反馈令牌

新增表 `feedback_ai_tokens`，不复用 `sessions` 表：

| 字段 | 说明 |
| --- | --- |
| `id` | 主键 |
| `name` | 用途名，如 `qlake_workbench` |
| `token_prefix` | 明文前缀，列表展示用 |
| `token_hash` | SHA-256 摘要，不保存明文 |
| `owner_user_id` | 必填，绑定有效 md2web 用户 |
| `author_name` | 反馈展示名，如 `AI 助手（QLAKE 工作台）` |
| `scopes` | 逗号分隔，如 `feedback:write,md:write` |
| `enabled` | 是否启用 |
| `created_at` | 创建时间 |
| `expires_at` | 可空，过期时间 |
| `last_used_at` | 最近使用时间 |
| `revoked_at` | 撤销时间 |
| `created_by` | 创建该令牌的管理员用户 ID |

约束：

- `owner_user_id` 必填，原因：
  1. 反馈记录和 `audit_events.actor_id` 需要真实用户外键；
  2. `operations.local_publish_content()` 的 `actor_id` 需要真实用户 ID，才能写入 `operations`、`local_history` 和仓库文档主库；
  3. 令牌所属用户停用后，令牌应自动失效。
- 建议管理员在用户管理中建立专用本机用户（例如 `ai-assistant`，不用于浏览器登录），或显式绑定到指定的长期维护账号。
- 令牌明文格式：

```text
md2fb_<secrets.token_urlsafe(32)>
```

- 创建时只返回一次明文，数据库只保存 SHA-256 摘要；列表接口只返回前缀、名称、绑定用户、scope、最近使用时间、是否过期/撤销。
- 令牌校验必须检查：摘要匹配、`enabled=1`、`revoked_at` 为空、未超过 `expires_at`、所属用户未被禁用、请求 scope 满足路由要求。
- 令牌只能放在 QLAKE 工作台服务端或 OpenCode 服务进程环境变量中，禁止写入浏览器前端、提示词、Git 仓库和日志；日志仅记录 `token_id` 或前缀。

### 4.2 认证方式

对外 AI 接口只接受：

```text
Authorization: Bearer md2fb_xxx
```

规则：

- 不从 URL 查询参数、Cookie、请求体接受令牌；
- `/gt_feedback/ai*` 不读取 `md2web_session` Cookie，因此不要求 CSRF；
- 不返回 CORS 响应头，接口定位为服务端到服务端调用；
- 令牌不具备管理员权限，也不因所属用户是管理员而获得反馈删除、状态修改、配置修改权限；
- 管理员令牌管理接口仍使用现有 `require_admin()` + `require_csrf(session)`。

### 4.3 令牌管理接口

创建：

```text
POST /__admin/feedback-tokens
```

请求：

```json
{
  "name": "qlake_workbench",
  "ownerUserId": 2,
  "authorName": "AI 助手（QLAKE 工作台）",
  "scopes": ["feedback:write", "md:write"],
  "expiresDays": 90
}
```

响应（明文只出现一次）：

```json
{
  "ok": true,
  "id": 1,
  "name": "qlake_workbench",
  "prefix": "md2fb_abc123",
  "token": "md2fb_abc123...",
  "scopes": ["feedback:write", "md:write"],
  "expiresAt": "2027-03-25T00:00:00Z"
}
```

列表和撤销：

```text
GET  /__admin/feedback-tokens
POST /__admin/feedback-tokens/revoke
```

撤销请求：

```json
{
  "id": 1
}
```

对应审计动作：`feedback_token_create`、`feedback_token_revoke`，日志只记录令牌 ID 与名称。

---

## 5. 反馈接口

### 5.1 提交反馈

```text
POST /gt_feedback/ai
Content-Type: application/json
Authorization: Bearer md2fb_xxx
Idempotency-Key: <可选，建议 UUID>
```

请求体：

```json
{
  "title": "寄存器校对视图中时序图显示异常",
  "body": "复现步骤：...\n期望结果：...\n实际结果：...",
  "page": "md/使用说明/绘图示例.md",
  "images": [],
  "attachments": [],
  "meta": {
    "assistant": "qlake_workbench",
    "client": "opencode",
    "model": "xxx",
    "sessionId": "ses_xxx",
    "traceId": "trace-20261225-001",
    "pageUrl": "http://10.150.71.102:8882/html/index_GT_知识库.html",
    "user": "wangfan"
  }
}
```

字段与服务端行为：

| 字段 | 约束 | 行为 |
| --- | --- | --- |
| `title` | 必填，2~200 字符 | 复用现有校验 |
| `body` | 必填，最多 8000 字符 | 复用现有校验；长日志走附件 |
| `page` | 可选，最多 300 字符 | 写入 `feedback.page` |
| `images` | 可选，最多 12 项 | 只保留真实存在于 `html/images/` 下的路径 |
| `attachments` | 可选，最多 12 项 | 只保留真实存在于 `html/uploads/` 下的路径 |
| `meta` | 可选对象 | 白名单过滤，单字段不超过 200 字符，总 JSON 不超过 4 KB |
| `source` | 不接受客户端传值 | 服务端强制写为 `ai` |
| `author_id`、`author_name`、`status`、`note` | 不接受客户端传值 | 由令牌绑定用户和 `author_name` 决定 |

`meta` 白名单建议固定为：`assistant`、`client`、`model`、`sessionId`、`traceId`、`pageUrl`、`user`、`tool`。

成功响应：

```json
{
  "ok": true,
  "id": 128,
  "status": "open",
  "source": "ai",
  "deduplicated": false,
  "createdAt": "2026-12-25T08:00:00Z",
  "url": "http://10.150.71.102:8882/html/md2web_feedback.html#feedback-128"
}
```

前端 `feedbackCard()` 增加 `id="feedback-<id>"` 锚点后，上述 `url` 可直接定位到对应反馈卡片。

### 5.2 图片与附件上传

沿用现有网页反馈的 JSON + base64 格式，仅改为 Bearer 鉴权：

```text
POST /gt_feedback/ai/image
POST /gt_feedback/ai/attachment
```

图片：

```json
{
  "type": "image/png",
  "data": "data:image/png;base64,..."
}
```

附件：

```json
{
  "name": "定位日志.txt",
  "data": "base64内容"
}
```

上传返回：

```json
{
  "ok": true,
  "path": "html/images/fb-20261225-080000-1.png",
  "name": "fb-20261225-080000-1.png",
  "bytes": 12345
}
```

继续复用 `server/documents.py` 中已有安全规则：

- 图片只允许 PNG/JPEG/GIF/WebP；
- 附件禁止 `.html`、`.htm`、`.xhtml`、`.svg`、`.js`、`.css`、`.php`、`.exe`、`.bat` 等可脚本化后缀；
- 不抓取远程 URL，不接受外部路径，防止 SSRF 和任意文件引用；
- AI 接口按令牌额外限制上传大小，建议默认沿用配置 `uploads.maxFileMB`，但单次 AI 请求限制为不超过 20 MB，避免模型侧构造超大 base64。

### 5.3 反馈幂等

- 客户端可传 `Idempotency-Key` 请求头，或请求体 `idempotencyKey`（头优先）；
- 服务端按 `(ai_token_id, idempotency_key)` 建立唯一索引；
- 相同键、相同请求摘要：返回原记录，`deduplicated: true`；
- 相同键、不同请求摘要：返回 `409 idempotency_conflict`；
- 未传幂等键时不做自动去重，但受令牌限速约束。

### 5.4 限速

首期按令牌维度限速，建议：

- 每令牌 10 分钟最多 10 条反馈；
- 每令牌 1 小时最多 3 篇 MD 新建/更新；
- 超限返回 `429 rate_limited` 并带 `Retry-After`。

限速实现可使用内存滑动窗口；服务重启后清零可接受。若需要跨重启精确限速，可查询 `audit_events` 中对应动作统计。

---

## 6. AI 文档提交接口

### 6.1 目标文档目录配置

新增配置段 `gtFeedback`，示例：

```json
{
  "gtFeedback": {
    "enabled": true,
    "publicBaseUrl": "http://10.150.71.102:8882",
    "aiDocs": {
      "enabled": true,
      "repositoryId": "GT_知识库",
      "mount": "md/GT_知识库/AI文档",
      "entryPage": "html/index_GT_知识库.html",
      "maxBytes": 2097152,
      "allowSubfolders": false,
      "partitionByMonth": true,
      "metadataBanner": true,
      "timezoneOffsetMinutes": 480,
      "trustedProxies": [],
      "recordForwardedFor": false
    }
  }
}
```

配置校验规则（加载配置和请求处理时都要校验）：

1. `repositoryId` 必须对应 `config["repositories"]` 中的一个仓库，或对应的自动文件夹仓库；
2. `entryPage` 必须等于 `repo_page_name(repositoryId)` 生成的文件名，例如 `GT_知识库` → `index_GT_知识库.html`；
3. `mount` 必须以 `md/` 开头，位于 `repositoryId` 对应挂载路径内（或本身是该仓库挂载路径），禁止 `..`、隐藏目录、绝对路径；
4. 以 `<mount>/__probe__.md` 调用 `server_config.match_repository(config, path)`，解析出的目标仓库必须满足：
   - `source_mode == "local"`；
   - `read_only` 为假；
   - `allow_commit` 不为假；
   - 不命中只读软链接守卫；
5. `maxBytes` 必须在 1 KB 到 `documents.MD_MAX_BODY`（当前 8 MiB）之间，默认 2 MiB；
6. `partitionByMonth` 默认 `true`：每次 `mode=create` 自动把文档放入 `aiDocs.mount/YYYY-MM/`，其中 `YYYY-MM` 按服务端提交时刻和 `timezoneOffsetMinutes` 计算；目录不存在时由服务端自动创建，不允许 AI 自行指定其他月份或路径；
7. `metadataBanner` 默认必须为 `true`，表示每次 AI 文档提交都由服务端注入/更新构建信息块；
8. `timezoneOffsetMinutes` 默认 480（CST，+08:00）；`trustedProxies` 为可信反向代理 IP 或 CIDR 列表，为空时只记录 TCP 对端 `request.remote_addr`，不信任 `X-Forwarded-For`；只有同时开启 `recordForwardedFor=true` 且对端命中 `trustedProxies` 时才解析并记录代理链；
9. 配置不合法时，`POST /gt_feedback/ai/md` 返回 `503 doc_target_unavailable`，不能回退到任意目录写入。

两种部署形态：

- **模式 A（推荐）**：`GT_知识库` 本身就是 `sourceMode=local` 的本地仓库。直接把 `AI文档` 作为其子文件夹，提交后自然出现在 `index_GT_知识库.html` 的侧栏和搜索中。
- **模式 B**：`GT_知识库` 必须保持 SVN 仓库。新增一个嵌套本地仓库，挂载到 `md/GT_知识库/AI文档`：

```json
{
  "id": "GT_知识库_AI文档",
  "mount": "md/GT_知识库/AI文档",
  "sourceMode": "local",
  "group": "GT_知识库",
  "readOnly": false,
  "allowCommit": true
}
```

由于 `match_repository()` 使用最长前缀匹配，AI 文档会走本地仓库发布而不污染 SVN 工作副本；同时该目录仍在 `GT_知识库` 挂载路径下，会被父仓库入口页和全站搜索收录。需要注意嵌套仓库会额外生成自己的入口页 `index_GT_知识库_AI文档.html`，父页面侧栏仍能进入该文件夹。

禁止在 `source_mode=svn` 的目标路径上直接写文件或绕过 `local_publish_content()`，否则下一次 SVN 同步会覆盖或产生冲突。

建议部署时预先创建空目录和说明页：

```text
docs/md/GT_知识库/AI文档/README.md
```

首次构建后，`index_GT_知识库.html` 侧栏即可看到 `AI文档` 文件夹，不会等到第一次提交后才有入口。`README.md` 可作为人读说明，不应由 AI 普通新建请求覆盖，只有管理员或显式 update 才能更新。

启用 `partitionByMonth=true` 后目录结构固定为：

```text
docs/md/GT_知识库/AI文档/
├── README.md
├── 2026-12/
│   ├── QLAKE工作台使用说明.md
│   └── ...
└── 2027-01/
    └── ...
```

- `YYYY-MM` 子文件夹由服务端在提交时按 CST 年月自动计算并 `mkdir(parents=True, exist_ok=True)` 创建，AI 请求中不能指定任意路径；
- 每个月份子文件夹会被 `setup_docsify.py` 自动识别，构建后生成对应侧栏 `_sidebar_GT_知识库_AI文档_YYYY-MM.md` 和入口页 `index_GT_知识库_AI文档_YYYY-MM.html`，同时仍挂在 `AI文档` 与 `GT_知识库` 入口页下；
- 月份文件夹名严格匹配 `^\d{4}-(0[1-9]|1[0-2])$`，禁止使用 `..`、隐藏目录或自定义前缀。

### 6.2 提交 Markdown 文档

```text
POST /gt_feedback/ai/md
Authorization: Bearer md2fb_xxx
Idempotency-Key: <可选，建议 UUID>
```

支持两种请求格式，处理流程和响应一致。

#### 格式一：JSON（推荐给 AI 工具）

```text
Content-Type: application/json
```

```json
{
  "filename": "QLAKE工作台使用说明.md",
  "title": "QLAKE 工作台使用说明",
  "content": "# QLAKE 工作台使用说明\n\n本文由 QLAKE 工作台 AI 自动生成。\n",
  "mode": "create",
  "summary": "QLAKE 工作台核心操作说明",
  "tags": ["QLAKE", "AI生成"],
  "meta": {
    "assistant": "qlake_workbench",
    "client": "opencode",
    "sessionId": "ses_xxx",
    "traceId": "trace-20261225-002",
    "user": "wangfan"
  },
  "build": {
    "project": "PZZ-V100R001",
    "appRevision": "12345",
    "sdkRevision": "67890",
    "linuxVer": "CentOS Linux release 7.8.2003",
    "buildBy": "wangfan @ Fri Dec 25 16:57:45 CST 2026",
    "runBy": "wangfan @ Fri Dec 25 16:57:45 CST 2026",
    "regdbVersion": "QLAKE-2026-12-25"
  },
  "network": {
    "workbenchIp": "10.150.71.102",
    "deviceIp": "192.168.10.20",
    "deviceIps": ["192.168.10.20", "192.168.10.21"],
    "hostname": "qlake-workbench-01"
  }
}
```

#### 格式二：multipart/form-data（兼容直接上传 `.md` 文件）

```text
file=@QLAKE工作台使用说明.md
title=QLAKE 工作台使用说明
meta={"assistant":"qlake_workbench","sessionId":"ses_xxx"}
build={"linuxVer":"CentOS Linux release 7.8.2003","buildBy":"wangfan @ Fri Dec 25 16:57:45 CST 2026"}
network={"workbenchIp":"10.150.71.102","deviceIp":"192.168.10.20"}
```

规则：

- 只接受单个 `file` 字段，文件后缀必须是 `.md`；
- 优先使用 `filename` 字段，否则使用上传文件名；两者都经过同样的文件名规范化；
- `meta`、`build`、`network` 在 multipart 中接受 JSON 字符串，解析后可超过 4 KB 的整段请求仍受全局大小限制约束；
- UTF-8 解码失败返回 `400 invalid_encoding`；
- 超过 `maxBytes` 返回 `413 content_too_large`。

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `filename` | 可选 | 相对当月 `YYYY-MM` 子文件夹的叶子文件名；不传时由 `title` 或时间戳生成；`partitionByMonth=true` 时不能在文件名中自带上层月份路径 |
| `existingPath` | `update` 推荐 | 更新目标相对 AI 根目录的路径，例如 `2026-12/QLAKE工作台使用说明.md`；必须位于 `aiDocs.mount/YYYY-MM/` 下且文件存在 |
| `month` | `update` 可选 | 仅 `mode=update` 且未传 `existingPath` 时使用，格式严格为 `YYYY-MM`，与 `filename` 组合定位旧月份文档；`mode=create` 忽略该字段并由服务端按当前时间计算 |
| `title` | 可选 | 文档标题；不传时尝试取正文第一个 `# ` 标题，否则用文件名 |
| `content` | JSON 必填 | Markdown 正文，UTF-8 字符串；服务端会额外注入构建信息块，见 6.5 |
| `mode` | 可选 | `create`（默认）或 `update` |
| `baseHash` | `update` 必填 | 更新时的当前文档内容 hash，即上次返回的 `hash`（包含注入信息块） |
| `summary` | 可选 | 最多 300 字符 |
| `tags` | 可选 | 最多 10 个字符串标签 |
| `meta` | 可选 | 与反馈相同的白名单元数据，最多 4 KB |
| `build` | 可选，强烈建议 | QLAKE 版本指纹数据（`linuxVer`、`buildBy`、`runBy`、`project`、`appRevision`、`sdkRevision`、`regdbVersion`），用于写入文档构建信息块并落库 |
| `network` | 可选 | 调用方声明的网络上下文（`workbenchIp`、`deviceIp`、`deviceIps`、`hostname`），用于补充文档 IP 信息；服务端观测到的来源 IP 始终独立记录，不以此字段替代 |
| `idempotencyKey` | 可选 | 请求头未传时的替代字段 |

#### 文件名与路径规则

- 不允许 AI 任意指定仓库路径；所有文件只能落在配置的 `aiDocs.mount/YYYY-MM/`（`partitionByMonth=true`）下。
- `filename` 允许包含中文、字母、数字、下划线、连字符、空格和 `.md` 后缀；禁止：
  - 绝对路径、盘符、`..`、`.`、隐藏段（以 `.` 开头）；
  - `\ : * ? " < > |`、NUL 和控制字符；
  - 非 `.md` 后缀；
  - 超过 120 字符的单段文件名；
  - Windows 保留名（`CON`、`PRN`、`AUX`、`NUL`、`COM1` 等）。
- `partitionByMonth=true` 时，`mode=create` 的目标路径固定为：

```text
<aiDocs.mount>/<YYYY-MM>/<filename>
```

  `YYYY-MM` 由服务端按 `timezoneOffsetMinutes`（默认 CST）解析请求时刻得到；月份目录不存在时自动逐级创建，并校验每一级父目录均非符号链接。`allowSubfolders=false`（默认）时 `filename` 内仍拒绝 `/`；开启后允许在月份目录下再建最多两级子目录，每一级使用同样规则校验。
- 未传 `filename` 时自动生成唯一文件名（同样落入当月目录）：

```text
AI-<YYYYMMDD-HHMMSS>-<title-slug>.md
```

- 最终路径必须通过 `documents.normalize_md_path()` 和词法越界校验，并确认以 `aiDocs.mount + "/" + YYYY-MM + "/"` 开头；写入前检查目标文件及其父目录不是符号链接，并过 `symlink_write_guard()`。
- `mode=update` 时，若提供 `existingPath`，其格式必须是 `YYYY-MM/<相对路径>.md`，且解析后仍位于 `aiDocs.mount/` 内；若仅提供 `month` + `filename`，`month` 严格匹配 `YYYY-MM` 且目标必须已存在；未提供时按当前 CST 年月定位。

#### 冲突和更新规则

- `mode=create`（默认）：
  - 目标文件已存在：返回 `409 document_exists`，响应带 `path` 和当前 `hash`，不自动覆盖；
  - 相同幂等键重放：返回原文档，`deduplicated: true`。
- `mode=update`：
  - 目标文件必须存在，否则 `404 document_not_found`；
  - 目标路径由 `existingPath`（或 `month` + `filename`，或当前 CST 年月 + `filename`）解析得到，不能跨出 `AI文档` 文件夹；
  - 必须提供 `baseHash`，且与当前文件 `text_hash()` 一致，否则 `409 base_hash_mismatch`；
  - 服务端先剔除旧构建信息块，再注入本次提交的新构建信息块，复用 `operations.local_publish_content(..., base_hash=baseHash)` 写入，自动更新 SQLite 主库、`local_history` 和 `operations`；更新不改变原有年月子目录；
  - 只允许更新配置目录内的 AI 文档，不能跨出 `AI文档` 文件夹。

#### 写入与重建流程

1. 校验 Bearer 令牌具有 `md:write`；
2. 校验 `gtFeedback.aiDocs` 配置与目标仓库可写（必须是 `local`）；
3. 校验幂等键与 `ai_doc_submissions`；重放时直接返回首次快照，不重新采集 IP 或更新时间；
4. 校验文件名、大小、模式、`baseHash`、`build`/`network` 字段；
5. 按 CST 提交时间计算年月目录 `monthFolder = YYYY-MM`；`mode=create` 时若 `<mount>/<monthFolder>` 不存在则自动创建，并校验父目录非符号链接；`mode=update` 时解析 `existingPath` / `month` 定位原文件；
6. 生成提交元数据快照：服务端时间（ISO 与 CST 展示串）、年月归档目录、服务端观测来源 IP、可信代理链（若启用）、服务端地址、令牌用户、`build`、`network`；
7. 剥离客户端正文中已有的 `gt-ai-doc-meta` 块，按 6.5 模板注入本次构建信息块，得到最终写入内容，并分别计算 `bodyHash` 与包含信息块的 `hash`；
8. 在 `@serialized` 和 `auth_service._db_lock` 保护下，调用 `operations.local_publish_content(conn, config, md_dir(), owner_user_id, rel_path, final_content, base_hash)`（`base_hash` 对比的是磁盘上包含信息块的当前文件 hash）：
   - 写 SQLite `repository_documents`；
   - 原子写入 `docs/md/GT_知识库/AI文档/YYYY-MM/...md`（父目录不存在时由发布流程安全创建）；
   - 记录 `local_history`、`operations`、`source_events`；
9. 写入 `ai_doc_submissions` 记录（含 `month_folder`、IP、构建信息与元数据快照）；
10. 写 `audit_events`：`ai_doc_create` 或 `ai_doc_update`，`actor_id=owner_user_id`，`resource=rel_path`，`result` 可记录 token 前缀，审计记录同时包含 `client_ip`；
11. 更新令牌 `last_used_at`；
12. 调用既有 `schedule_publish_rebuild()` 触发 `setup_docsify.py --offline` 异步重建；
13. 返回结果。

注意：`local_publish_content()` 不负责写文件外的重建；新接口必须显式触发重建。重建由 `on_config_changed()` → `rebuild_sites()` 执行，更新：

- `html/index_GT_知识库.html`
- `html/_sidebar_GT_知识库.md`
- `html/_sidebar_GT_知识库_AI文档.md`
- `html/_sidebar_GT_知识库_AI文档_YYYY-MM.md`（按提交所在月份生成）
- `html/index_GT_知识库_AI文档.html`
- `html/index_GT_知识库_AI文档_YYYY-MM.html`（月份文件夹入口）
- `html/search-index.json`
- `html/lib/offline-data_GT_知识库.js`
- `html/navigation-map.json`、`html/site-version.json`

不手工编辑以上生成文件。

### 6.3 成功响应

```json
{
  "ok": true,
  "id": 7,
  "path": "md/GT_知识库/AI文档/2026-12/QLAKE工作台使用说明.md",
  "monthFolder": "2026-12",
  "title": "QLAKE 工作台使用说明",
  "mode": "create",
  "hash": "a1b2c3...",
  "bodyHash": "d4e5f6...",
  "bytes": 1487,
  "deduplicated": false,
  "rebuildQueued": true,
  "metadata": {
    "submittedAt": "2026-12-25T08:57:45Z",
    "submittedAtDisplay": "Fri Dec 25 16:57:45 CST 2026",
    "monthFolder": "2026-12",
    "sourceIp": "10.150.71.102",
    "clientIp": "10.150.71.102",
    "serverAddr": "10.150.71.102:8882",
    "linuxVer": "CentOS Linux release 7.8.2003",
    "buildBy": "wangfan @ Fri Dec 25 16:57:45 CST 2026"
  },
  "entryPage": "http://10.150.71.102:8882/html/index_GT_知识库.html",
  "folderUrl": "http://10.150.71.102:8882/html/index_GT_知识库_AI文档.html",
  "monthFolderUrl": "http://10.150.71.102:8882/html/index_GT_知识库_AI文档_2026-12.html",
  "pageUrl": "http://10.150.71.102:8882/html/index_GT_知识库.html#/md/GT_知识库/AI文档/2026-12/QLAKE工作台使用说明.md"
}
```

约定：

- `path` 始终是 `md/` 开头的源码路径，且包含自动生成的 `YYYY-MM/` 目录；
- `monthFolder` 为本次提交归档的年月目录（CST），由服务端计算；
- `pageUrl` 中的路径段按 URL 规则编码，中文可直接显示在 JSON 中；
- `monthFolderUrl` 指向当月文件夹入口页，重建完成后有效；`folderUrl` 仍指向 `AI文档` 根入口；
- `rebuildQueued: true` 表示文件已写盘且重建已入队；站点导航和搜索索引在重建完成后生效。与现有 `/__md/publish` 行为保持一致；
- 幂等重放返回 `deduplicated: true`，其余字段（包括 `metadata` 中的 IP、时间与 `buildBy`）取原提交记录，不重新采集；
- `bodyHash` 是调用方正文（剔除构建信息块后）的 hash，`hash` 是最终落盘内容（含构建信息块）的 hash；`mode=update` 的 `baseHash` 使用 `hash`；
- 更新成功时 `mode` 为 `update`，返回新的 `hash`、`bodyHash` 与本次提交的 `metadata`。

### 6.4 文档接口错误码

| HTTP | `code` | 场景 |
| --- | --- | --- |
| 400 | `invalid_request` / `invalid_filename` / `invalid_path` | JSON 字段错误、文件名非法、路径越界 |
| 400 | `invalid_encoding` | 上传内容不是合法 UTF-8 |
| 401 | `unauthorized` | 缺少/无效/过期令牌 |
| 403 | `forbidden` | 令牌已撤销、用户停用、缺少 `md:write` |
| 403 | `doc_target_not_writable` | 目标仓库非 `local`、只读或禁止提交 |
| 404 | `document_not_found` | `update` 目标不存在 |
| 409 | `document_exists` | `create` 目标已存在 |
| 409 | `base_hash_mismatch` / `idempotency_conflict` | 并发更新冲突或幂等键复用但内容不同 |
| 413 | `content_too_large` | 超过 `aiDocs.maxBytes` |
| 415 | `unsupported_media_type` | 非 `.md` 或 multipart 非文件字段 |
| 429 | `rate_limited` | 超过令牌限速 |
| 503 | `doc_target_unavailable` | 配置缺失/仓库不存在/无法重建 |

### 6.5 AI 文档构建信息与 IP 快照（每次提交必选注入）

AI 编写的 Markdown 文档必须在正文中携带**提交当时**的构建与网络信息；不能只写入数据库或审计日志，因为知识库读者打开文档时需要直接看到 `Linux VER`、`Build By` 和 IP 相关信息。

#### 6.5.1 字段来源与优先级

| 展示字段 | 服务端取值来源 | 说明 |
| --- | --- | --- |
| 生成时间 | 服务端收到请求的时刻 | 同时保存 UTC ISO 字符串和 CST 展示串，例如 `Fri Dec 25 16:57:45 CST 2026` |
| 归档目录 | 服务端按 CST 提交时间计算 | `partitionByMonth=true` 时为 `YYYY-MM`，例如 `2026-12`；同时作为文档存放子目录 |
| 来源 IP | 服务端 TCP 对端 `request.remote_addr` | 权威字段，不采用客户端自报值；IPv4/IPv6 规范化，去除 IPv4-mapped IPv6 前缀 |
| 客户端 IP / 代理链 | 仅当对端命中 `trustedProxies` 且开启 `recordForwardedFor` 时解析 `X-Forwarded-For` | 未配置可信代理时，一律忽略 `X-Forwarded-For`，避免 IP 伪造 |
| 服务端地址 | 配置 `publicBaseUrl`，缺失时回退 `request.host` | 包含端口，例如 `10.150.71.102:8882` |
| 提交用户 | 令牌所属用户与 `author_name` | 可附加 `meta.user` 作为调用操作者 |
| Linux VER | 请求 `build.linuxVer` | 来自 QLAKE `QLVersion.getBuildInfo()` 的 `linux_ver`，例如 `CentOS Linux release 7.8.2003` |
| Build By | 请求 `build.buildBy` | 来自 `QLVersion.getBuildInfo()` 的 `build_by`，例如 `wangfan @ Fri Dec 25 16:57:45 CST 2026`；缺失时回退为 `<提交用户> @ <生成时间>` |
| Run By | 请求 `build.runBy` | 可空；来自 `run_by` |
| Project / 版本 | `build.project`、`appRevision`、`sdkRevision`、`regdbVersion` | 可空；有则按行展示 |
| 工作台 IP / 设备 IP | 请求 `network.workbenchIp`、`network.deviceIp`、`network.deviceIps` | 属于调用方声明信息，展示时标注“调用方声明”，不替代服务端观测 IP |
| 主机名 | `network.hostname` | 经过安全字符校验后展示 |
| Trace / 提交编号 | 请求 `meta.traceId`、`meta.sessionId`、文档提交记录的 `id` | 便于反查反馈与 AI 会话 |

`build.buildBy` 缺失时不能留空：服务端按 `<author_name> @ <CST 时间>` 兜底生成，确保每篇 AI 文档都有可追溯的作者信息。

#### 6.5.2 文档内展示格式

服务端在文档开头注入一个受控 Markdown 信息块，用固定 HTML 注释标记包裹，渲染后可见，且便于更新时替换：

```md
<!-- gt-ai-doc-meta:begin -->
> **AI 文档构建信息**
>
> - 生成时间：Fri Dec 25 16:57:45 CST 2026
> - 归档目录：2026-12
> - 来源 IP：10.150.71.102
> - 服务端地址：10.150.71.102:8882
> - 提交用户：wangfan（AI 助手（QLAKE 工作台））
> - Linux VER：CentOS Linux release 7.8.2003
> - Build By：wangfan @ Fri Dec 25 16:57:45 CST 2026
> - Run By：wangfan @ Fri Dec 25 16:57:45 CST 2026
> - Project：PZZ-V100R001（APP r7249 / SDK r7291 / RegDB QLAKE_V100R001_B01D014_61654_EMU_12-21）
> - 工作台 IP：10.150.71.102（调用方声明）
> - 设备 IP：192.168.10.20（调用方声明）
> - Trace ID：trace-20261225-002
<!-- gt-ai-doc-meta:end -->
```

展示规则：

- 只输出有值的可选项；`Linux VER`、`Build By`、来源 IP、服务端地址、生成时间始终输出；
- 使用 Markdown 引用块而不是裸 HTML 标签，避免依赖 Docsify 插件；
- 标记注释本身不会被 Docsify 正文显示；
- 信息块总长度限制在 1.5 KB 内，超出时截断字段值；所有值单行化并转义 Markdown/HTML 特殊字符（`<`、`>`、`&`、反引号、换行等）；
- 严禁写入 `Authorization`、令牌、Cookie、密码或完整请求头；只允许白名单字段。

#### 6.5.3 插入位置与更新语义

1. 从调用方 `content` 中剥离任何已有的 `<!-- gt-ai-doc-meta:begin -->...<!-- gt-ai-doc-meta:end -->` 块，防止伪造或重复；
2. 保留正文最前面的 YAML front matter（如存在）不动；
3. 若正文首个非空行是一级标题 `# ...`，把信息块插入在该一级标题与空行之后；否则插入在 front matter 之后、正文最前面；
4. `mode=create` 写入包含信息块的内容；
5. `mode=update` 先基于当前文件内容与 `baseHash` 校验，再替换为本次提交的新生成时间、来源 IP、Build By 等信息；更新时的新 `hash` 包含新信息块；
6. HTTP 响应与 `ai_doc_submissions` 均返回/保存本次 `metadata` 快照；幂等重放直接复用首次快照，不重新采集 IP 或刷新时间；
7. 历史上每次提交的 IP 与 Build By 保存在 `ai_doc_submissions` 与 `audit_events` 中，文档正文仅展示最新一次信息块。

#### 6.5.4 输入校验

- `build` 与 `network` 只接受对象参数，不在白名单内的字段忽略；
- `build.linuxVer` 最多 120 字符，`build.buildBy`、`build.runBy` 最多 160 字符，`project` 最多 80 字符，版本字段各最多 80 字符；
- `network` 中 IP 字段必须通过标准库 `ipaddress.ip_address()` 校验，`deviceIps` 最多 8 项；不合法返回 `400 invalid_network`；
- `meta` 白名单增加 `user`；
- `request_hash` 计算纳入客户端传入的 `title`、`filename`、`bodyHash`、`build`、`network`、`meta`，但不纳入服务端观测 IP 和服务器当前时间；幂等重放直接返回原结果。

---

## 7. 能力查询接口

`GET /gt_feedback/ai` 用于 QLAKE 工作台自检令牌和发现文档目标，不返回任何密钥或数据库信息：

```json
{
  "ok": true,
  "service": "gt_feedback_ai",
  "version": 1,
  "scopes": ["feedback:write", "md:write"],
  "feedback": {
    "url": "http://10.150.71.102:8882/html/md2web_feedback.html"
  },
  "md": {
    "enabled": true,
    "submitUrl": "http://10.150.71.102:8882/gt_feedback/ai/md",
    "repositoryId": "GT_知识库",
    "mount": "md/GT_知识库/AI文档",
    "entryPage": "http://10.150.71.102:8882/html/index_GT_知识库.html",
    "folderUrl": "http://10.150.71.102:8882/html/index_GT_知识库_AI文档.html",
    "maxBytes": 2097152,
    "allowSubfolders": false,
    "partitionByMonth": true,
    "monthFolderPattern": "YYYY-MM",
    "metadataBanner": true,
    "metadataFields": ["submittedAt", "monthFolder", "sourceIp", "serverAddr", "linuxVer", "buildBy", "runBy", "project", "workbenchIp", "deviceIp"],
    "timezone": "CST (+08:00)"
  }
}
```

`GET /gt_feedback/ai` 需要有效 Bearer 令牌；令牌无 `md:write` 时 `md.enabled` 返回 `false`，但 `md` 基础目标信息仍可省略。

---

## 8. 数据库迁移 v15

当前 `server/database.py` 的 `SCHEMA_VERSION = 14`，升级到 15：

```sql
ALTER TABLE feedback ADD COLUMN source TEXT NOT NULL DEFAULT 'web';
ALTER TABLE feedback ADD COLUMN ai_token_id INTEGER;
ALTER TABLE feedback ADD COLUMN idempotency_key TEXT;
ALTER TABLE feedback ADD COLUMN request_hash TEXT;
ALTER TABLE feedback ADD COLUMN source_meta TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_ai_idem
    ON feedback(ai_token_id, idempotency_key);

CREATE TABLE IF NOT EXISTS feedback_ai_tokens (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    owner_user_id INTEGER NOT NULL REFERENCES users (id),
    author_name TEXT NOT NULL,
    scopes TEXT NOT NULL DEFAULT 'feedback:write',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    last_used_at TEXT,
    revoked_at TEXT,
    created_by INTEGER REFERENCES users (id)
);

CREATE TABLE IF NOT EXISTS ai_doc_submissions (
    id INTEGER PRIMARY KEY,
    token_id INTEGER NOT NULL REFERENCES feedback_ai_tokens (id),
    actor_id INTEGER NOT NULL REFERENCES users (id),
    path TEXT NOT NULL,
    title TEXT,
    mode TEXT NOT NULL DEFAULT 'create',
    month_folder TEXT,
    content_hash TEXT NOT NULL,
    body_hash TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    idempotency_key TEXT,
    source_meta TEXT,
    summary TEXT,
    tags TEXT,
    source_ip TEXT,
    client_ip TEXT,
    forwarded_for TEXT,
    server_addr TEXT,
    build_by TEXT,
    linux_ver TEXT,
    build_meta TEXT,
    metadata_snapshot TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_doc_idem
    ON ai_doc_submissions(token_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_ai_doc_path
    ON ai_doc_submissions(path, id);
```

实现要求：

- 严格兼容 SQLite 3.7.17：
  - 不使用部分索引、表达式索引、`UPSERT`、`RETURNING`、窗口函数；
  - 复杂唯一约束只用普通列组合唯一索引；
  - `ALTER TABLE ADD COLUMN` 使用常量默认值；
- 迁移版本号通过 `PRAGMA user_version` 管理，沿用 `migrate()` 的递增判断；
- `feedback` 旧记录 `source` 自动为 `web`，反馈列表接口返回新增字段：
  - `source`：`web` 或 `ai`；
  - `source_meta`：解析后的 JSON 对象或 `{}`；
  - `ai_token_id` / `idempotency_key` / `request_hash` 不返回给网页公开列表接口；
- 反馈创建函数扩展参数：

```python
def create_feedback(conn, author_id, author_name, title, body, page=None,
                    images=None, attachments=None, now=None,
                    source="web", ai_token_id=None,
                    idempotency_key=None, request_hash=None,
                    source_meta=None):
```

- 幂等插入必须捕获唯一索引冲突并重新查询已有记录，避免并发重试产生重复行；
- `ai_doc_submissions` 保存每次成功提交的结果摘要、IP 与 Build By 快照；`content_hash` 为含信息块的最终文件 hash，`body_hash` 为剔除信息块后的调用方正文 hash；幂等重放直接根据它返回原结果，不再写文件、不重新采集 IP 或刷新时间；
- `source_ip` 保存 TCP 对端原始 IP，`client_ip` 保存解析后的客户端 IP（无可信代理时等于 `source_ip`），`forwarded_for` 保存可信代理链；`metadata_snapshot` 保存完整展示元数据 JSON，`build_meta` 保存 `build` 原始白名单字段 JSON。

---

## 9. 配置与前端改动

### 9.1 `server/config.py`

- 解析并校验 `gtFeedback` 段（建议内部键 `gt_feedback`）：
  - `enabled`、`publicBaseUrl`、`aiDocs.enabled`、`aiDocs.repositoryId`、`aiDocs.mount`、`aiDocs.entryPage`、`aiDocs.maxBytes`、`aiDocs.allowSubfolders`、`aiDocs.partitionByMonth`、`aiDocs.metadataBanner`、`aiDocs.timezoneOffsetMinutes`、`aiDocs.trustedProxies`、`aiDocs.recordForwardedFor`；
- 写入 `config_to_json()`，保证配置保存后不丢失；
- `public_config()` 不暴露令牌和管理员信息，最多暴露是否启用；
- 不在配置文件中保存 AI 令牌；令牌明文只保存于调用方环境变量，摘要保存在 SQLite。

### 9.2 `server/app.py` 与新模块

建议新建 `server/gt_feedback_ai.py`（Python 3.6 兼容，无新依赖）集中处理：

- 令牌校验、scope 校验、常量时间摘要比较；
- 幂等键与请求摘要；
- 反馈字段校验与 `meta` 白名单；
- AI 文档目标校验、文件名规范化、`local_publish_content()` 调用；
- 服务端来源 IP 采集、可信代理链解析、CST 时间格式化、`build`/`network` 校验与 Markdown 构建信息块注入/替换（含固定注释标记、转义与长度限制）；
- `GET /gt_feedback/ai` 能力信息组装。

`server/app.py` 只负责注册路由、读写管理员令牌接口、错误转为现有 `json_error()` 统一格式、调用 `schedule_publish_rebuild()`。反馈创建和附件校验与现有 `/__feedback` 共用同一套辅助函数，避免两套校验不一致。

### 9.3 `serve.py`

- 在只读预览模式的 `WRITE_PREFIXES` 中增加 `/gt_feedback/`，POST 返回明确的 `403 read_only_preview`；
- 认证服务启动时，`/gt_feedback/ai*` 由 Flask 路由处理，不被静态通配路由 `@app.get("/<path:filename>")` 覆盖（GET 能力接口必须在 catch-all 之前注册或显式优先匹配）。

### 9.4 反馈页面

修改 `web/md2web-feedback.js` 的 `feedbackCard()`：

1. `item.source === 'ai'` 时显示 `AI 提交` 徽标；
2. 显示 `item.author_name`，例如 `AI 助手（QLAKE 工作台）`；
3. 可折叠展示 `source_meta.assistant`、`traceId`、`pageUrl` 摘要；
4. 反馈卡片增加 `id="feedback-<id>"`；
5. 所有新增字段继续使用 `escapeHtml()`，不直接拼接 HTML；
6. `page` 字段只对 `md/` 开头的文档路径生成文档跳转链接，避免 AI 传入的工作台 URL 被错误拼成 docsify 链接。

修改后通过 `setup_docsify.py` 重建生成 `docs/lib/md2web-feedback.js`，不手工修改 `docs/` 下生成物。

### 9.5 知识库页面

- `AI文档` 文件夹由 `setup_docsify.py` 自动生成侧栏与文件夹入口，不需要给 `index_GT_知识库.html` 做手工改动；
- 文档按提交年月存放在 `docs/md/GT_知识库/AI文档/YYYY-MM/`，月份目录不存在时由 `/gt_feedback/ai/md` 自动创建；重建后自动生成月份文件夹侧栏 `_sidebar_GT_知识库_AI文档_YYYY-MM.md` 和入口页 `index_GT_知识库_AI文档_YYYY-MM.html`；
- 建议部署时放置 `docs/md/GT_知识库/AI文档/README.md` 作为文件夹说明；
- AI 提交的文档在正文开头注入 6.5 约定的 `AI 文档构建信息` 引用块（含来源 IP、服务端地址、生成时间、`Linux VER`、`Build By`、`Run By`、项目/版本与可选设备 IP），不插入可执行脚本或任意外部 HTML；
- 构建信息块由服务端统一生成，每次 `update` 重新采集并替换旧块；完整历史快照保存在 `ai_doc_submissions` 与 `audit_events`；
- Docsify 渲染后信息块直接可见；HTML 注释标记本身不显示，不影响侧栏和搜索；
- 站点重建完成后，新文档同时出现在：
  - `html/index_GT_知识库.html` 的 `AI文档` 文件夹；
  - `html/index_GT_知识库_AI文档.html` 文件夹入口；
  - 全站搜索索引 `html/search-index.json`。

---

## 10. QLAKE 工作台接入

### 10.1 环境变量

QLAKE 工作台服务端或 OpenCode 服务进程配置：

```text
MD2WEB_BASE_URL=http://10.150.71.102:8882
MD2WEB_AI_TOKEN=md2fb_xxxxxxxxxxxxxxxx
```

由服务端读取后组装：

```text
反馈：POST http://10.150.71.102:8882/gt_feedback/ai
文档：POST http://10.150.71.102:8882/gt_feedback/ai/md
```

不要把 `MD2WEB_AI_TOKEN` 注入给浏览器静态页面或直接放进 AI 对话上下文；如果 QLAKE 工作台由多人使用，推荐由 QLAKE 工作台后端代理调用 md2web，并在 `meta.user` 中传递当前操作者信息。单服务场景可直接由 OpenCode 服务端环境变量调用。

### 10.2 反馈调用示例

```bash
curl -X POST http://10.150.71.102:8882/gt_feedback/ai \
  -H "Authorization: Bearer md2fb_xxxxxxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: feedback-20261225-001" \
  -d '{
    "title": "QLAKE 工作台寄存器视图异常",
    "body": "复现步骤：...\n期望结果：...\n实际结果：...",
    "page": "md/GT_知识库/AI文档/2026-12/QLAKE工作台使用说明.md",
    "meta": {
      "assistant": "qlake_workbench",
      "sessionId": "ses_xxx",
      "traceId": "trace-20261225-001"
    }
  }'
```

### 10.3 MD 文档调用示例

```bash
curl -X POST http://10.150.71.102:8882/gt_feedback/ai/md \
  -H "Authorization: Bearer md2fb_xxxxxxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: md-20261225-001" \
  -d '{
    "filename": "QLAKE工作台使用说明.md",
    "title": "QLAKE 工作台使用说明",
    "content": "# QLAKE 工作台使用说明\n\n本文由 QLAKE 工作台 AI 自动生成。\n",
    "meta": {
      "assistant": "qlake_workbench",
      "client": "opencode",
      "sessionId": "ses_xxx",
      "user": "wangfan"
    },
    "build": {
      "project": "PZZ-V100R001",
      "appRevision": "7249",
      "sdkRevision": "7291",
      "linuxVer": "CentOS Linux release 7.8.2003",
      "buildBy": "wangfan @ Fri Dec 25 16:57:45 CST 2026",
      "runBy": "wangfan @ Fri Dec 25 16:59:46 CST 2026",
      "regdbVersion": "QLAKE_V100R001_B01D014_61654_EMU_12-21"
    },
    "network": {
      "workbenchIp": "10.150.71.102",
      "deviceIp": "192.168.10.20"
    }
  }'
```

成功返回的 `pageUrl` 可直接作为 AI 回复中的阅读链接；`rebuildQueued: true` 表示构建已入队，重建完成后链接和搜索立即可用。提交后文档顶部自动出现包含来源 IP、`Linux VER`、`Build By` 等字段的构建信息块。

### 10.4 AI 工具约定

建议给 AI 注册两个工具：

```text
submit_feedback(title, body, page?, images?, attachments?, traceId?)
submit_markdown_doc(filename?, title?, content, summary?, tags?, traceId?)
```

工具实现约束：

- 每次生成独立的 `Idempotency-Key`，网络重试复用同一个键；
- 不把令牌放入工具参数和模型可见文本；
- 收到 `400`/`403`/`409` 时把服务端错误码和说明原样返回给调用方，不自动改路径重试绕过冲突；
- 提交成功后向用户展示 `#反馈ID` 或文档 `pageUrl` 与 `path`；
- 一篇文档一次请求；多篇文档按顺序提交，避免大量并发重建；
- `submit_markdown_doc` 必须自动附带 `build` 与 `network` 上下文：
  - `build` 取自 QLAKE `window.QLVersion.getBuildInfo()`：`project`、`appRevision=app_rev`、`sdkRevision=sdk_rev`、`linuxVer=linux_ver`、`buildBy=build_by`、`runBy=run_by`、`regdbVersion=regdb_version`；
  - `network` 取自当前会话/设备连接信息：`workbenchIp`（调用服务的后端/工作台地址）、`deviceIp`/`deviceIps`（当前连接的被测设备或板卡）、`hostname`（工作台主机名，可选）；
  - 来源 IP 由 md2web 服务端从 TCP 连接观测，不要求 AI 自行猜测或声称；调用方提供的 IP 在文档中标注“调用方声明”；
  - 新建文档不传月份目录，由 md2web 按 CST 提交时间自动归入并创建 `AI文档/YYYY-MM/`；更新旧文档时使用上次返回的 `path` 作为 `existingPath`，避免跨月后找不到原文件。

### 10.4.1 QLAKE 侧构建信息读取示例

```js
function buildMetadataForMdSubmit() {
  var b = (window.QLVersion && window.QLVersion.getBuildInfo) ? window.QLVersion.getBuildInfo() : {};
  return {
    project: b.project || '',
    appRevision: b.app_rev || '',
    sdkRevision: b.sdk_rev || '',
    linuxVer: b.linux_ver || '',
    buildBy: b.build_by || '',
    runBy: b.run_by || '',
    regdbVersion: b.regdb_version || ''
  };
}
```

如果 QLAKE 工作台后端代理调用 md2web，后端同样接收浏览器侧传来的 `QLVersion` 快照并原样转发到 `build`，不得用后端自身编译时间覆盖。

### 10.5 报告与弹窗场景下 AI 助手始终置顶

#### 10.5.1 现状问题

- `tools/web_ui/src/styles/features/status-ai-qtel.css:206-207`：`.ai-drawer` 使用 `z-index: 210`；`#report-library` 非模态样式在 `components.css:58-62` 使用 `z-index: 209`。
- `tools/web_ui/src/features/reports-logs/report-library-reader.js:453-464` 已针对报告中心做了局部处理：AI 抽屉可见时调用 `dialog.show()` 而非 `dialog.showModal()`，因为原生 modal 会让 AI 助手进入 inert 状态，单纯提高 z-index 无法解决。
- 其他弹窗（日志查看器、配置 CRUD、诊断中心、TC 报告查看、回放/Playbook/状态监控弹窗、导出确认等）仍直接调用 `showModal()`；`diag-export-eta-modal` 的 `z-index: 260` 也高于 `.ai-drawer` 的 210。结果：打开报告或弹窗时 AI 助手可能被盖住，或因 `dialog:modal` 顶层层级 + body inert 而无法点击输入。

#### 10.5.2 统一弹层管理方案

新增 `tools/web_ui/src/core/overlay-manager.js`（在 `manifest.json` 中排在业务模块前），导出 `window.QLOverlay`，统一管理页面级弹层与 AI 助手的层叠关系：

```js
QLOverlay.open(dialog, { backdrop: true })  // 根据 AI 可见性选择 show() 或 showModal()
QLOverlay.close(dialog)
QLOverlay.isAiVisible()                     // #ai-assistant-drawer 存在且非 hidden
QLOverlay.demoteOpenModals()                // AI 打开时把已打开的原生 modal 降级为非模态
QLOverlay.syncLayout()                      // 切换停靠/悬浮/窄屏与 resize 时同步边界
```

核心规则：

1. **AI 助手可见时禁止原生 modal**：`isAiVisible()` 为真时，所有通过 `QLOverlay.open()` 打开的 `<dialog>` 使用 `dialog.show()`（非模态）并加上 `ql-overlay-respect-ai` 类；AI 隐藏时保持原 `showModal()` 行为。
2. **自定义非模态遮罩**：非模态对话框不依赖 `::backdrop`，由 `QLOverlay` 创建/clone 一个 `.ql-overlay-backdrop` 元素作为独立遮罩层，遮罩只覆盖左侧业务区域，不覆盖 AI 抽屉；点击遮罩或按 `Escape` 关闭当前最上层弹层。
3. **焦点与可交互性**：非模态弹层不启用跨弹层 focus trap，允许用户直接点击 AI 抽屉输入框、滚动消息、点击发送按钮；关闭弹层后焦点返回原触发元素。原生 modal 的 inert 行为只允许在 AI 抽屉隐藏时出现。
4. **AI 打开时自动降级已有 modal**：用户先用原生 modal 打开报告/日志，再通过快捷键 `Alt+I` 或 AI 入口打开 AI 抽屉时，`demoteOpenModals()` 记录当前打开的原生 dialog，关闭后立即以非模态 `show()` 重开，保留弹层内部状态；确保 AI 不处于 inert 状态。
5. **AI 隐藏时保持既有原生体验**：调用 `QLOverlay.closeAll()` / 隐藏 AI 抽屉后，不强制改写已打开的非模态弹层；新打开的弹层恢复 `showModal()`。

#### 10.5.3 全站 z-index 分层与空间避让

在 `src/styles/base.css` 定义唯一层级 token，替换散落硬编码值：

```css
:root {
  --z-overlay-backdrop: 900;
  --z-overlay-dialog: 1000;
  --z-overlay-popover: 1100;
  --z-ai-stage-banner: 1890;
  --z-ai-fab: 1900;
  --z-ai-drawer: 2000;
  --z-toast: 9999;
}
```

- `.ai-drawer` 使用 `z-index: var(--z-ai-drawer)`；`#ql-fab-dock` / AI 悬浮按钮使用 `--z-ai-fab`；AI 演示条使用 `--z-ai-stage-banner`；
- 所有报告中心、报告查阅弹窗、日志查看器、配置/诊断/TC/1588/波形/用例等页面级弹层统一使用 `--z-overlay-dialog`，其遮罩使用 `--z-overlay-backdrop`，保证始终低于 AI 层；
- 现有 `diag-export-eta-modal: 260`、`#pane-live.live-fullscreen: 2000`、`#report-library: 209`、`#tc-img-lightbox: 9999` 等需要逐一审计：页面级弹窗降到 `--z-overlay-dialog`，全屏业务页（如 live fullscreen）在 `body.ai-dock-open` 下同步收缩 `right: var(--ai-dock-w)` 且层级低于 AI；`.toast` 继续最高但 `pointer-events: none`，不遮挡交互；
- **停靠分屏模式（桌面 ≥1024px，`body.ai-dock-open`）**：
  - 主页面已有 `padding-right: var(--ai-dock-w)`；
  - 所有非模态弹层和遮罩统一设置 `right: var(--ai-dock-w)`、`width: calc(100vw - var(--ai-dock-w) - 24px)` 或等价居中区域，弹层内容不得进入 AI 抽屉区域；
  - 报告中心/报告查阅的 iframe 宽度随之收缩，AI 抽屉保持固定右侧且不被遮罩压暗。
- **悬浮模式**：AI 抽屉保持在固定右侧且层级高于弹层；弹层可铺满，但 AI 始终浮在最上方可交互；若与弹层重叠，由用户拖拽 AI 抽屉或切换停靠布局。
- **窄屏（≤900px）**：沿用 `components.css:65-80` 的思路扩展为通用规则——AI 可见时，报告/弹层占上半屏 `height: 49dvh; top: 0`，AI 抽屉占下半屏 `top: 50dvh; height: 50dvh; width: 100%`；弹层与 AI 上下分屏不重叠。

#### 10.5.4 接入范围与改造清单

在 `tools/web_ui/src` 内搜索并替换所有原生弹层调用：

- `report-library-reader.js`：将现有手动 `dialog.show()` 分支改为 `QLOverlay.open(dialog)`；
- `log-viewer.js`、`status-monitor.js`、`live-replay.js`、`playbook.js`、`evidence-bridge.js`、`report-library-list.js`、`report-upload.js`、`evidence-bridge` 等 `dialog.className='report-library' / 'report-library-dialog'` 创建并 `showModal()` 的弹窗；
- `views/profile-crud-dialog`、`views/diag-center-dialog`、`views/reg-bin-conv-dialog`、`pane-diagnosis.html` 导出确认 modal、`export-testcase.js` 的 `tc-img-lightbox`/`tc-server-viewer`/`case-ai-modal`、`export-ptp1588.js`、`export-diag*.js` 等导出器中的交互弹层；
- 对仍使用 `<div class="modal">` 的弹层，统一加 `data-ql-overlay` 并通过 `QLOverlay.register()` 纳入同一层级；原生 `window.confirm/alert` 不用于报告演示流程；
- `tools/ai_dev_guard.py` 或 `test_web_v5_frontend.js` 增加静态门禁：除 `overlay-manager.js` 外禁止业务代码直接调用 `showModal(`（或白名单登记）。

#### 10.5.5 AI 演示与报告联动

- `report_open` / `report_close` AI 动作通过 `QLOverlay` 打开/关闭报告中心，保持 AI 抽屉可见、可继续输入；
- `demo_highlight` / `demo_present` / `demo_tour` / `telnet_demo` 的聚光灯、讲解条和导演台 banner 层级高于业务弹层且低于 AI 抽屉，不遮挡 AI 输入框和发送按钮；
- 弹层打开期间 AI 的工具调用、流式输出、停止按钮、权限状态灯均正常工作；流式输出不因弹层获得焦点而中断。

### 10.6 导出 HTML 版本指纹默认折叠

QLAKE 工作台所有导出的离线 HTML 报告（定位收集、寄存器校对、1588、状态、TC、测试用例、操作审计等）均通过 `QLExportShell.versionBannerHtml()` → `QLVersion.renderBannerHtml()` 渲染版本指纹横幅。

当前实现 `tools/web_ui/src/core/version.js:157-173` 使用 `<details open ...>`，导出 HTML 默认展开完整 8~9 行终端版本卡（如截图所示）。调整为：

- 移除 `<details>` 的 `open` 属性，默认折叠，只显示摘要行：
  `Grandtrans 版本指纹 Project: ... APP r... SDK r... Build: ... Run: ...`
- 摘要行右侧保留 `HTML` 报告的折叠箭头，用户点击摘要即可展开完整 `Project / APP URL / APP Revision / SDK URL / SDK Revision / LINUX VER / Build By / Run By / RegDB Ver` 终端卡；
- 保留原有样式、颜色、离线可用性、版本信息完整性；展开后内容与调整前完全一致；
- 补充 `title="点击展开完整版本信息"` 或可见提示，便于首次使用者发现可展开；
- 所有导出器无需逐一修改，统一由 `version.js` 的 `renderBannerHtml()` 生效；
- 测试 `sdk/tools/tests/test_web_v5_frontend.js` 增加断言：`renderBannerHtml()` 生成的 `<details>` 不含 `open` 属性，同时摘要包含 `版本指纹`，展开后仍含完整版本字段；
- 修改后按前端规范更新 `tools/web_ui/AGENTS.md`，重新运行 `python tools/web_ui/build_web.py`、`python tools/ai_dev_guard.py`、`node --check tools/web_ui/assets/web-bundle.js` 和前端单测。

实现状态：本项为纯前端单点改动，已在 `tools/web_ui/src/core/version.js` 中实施并重建验证；其余 md2web 服务端与 QLAKE 弹层方案按本文档后续实施。

---

## 11. 审计、监控与安全清单

- 所有令牌鉴权失败、scope 不足、限速命中、文档写入、反馈提交均写 `audit_events`；
- 审计记录字段：
  - `actor_id`：令牌所属用户 ID；
  - `action`：`feedback_create` / `feedback_token_create` / `feedback_token_revoke` / `ai_doc_create` / `ai_doc_update`；
  - `result`：`ok` 或错误码，AI 提交可在 result 或 resource 中带令牌 ID，不带明文令牌；
  - `resource`：反馈 ID 或文档 `md/...` 路径；
  - `client_ip`：请求来源 IP（服务端 TCP 对端；可信代理开启时另记代理链）；
  - AI 文档提交额外记录：`source_ip`、`client_ip`、`forwarded_for`、`server_addr`、`linux_ver`、`build_by`、`build_meta`、`metadata_snapshot`；
- AI 文档正文内的构建信息块不得包含令牌、Cookie、密码、完整请求头或未转义 HTML/Markdown 注入内容；
- 令牌管理页面或列表只显示前缀，不提供明文查询接口；
- AI 文档提交不允许经过符号链接越界，不允许写入 `md/GT_知识库/AI文档` 之外；
- 反馈正文与 MD 内容均按 UTF-8 存储，不执行 Markdown 中的脚本；附件黑名单继续生效；
- 只读预览模式不暴露写能力；
- SQLite 使用现有 `auth_service._db_lock` 和 `content_lock.serialized`，避免多线程写入竞争。

---

## 12. 测试计划

统一使用 md2web 要求的 Python 3.6.8 环境运行：

```bash
python -m unittest discover -s tests -v
```

新增测试建议覆盖：

### 12.1 数据库与令牌

- 旧 v14 数据库迁移到 v15 后保留旧反馈记录，旧记录 `source == "web"`；
- SQLite 兼容性检查不报新 SQL 问题；
- 令牌创建、摘要校验、明文只返回一次、列表不返回摘要和明文；
- 过期、撤销、用户停用、scope 不足的令牌分别返回 401/403；
- 只读预览模式下 `/gt_feedback/ai*` 写入被拒绝。

### 12.2 反馈接口

- 无令牌 401；`feedback:write` 令牌可提交，`md:write` 令牌被拒 403；
- 提交后 `GET /__feedback` 返回 `source == "ai"` 且显示 `author_name`；
- 标题/正文校验、`meta` 白名单、`images`/`attachments` 路径过滤与现有网页一致；
- 幂等键重放返回原 ID 与 `deduplicated: true`，不同请求内容返回 409；
- 超过令牌限速返回 429；
- 现有网页 `/__feedback` 登录 + CSRF 流程全部不回归。

### 12.3 AI 文档接口

- JSON 和 multipart 两种方式都能创建 `md/GT_知识库/AI文档/<name>.md`；
- 中文文件名、自动文件名、无 `.md` 自动补后缀、非法字符、`..`、绝对路径、隐藏文件、过长文件名、非 `.md`、UTF-8 错误均按预期处理；
- 目标路径越出 AI 文档目录拒绝；
- `mode=create` 已存在返回 409，`mode=update` 必须带正确 `baseHash`，错误 hash 返回 409；
- 目标仓库为 SVN 或只读时返回 403，不写文件；
- 写入后 SQLite `repository_documents`、`local_history`、`operations`、`audit_events`、`ai_doc_submissions` 正确记录；
- `partitionByMonth=true` 时自动落入并创建当月 `YYYY-MM` 目录（例如 `2026-12`），跨月时自动创建新月份目录；固定测试时钟验证 `2026-12-31 23:59 CST` 与 `2027-01-01 00:00 CST` 的分月结果；
- `month`/`existingPath` 非法值、`../`、非 `YYYY-MM` 目录、跨出 `aiDoc.mount` 的路径返回 400/409，不写文件；`update` 不改变原月份目录；
- 重建后生成 `_sidebar_GT_知识库_AI文档_YYYY-MM.md`、`index_GT_知识库_AI文档_YYYY-MM.html`，文档路径和搜索索引包含月份目录；
- 写入内容包含 `gt-ai-doc-meta` 构建信息块，显示归档目录、服务端观测来源 IP、服务端地址、生成时间、`Linux VER`、`Build By`、提交用户；缺失 `buildBy` 时回退为 `<提交用户> @ <CST 时间>`；
- `trustedProxies` 为空时伪造 `X-Forwarded-For` 不影响来源 IP；配置可信代理并开启 `recordForwardedFor` 后才记录代理链；
- `build`/`network` 字段长度、IP 合法性、换行与 Markdown/HTML 注入字符被正确校验和转义；
- `mode=update` 替换旧信息块而非重复叠加；`bodyHash` 与 `hash` 语义正确，错误 `baseHash` 返回 409；幂等重放不改变首次 IP/Build By 快照；
- `x-ai-doc-meta` 标签被客户端伪造时会被服务端剥离后重新生成；
- `schedule_publish_rebuild()` 被触发；重建后 `html/index_GT_知识库.html` 侧栏出现 `AI文档`，新文档进入 `search-index.json` 和离线数据；
- 响应 `path`、`hash`、`bodyHash`、`metadata`、`pageUrl`、`rebuildQueued` 正确；
- 访问 `pageUrl` 可打开文档，文档顶部显示构建信息块，`folderUrl` 在文档存在后有效；
- 管理员撤销令牌后立即不能再提交。

### 12.4 QLAKE 工作台弹层层级与 AI 置顶测试

在 `tools/web_ui` 前端测试与浏览器验收中覆盖：

- AI 抽屉可见时，打开报告中心、报告查阅、日志查看、配置 CRUD、诊断中心、TC 报告查看、1588/状态/用例/审计等弹窗均通过 `QLOverlay.open()` 以非模态方式打开（`dialog:modal` 不存在）；
- 计算样式满足 AI 抽屉 `z-index` 高于弹层与遮罩；停靠桌面端 AI 抽屉矩形不被弹层/遮罩覆盖，点击 AI 输入框可聚焦并输入；
- 先用 `showModal()` 打开弹窗后再用 `Alt+I` 显示 AI，`demoteOpenModals()` 能把原弹层降级为非模态且 AI 可交互；
- 窄屏下弹层与 AI 上下分屏不重叠；AI 隐藏时仍恢复原生 `showModal()`；
- `report_open`/`report_close` AI 动作与演示高亮/导演台正常协同；
- `tools/web_ui/src` 业务代码无绕过 `QLOverlay` 的直接 `showModal(` 调用（静态门禁）；
- 导出 HTML 的版本指纹 `<details>` 默认不带 `open`，点击摘要可展开完整版本卡，`test_web_v5_frontend.js` 断言通过。

---

## 13. 实施步骤与验收

### 13.1 实施顺序

1. **确认现场配置**：检查 `10.150.71.102:8882` 对应 `server.local.json` 中 `GT_知识库` 的仓库 ID、挂载路径和 `sourceMode`；确认 `index_GT_知识库.html` 由该仓库生成。若为 SVN，按第 6.1 节模式 B 配置嵌套本地仓库 `GT_知识库_AI文档`。
2. **数据库 v15**：实现令牌表、反馈来源/幂等字段、AI 文档提交表迁移及数据库函数。
3. **令牌与鉴权**：实现管理员令牌创建/列表/撤销接口和 Bearer 令牌校验模块。
4. **反馈路由**：实现 `/gt_feedback/ai`、`/gt_feedback/ai/image`、`/gt_feedback/ai/attachment`，复用现有反馈逻辑。
5. **文档路由**：实现 `/gt_feedback/ai/md` 目标校验、IP/Build By 快照采集、构建信息块注入、`local_publish_content()` 调用、幂等记录与重建触发。
6. **页面与预览防护**：反馈卡片 AI 标识与锚点；`serve.py` 预览拦截；知识库页面检查构建信息块渲染。
7. **QLAKE 前端弹层置顶**：新增 `overlay-manager.js`，统一 z-index token 和所有报告/弹窗的 `QLOverlay.open()` 接入，并更新 `tools/web_ui/AGENTS.md`。
8. **导出 HTML 版本指纹折叠（已实施）**：`core/version.js` 的 `renderBannerHtml()` 移除 `open`，补测试并重建在线资源。
9. **测试与部署**：运行完整 unittest 与前端测试、重建文档站；创建专用 AI 用户和令牌；向 QLAKE 工作台服务端注入环境变量并验收。

### 13.2 部署验收清单

- [ ] `GET http://10.150.71.102:8882/gt_feedback/ai` 携带令牌返回 `ok: true` 和 `md.entryPage`；
- [ ] 使用反馈令牌提交一条测试反馈，`html/md2web_feedback.html` 列表出现带 `AI 提交` 标识的记录；
- [ ] 反馈卡片支持 `#feedback-<id>` 定位；
- [ ] 使用 md 令牌提交一篇测试文档，返回 `path` 在 `md/GT_知识库/AI文档/YYYY-MM/` 下且自动创建当月子文件夹，返回 `monthFolder`、`monthFolderUrl` 与 `rebuildQueued: true`；
- [ ] 使用固定时钟或修改系统时间验证跨月提交会自动创建新 `YYYY-MM` 目录，旧月份文档和目录保持不变；
- [ ] 等待重建完成后打开 `http://10.150.71.102:8882/html/index_GT_知识库.html`，在 `AI文档` → `YYYY-MM` 文件夹看到该文档，且月份文件夹入口和搜索可用；
- [ ] 该文档可被全站搜索 `html/search-index.json` 检索到；
- [ ] 直接打开 `pageUrl` 正常渲染，中文路径不被截断；文档顶部显示构建信息块（归档目录、来源 IP、服务端地址、生成时间、`Linux VER`、`Build By` 等）；
- [ ] 使用 `QLVersion.getBuildInfo()` 构造的 `build` 请求字段正确展示，缺失 `buildBy` 时按提交用户 + 时间兜底；
- [ ] 配置可信代理前后的来源 IP 行为符合 6.5.4，客户端伪造 `X-Forwarded-For` 不被默认信任；
- [ ] 更新文档时旧构建信息块被替换且历史快照可在 `ai_doc_submissions` 查询；
- [ ] 重复提交相同 `Idempotency-Key` 不产生重复反馈或重复文档，且返回首次 IP/Build By 快照；
- [ ] 撤销令牌后提交返回 401/403；
- [ ] 只读预览模式 POST `/gt_feedback/ai` 返回 `read_only_preview`；
- [ ] 现有网页反馈登录、上传、删除、管理员进度更新全部通过回归；
- [ ] QLAKE 工作台打开报告中心、报告查阅、日志、配置、诊断中心、TC/1588/用例/审计弹窗时，AI 助手始终在最上层可点击、可输入，停靠态不重叠、窄屏上下分屏；
- [ ] 导出 HTML 报告默认折叠版本指纹横幅，摘要行可见 `Grandtrans 版本指纹 ... Build ... Run ...`，点击后可展开完整版本卡。

---

## 14. 后续可选扩展

- AI 文档专用侧栏/页面显示“AI 生成”来源标记（可读取 `ai_doc_submissions` 元数据生成列表页）；
- `GET /gt_feedback/ai/md` 按路径查询 AI 文档状态与 hash，便于 AI 获取更新基线；
- 文档草稿/审核模式：AI 提交先进入待审核文件夹，由管理员确认后发布；
- 令牌使用量统计页面与配额管理；
- 反馈附件清理任务：定期清理超过 N 天未被任何反馈引用的 `html/images/`、`html/uploads/` 文件；
- QLAKE 工作台后端代理层：按当前登录用户动态映射不同 md2web 令牌，实现个人归属和统一审计。
