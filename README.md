# Misaka

基于 Node.js 24、TypeScript 与 grammY 的单进程 Telegram Bot 核心，附带同源 React 管理后台（支持 Telegram Mini App 与浏览器 OIDC 登录）。

内置 AI Agent 与 9 个原生模块：`alias`、`rss`、`rate`、`weather`、`sticker`、`subconv`、`relay`、`moderation`、`shuo`。界面和机器人文案支持简体中文、繁体中文、English 与日本語。

---

## 快速开始

### 环境要求

- **Node.js 24 LTS** 与 npm
- **ffmpeg**（可选，需包含 `libvpx-vp9` 解码器，用于 VP9 视频贴纸转 GIF；缺少时不影响静态/TGS 贴纸及原文件下载）
  - Debian / Ubuntu：`sudo apt-get update && sudo apt-get install -y ffmpeg`
  - Fedora：`sudo dnf install ffmpeg-free`

### 本地启动

```sh
npm ci
cp .env.example .env   # 填写 MISAKA_BOT_TOKEN 与 MISAKA_ADMIN_IDS
npm run build
npm start
```

开发模式：

```sh
npm run dev       # 后端开发
npm run dev:web   # WebUI Vite 开发服务器（自动代理 /api 与 /auth）
```

### Docker Compose

仓库自带多阶段 `Dockerfile`（已内置 Node 24 与 ffmpeg）和 `docker-compose.yml`：

```sh
docker compose up -d --build
```

容器以非 root 用户、只读根目录运行，持久化数据挂载在独立命名卷 `/app/data/misaka`，Web 端口默认仅监听本机回环地址，由外部 HTTPS 反向代理转发。

---

## 环境变量

支持进程环境变量与项目根目录 `.env`，仅读取 `MISAKA_` 前缀，修改后需重启生效。

| 变量名 | 默认值 / 说明 |
| --- | --- |
| `MISAKA_BOT_TOKEN` | **必填**，Telegram Bot Token |
| `MISAKA_ADMIN_IDS` | **必填**，逗号分隔的超级管理员 Telegram 用户 ID |
| `MISAKA_DATA_DIR` | `data/misaka`，JSON 状态与加密 SQLite 数据目录 |
| `MISAKA_LOG_LEVEL` | `INFO`（`TRACE` / `DEBUG` / `INFO` / `WARN` / `ERROR` / `FATAL` / `SILENT`） |
| `MISAKA_POLLING_TIMEOUT` | `30`（秒，范围 1–50） |
| `MISAKA_REQUEST_TIMEOUT` | `60`（秒，须大于轮询超时，最大 300） |
| `MISAKA_DROP_PENDING_UPDATES` | `false`（`true` / `false`） |
| `MISAKA_WEB_ENABLED` | `false`，是否启用管理后台 HTTP 服务 |
| `MISAKA_WEB_HOST` / `MISAKA_WEB_PORT` | `127.0.0.1` / `8080` |
| `MISAKA_PUBLIC_BASE_URL` | 开启 Web 时**必填**，公网 HTTPS origin（如 `https://bot.example.com`） |
| `MISAKA_OIDC_CLIENT_ID` / `MISAKA_OIDC_CLIENT_SECRET` | 浏览器 Telegram 登录可选（成对配置）；仅使用 Mini App 时留空即可 |
| `MISAKA_AI_MASTER_KEY` | 可选，64 位十六进制主密钥；未填时首次启动自动生成并保存至 `MISAKA_DATA_DIR/ai-master.key` |
| `MISAKA_EXCHANGE_RATE_API_KEY` | 可选，ExchangeRate-API 法币汇率密钥 |
| `MISAKA_QWEATHER_API_KEY` / `MISAKA_QWEATHER_API_HOST` | 可选，和风天气密钥与专属域名（`*.qweatherapi.com`） |
| `MISAKA_OPENWEATHER_API_KEY` | 可选，OpenWeather 备用天气密钥 |
| `MISAKA_OPEN_METEO_ENABLED` | `true`，是否启用免密钥的 Open-Meteo 备用天气源 |
| `MISAKA_SHUO_GITHUB_TOKEN` | 可选，说说发布专用 GitHub Token（建议仅授予目标仓库 Contents 读写权限） |

---

## 功能概览

### 常用与管理命令

- **基础**：`/start`、`/help`、`/commands`、`/id`、`/modules`、`/settings`（语言设置）、`/cancel`
- **管理员（私聊）**：`/webui`（打开管理后台）、`/stats`（运行状态与资源占用）、`/addgroup`、`/listgroups`、`/alias`、`/relay`、`/shuo`
- 私聊默认开放；群聊需由超管发送 `/addgroup` 授权后使用。未知命令支持模糊拼写提示。

### AI Agent 与控制面板

在 WebUI 的 **AI 管理** 页采用分标签原生界面进行一站式配置：

- **供应商管理**：支持 OpenAI Responses、OpenAI Chat Completions、Anthropic Messages、Google Gemini 四种协议，提供快捷模板；支持自定义 HTTPS Base URL / 中转站；支持内联填写或替换加密 API Key（`vault:*`）或引用环境变量（`env:*`）；支持一键**测试连接**与延迟反馈。
- **模型预设**：下拉绑定供应商、配置模型 ID、系统提示词、文本/图片/音频/文档能力、按模块勾选可用工具，以及用量模式（默认）或金额模式限额。
- **访问授权与限额**：按私聊用户或已授权群组分配预设、管理黑名单；支持配置并发运行数（1–4）、排队上限、每日运行上限与 DeepSeek 联网搜索（`ai.search` / `ai.fetch`）。
- **扩展**：支持 Skills 安装审核、外部 HTTP MCP、远程沙箱以及 Linux 本地沙箱（需宿主机具备 C 编译器与 cgroup v2 隔离）。
- **Telegram 交互**：私聊获权用户可直接发消息聊天，群内通过 `/ai`、@提及或回复触发；提供 `/chats`、`/memory`、`/tasks`、`/aiconfig` 管理对话、个人记忆与定时任务。

### 原生模块

| 模块 | 命令入口 | 说明 |
| --- | --- | --- |
| **命令别名** (`alias`) | `/alias` | 超管私聊管理多语言斜杠别名（默认内置 `/帮助`、`/幫助`、`/ヘルプ` 等） |
| **RSS 订阅** (`rss`) | `/rss` | 按私聊/群/话题独立订阅 RSS/Atom；支持静音、暂停、健康状态、增量添加/点选删除包含与排除关键词；支持富文本排版、多图分段与静态图片补救 |
| **汇率换算** (`rate`) | `/rate` | 支持法币（ExchangeRate-API）与主流数字货币（CoinGecko）互换，识别中/繁/英/日币名及国家代码 |
| **天气查询** (`weather`) | `/weather`、`/forecast` | 查询实时天气与未来预报（和风天气 → OpenWeather → Open-Meteo），私聊支持保存默认地点 |
| **贴纸转换** (`sticker`) | `/sticker` 或私聊直接发贴纸 | 静态转 PNG/JPG/WebP，TGS/VP9 转动画 GIF（最大 40 MiB / 60s）或首帧 PNG，粘贴贴纸包链接下载整包原文件 ZIP；连续转换自动排队并淘汰最旧空闲来源 |
| **订阅链接生成** (`subconv`) | `/subconv` | 私聊原生面板配置个人转换后端、目标客户端（Clash/sing-box/Surge/QX/Loon/Surfboard）、规则预设与自定义参数并生成链接 |
| **替身联系** (`relay`) | `/relay`、`/contact` | 超管绑定私聊收件箱后，访客发起请求并经同意后通过机器人中转消息；主人直接回复访客消息即可回信，普通私聊消息默认交给 AI |
| **群管理** (`moderation`) | `/mod`、`/report`、`/warn`、`/mute`、`/kick`、`/ban`、`/pin` 等 | 已授权超级群按需开启：入群算术验证、关键词与域名规则反广告（先删后踢）、成员 `/report` AI 审查、每日加密脱敏群摘要 |
| **说说发布** (`shuo`) | `/shuo` | 超管私聊撰写 Markdown / HTML / 纯文本说说并附带标签，自动净化 HTML 并生成预览，确认后以 SHA 校验写入 GitHub 仓库的 Butterfly JSON 文件 |

---

## WebUI 与认证

1. 设置 `MISAKA_WEB_ENABLED=true` 与 `MISAKA_PUBLIC_BASE_URL=https://你的域名`。
2. 反向代理将同源请求转发至 `http://127.0.0.1:8080`（容器可配 `MISAKA_WEB_HOST=0.0.0.0`）。
3. **Telegram Mini App**：无需 OIDC，超管私聊发送 `/webui` 点击按钮即可打开，后端通过 Bot Token 校验官方 `initData` HMAC 签名。
4. **浏览器登录**：在 BotFather 配置回调地址 `https://你的域名/auth/callback` 并成对填写 `MISAKA_OIDC_CLIENT_ID` / `MISAKA_OIDC_CLIENT_SECRET`，后端采用 OIDC Authorization Code + PKCE 与 `HttpOnly / Secure / SameSite=Lax` 会话 Cookie。

---

## 架构与数据说明

- **统一 Action 层** (`src/actions.ts`)：Telegram、WebUI 与 AI 工具共用同一执行器，集中处理 Zod 严格输入校验、权限与范围检查、高危操作确认及脱敏回执。
- **数据持久化**：状态以独立 JSON 文件（`access.json`、`rss.json`、`relay.json` 等）保存在 `MISAKA_DATA_DIR`，使用全局异步锁与原子重命名写入；AI 会话、记忆、密钥库与群管语料保存在加密 `ai.sqlite` 中。同一数据目录仅支持单进程写入，请勿多实例共享。
- **轻量运行**：以 1 CPU / 256 MiB RAM 为轻量设计目标而非硬性限制——重型转码与修图通过独立子进程按需运行并在结束后回收原生内存，贴纸与重型任务采用 FIFO 队列串行保护峰值内存。
- **历史归档**：旧版 Python 实现完整保留在 `legacy/ptb/` 作为只读归档，不参与当前运行时；`npm run verify:archive` 校验归档完整性。`echo` 不再保留，`reminder` 待 grammY 支持 Bot API 10.4 Widgets 后规划。

---

## 开发与验证

```sh
npm run lint            # ESLint（后端、共享、前端、测试与脚本）
npm run typecheck       # TypeScript 类型检查（根目录 + webui）
npm test                # Vitest 单元测试与集成测试
npm run build           # 编译后端、沙箱清单与前端生产包
npm run verify:dist     # 校验构建产物与公开资源隔离
npm run verify:archive  # 校验 legacy/ptb 归档 SHA-256
npm run test:e2e        # Playwright 桌面/移动端 E2E（需先 build 并安装 Chromium）
```
