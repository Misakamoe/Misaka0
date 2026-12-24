<div align="center">

# 御坂ゼロ (Misaka0)

轻量、单进程的 Telegram Bot 与内置 AI Agent，自带同源 Web 管理后台（支持 Telegram Mini App 与浏览器 OIDC 登录）。

[![Release](https://img.shields.io/github/v/release/Misakamoe/Misaka0?style=flat-square&label=Release&labelColor=3d434c&color=62ad55&logo=github&logoColor=ffffff)](https://github.com/Misakamoe/Misaka0/releases)
[![Docker Hub](https://img.shields.io/badge/Docker%20Hub-misakamoe%2Fmisaka0-5f7386?style=flat-square&labelColor=3d434c&logo=docker&logoColor=ffffff)](https://hub.docker.com/r/misakamoe/misaka0)
[![grammY](https://img.shields.io/badge/Bot-grammY-d66c63?style=flat-square&labelColor=3d434c&logo=telegram&logoColor=ffffff)](https://grammy.dev/)
[![React](https://img.shields.io/badge/WebUI-React%20%2B%20Vite-a87b60?style=flat-square&labelColor=3d434c&logo=react&logoColor=ffffff)](https://react.dev/)
[![i18n](https://img.shields.io/badge/Languages-简%20%7C%20繁%20%7C%20EN%20%7C%20日本語-c99a49?style=flat-square&labelColor=3d434c)](#内置命令与模块)

[特性一览](#特性一览) · [快速部署](#快速部署推荐-docker) · [HTTPS 反代与登录](#https-反向代理与登录) · [AI 与扩展配置](#ai语音与扩展上手) · [功能模块](#内置命令与模块) · [环境变量](#环境变量参考) · [备份与排查](#备份迁移与常见问题)

</div>

---

## 特性一览

- **极简轻量部署**：官方 Docker 镜像内置 Node.js 24 与 `ffmpeg`，非 root + 只读文件系统运行，常态内存约 **50–60 MiB**，1 CPU / 256 MiB 机器即可流畅托管。
- **多协议 AI 与语音交互**：原生支持 **OpenAI Responses / Chat Completions**、**Anthropic Messages**、**Google Gemini** 与任意 HTTPS 中转站；支持思考等级、子预设调用（如专用生图模型）、纯 HTTP 联网搜索（默认 DuckDuckGo / Bing RSS，可选 Cloudflare Browser Run 渲染动态页/截图），以及语音转文字（STT）与语音回复（免密钥 Edge TTS / 预设模型 / 专用语音 API）。
- **13 个原生模块 + 远程沙箱与扩展**：内置 RSS、天气、汇率、贴纸转换、订阅转换、替身联系、群管理、GitHub 说说、命令别名、定时提醒、Emby 求片、以图搜图、自建域收件箱；支持 Fly Sprites / InstaBox / SSH 远程 Linux 沙箱、Skills 扩展、外部 MCP 客户端（HTTP / SSE / stdio）以及内置 **MCP Server**（`/mcp`）。
- **全端同源 WebUI + 加密备份**：响应式学园都市终端界面，适配桌面、移动端与 Telegram Mini App；支持一键导出/恢复口令加密全量备份包，迁移零门槛。
- **四语界面**：机器人回复与 WebUI 完整支持 **简体中文**、**繁体中文**、**English** 与 **日本語**。

---

## 快速部署（推荐 Docker）

只需准备 2 个文件，约 2 分钟即可跑起来。

### 第 1 步：创建 `.env`

新建一个空目录，在目录中创建 `.env`：

```env
# 必填：从 https://t.me/BotFather 获取 Bot Token
MISAKA_BOT_TOKEN=123456789:your-bot-token

# 必填：超级管理员的数字 ID（多个用英文逗号分隔，可从 https://t.me/userinfobot 获取）
MISAKA_ADMIN_IDS=123456789

# 可选：启用 Web 管理后台与 Telegram Mini App（需要 HTTPS 公网域名）
MISAKA_WEB_ENABLED=true
MISAKA_PUBLIC_BASE_URL=https://bot.example.com
```

> 仅需机器人本体（不开启 Web 后台）时，把后两行删掉或将 `MISAKA_WEB_ENABLED` 设为 `false` 即可；其余模块密钥均可在启动后于 WebUI 或 `/settings` 面板中配置。

### 第 2 步：创建 `docker-compose.yml`

在同一目录创建 `docker-compose.yml`（直接拉取 [Docker Hub 官方镜像](https://hub.docker.com/r/misakamoe/misaka0)）：

```yaml
services:
  misaka:
    image: misakamoe/misaka0:latest
    container_name: misaka0
    init: true
    restart: unless-stopped
    stop_grace_period: 20s
    pids_limit: 256
    read_only: true
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=64m
    env_file:
      - .env
    environment:
      TZ: Asia/Shanghai
      MISAKA_DATA_DIR: /app/data/misaka
      MISAKA_WEB_HOST: 0.0.0.0
      MISAKA_WEB_PORT: 8080
    ports:
      - "127.0.0.1:8080:8080"
    volumes:
      - core_data:/app/data/misaka

volumes:
  core_data:
```

### 第 3 步：启动、更新与验证

```sh
# 启动服务
docker compose up -d

# 查看启动日志（看到 application_ready 即就绪）
docker compose logs -f

# 日常升级到最新版本
docker compose pull && docker compose up -d
```

启动后，用管理员账号私聊你的机器人：
- 发送 `/help` 查看可用命令；
- 如已开启 WebUI 并配好 HTTPS 反代，直接发送 `/webui` 即可在 Telegram 内免配置打开管理后台。

<details>
<summary>从源码本地部署（Node.js 24 LTS）</summary>

需要 **Node.js 24 LTS**（`>=24 <25`）；如需 VP9 视频贴纸转 GIF 或音频转码，请同时安装系统 `ffmpeg`。

```sh
git clone https://github.com/Misakamoe/Misaka0.git
cd Misaka0
npm ci
cp .env.example .env   # 编辑并填写 MISAKA_BOT_TOKEN 与 MISAKA_ADMIN_IDS
npm run build
npm start
```

</details>

---

## HTTPS 反向代理与登录

Web 管理后台默认仅监听本机 `127.0.0.1:8080`，请通过 HTTPS 反向代理对外暴露（`MISAKA_PUBLIC_BASE_URL` 需与最终访问的 `https://域名` 完全一致，不带末尾斜杠或子路径）。

<details>
<summary>Caddy 反向代理示例（自动签发 HTTPS 证书）</summary>

```caddy
bot.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

</details>

<details>
<summary>Nginx 反向代理示例</summary>

```nginx
server {
    listen 443 ssl http2;
    server_name bot.example.com;

    # 允许上传加密全量备份文件（最大 48 MiB）
    client_max_body_size 50m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

</details>

### 两种登录方式

| 方式 | 适用场景 | 配置要求 |
| --- | --- | --- |
| **Telegram Mini App（推荐）** | Telegram 客户端内直接打开 | 只需设置 `MISAKA_WEB_ENABLED=true` 与 `MISAKA_PUBLIC_BASE_URL`，私聊发 `/webui` 即用，**无需配置 OIDC** |
| **浏览器 OIDC 登录（可选）** | 独立桌面/手机浏览器访问 | 在 [@BotFather](https://t.me/BotFather) 配置回调 `https://你的域名/auth/callback`，并在 `.env` 成对填写 `MISAKA_OIDC_CLIENT_ID` 与 `MISAKA_OIDC_CLIENT_SECRET` |

---

## AI、语音与扩展上手

打开 WebUI 的 **AI 管理** 即可图形化完成全部配置，无需手改配置文件：

1. **一键向导**：首次进入选择协议（OpenAI / Anthropic / Gemini / 中转站）、填写 Base URL、模型名与 API Key 即可启用，默认自动开启免费纯 HTTP 联网搜索。
2. **多供应商与模型预设**：
   - 支持多个供应商、自定义 HTTPS 中转地址、自定义请求头（最多 16 项，如 `HTTP-Referer` / `X-Title`）与一键连通性测试；
   - 预设支持**自动拉取模型列表**、设置思考等级（`low` / `medium` / `high` / `xhigh`），以及开启**可被其他预设调用**（例如绑定专用生图模型，让主对话 AI 自主生图并直接发送到聊天）。
3. **联网搜索与网页渲染**：
   - 默认零配置纯 HTTP 搜索（DuckDuckGo + Bing RSS 自动回退，无需 Chromium），也可按需切换 [SearXNG](https://github.com/searxng/searxng)、[Tavily](https://tavily.com/)、[Brave Search](https://brave.com/search/api/)、[Serper](https://serper.dev/)、[Exa](https://exa.ai/) 或 DeepSeek；
   - 可选配置 **Cloudflare Browser Run**，用于动态 SPA 网页正文抓取或网页截图。
4. **语音交互（STT / TTS）**：
   - **语音转文字（STT）**：支持绑定多模态模型预设或专用 OpenAI 兼容语音接口（`/audio/transcriptions`）；
   - **语音回复（TTS）**：支持免密钥 **Edge TTS**、音频模型预设或专用语音接口（`/audio/speech`），按需在收到语音时或始终以 Telegram 原生语音条回复。
5. **扩展能力**：
   - **远程 Linux 沙箱**：在 WebUI 配置 Fly Sprites、InstaBox 或 SSH（强制校验并钉扎主机指纹），供 AI 执行代码与处理文件；
   - **Skills 与外部 MCP**：支持通过 URL / Markdown / `.zip` 导入审核后的 Skills，以及接入 HTTP / SSE / stdio MCP 服务；
   - **内置 MCP Server（`/mcp`）**：在 WebUI **设置** 中可按需开启 Bearer Token 鉴权的只读 / 读写 MCP 端点，供外部客户端调用 Misaka0 能力。

---

## 内置命令与模块

### 常用命令

- **私聊 / 通用**：`/help`、`/ai`、`/weather`、`/rate`、`/rss`、`/remind`、`/subconv`、`/sauce`、`/emby`、`/settings`、`/cancel`（完整列表见 `/commands`）
- **超管私聊**：`/webui`（管理后台）、`/stats`（运行与资源状态）、`/mail`（邮件收件箱）、`/relay`（替身收件箱）、`/shuo`（说说发布）、`/addgroup`、`/listgroups`、`/alias`
- **群聊**（需先由超管在群内或后台授权）：`/ai`（或 `@机器人` / 回复触发）、`/mod`、`/report`、`/rss`、`/remind`、`/weather`、`/rate`、`/emby`、`/sauce`

### 13 个原生模块

| 模块 | 入口 | 说明 |
| --- | --- | --- |
| **RSS 订阅** (`rss`) | `/rss` · WebUI | 按私聊 / 群 / 话题独立订阅，支持静音、暂停、关键词包含/排除、多图富文本与跨对话一键复用 |
| **天气查询** (`weather`) | `/weather` · `/forecast` · WebUI | 实时天气与未来预报（和风天气 → OpenWeather → Open-Meteo 免密钥回退），私聊支持默认城市 |
| **汇率换算** (`rate`) | `/rate` · WebUI | 法币（ExchangeRate-API）与数字货币（CoinGecko）实时互换，支持四语币名 |
| **贴纸转换** (`sticker`) | 私聊发贴纸 · `/sticker` | 静态转 PNG/JPG/WebP，TGS/VP9 转 GIF 或首帧 PNG，发贴纸包链接导出整包 ZIP |
| **订阅转换** (`subconv`) | `/subconv` · WebUI | 适配 [Subconverter](https://github.com/tindy2013/subconverter)，支持 Clash / sing-box / Surge / Quantumult X / Loon / Surfboard |
| **替身联系** (`relay`) | `/relay` · `/contact` · WebUI | 访客经确认后通过机器人中转联系主人；主人回复消息即回信，普通私聊直接与 AI 对话 |
| **群管理** (`moderation`) | `/mod` · `/report` · WebUI | 按群开启：入群验证、关键词与域名反广告、成员举报 AI 审核、每日群摘要与服务消息自动清理 |
| **说说发布** (`shuo`) | `/shuo` · WebUI | 私聊撰写 Markdown/HTML 说说，预览确认后写入 GitHub 仓库的 [Butterfly](https://github.com/jerryc127/hexo-theme-butterfly) 说说 JSON |
| **命令别名** (`alias`) | `/alias` · WebUI | 自定义多语言斜杠命令别名（内置 `/帮助`、`/幫助`、`/ヘルプ` 等） |
| **定时提醒** (`remind`) | `/remind` · WebUI | 零 Token 消耗的定时提醒（单次 / 每日 / 每周 / 间隔），支持私聊、群与话题独立触发 |
| **Emby 媒体库** (`emby`) | `/emby` · WebUI | 对接自建 Emby / 求片门户，支持影视搜索、推荐、缺集查询、封面发送与求片提交 |
| **以图搜图** (`sauce`) | `/sauce` · WebUI | 聚合 trace.moe（番剧截图）、SauceNAO（插画）与 IQDB（图站）以图搜源 |
| **邮件收件箱** (`mail`) | `/mail` · WebUI | 管理自有域名的永久/临时邮箱、验证码自动提取与 Telegram 通知；收件需配合 [Cloudflare Email Worker](cloudflare/mail-worker/README.md) |

---

## 环境变量参考

除标准 `TZ` 时区变量外，程序仅读取 `MISAKA_` 前缀变量，修改 `.env` 后需重启服务生效。

### 必填与核心配置

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `MISAKA_BOT_TOKEN` | Telegram Bot Token | **必填** |
| `MISAKA_ADMIN_IDS` | 超级管理员 Telegram 数字 ID，英文逗号分隔 | **必填** |
| `MISAKA_DATA_DIR` | 状态 JSON、加密 SQLite 与密钥存放目录 | `data/misaka` |
| `MISAKA_WEB_ENABLED` | 是否启用 Web 管理后台与 Mini App | `false` |
| `MISAKA_PUBLIC_BASE_URL` | 启用 Web 时**必填**，公网 HTTPS 根地址（如 `https://bot.example.com`） | — |
| `MISAKA_WEB_HOST` / `MISAKA_WEB_PORT` | HTTP 监听地址与端口（Docker 内用 `0.0.0.0`） | `127.0.0.1` / `8080` |
| `MISAKA_OIDC_CLIENT_ID` / `MISAKA_OIDC_CLIENT_SECRET` | 浏览器 OIDC 登录凭据（须成对填写；仅用 Mini App 时留空） | — |
| `MISAKA_AI_MASTER_KEY` | 64 位十六进制加密主密钥；留空时首次启动自动生成于数据目录 | 自动生成 |

<details>
<summary>可选模块密钥与 AI 环境变量（多数亦可直接在 WebUI / <code>/settings</code> 中配置）</summary>

| 变量名 | 关联服务 | 说明 |
| --- | --- | --- |
| `MISAKA_QWEATHER_API_KEY` / `MISAKA_QWEATHER_API_HOST` | [和风天气](https://dev.qweather.com/) | 天气主数据源密钥与专属域名（仅填 `*.qweatherapi.com`） |
| `MISAKA_OPENWEATHER_API_KEY` | [OpenWeather](https://openweathermap.org/) | 备用天气数据源密钥 |
| `MISAKA_OPEN_METEO_ENABLED` | [Open-Meteo](https://open-meteo.com/) | 免密钥备用天气源（默认 `true`，商用场景请设为 `false`） |
| `MISAKA_EXCHANGE_RATE_API_KEY` | [ExchangeRate-API](https://www.exchangerate-api.com/) | 法币汇率数据源密钥 |
| `MISAKA_COINGECKO_API_KEY` | [CoinGecko](https://www.coingecko.com/) | 数字货币 Demo API Key（可选，用于提升限额） |
| `MISAKA_SAUCENAO_API_KEY` / `MISAKA_TRACEMOE_API_KEY` | SauceNAO / trace.moe | 以图搜图引擎密钥 |
| `MISAKA_EMBY_PASSWORD` | Emby 求片门户 | Emby 登录密码 |
| `MISAKA_SHUO_GITHUB_TOKEN` | GitHub | 说说发布专用 Fine-grained PAT（仅需目标仓库 Contents 读写权限） |
| `MISAKA_MAIL_WEBHOOK_SECRET` | 邮件收件箱 | 邮箱入站 Webhook 签名密钥（亦可直接在面板生成） |
| `MISAKA_AI_SECRET_*` | AI 供应商 | 环境变量引用形式密钥（如 `MISAKA_AI_SECRET_OPENAI` 对应 `env:OPENAI`） |
| `MISAKA_AI_REDACT_SECRETS` | AI 隐私脱敏 | 是否在发送给模型前自动脱敏常见密钥格式（默认 `false`） |

</details>

<details>
<summary>运行调优参数</summary>

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `TZ` | Bot、定时提醒与自动化任务默认时区（IANA 时区名） | `Asia/Shanghai` |
| `MISAKA_LOG_LEVEL` | 日志级别（`TRACE` / `DEBUG` / `INFO` / `WARN` / `ERROR` / `FATAL` / `SILENT`） | `INFO` |
| `MISAKA_POLLING_TIMEOUT` | Telegram 长轮询超时（秒，1–50） | `30` |
| `MISAKA_REQUEST_TIMEOUT` | API 请求超时（秒，须大于轮询超时，最大 300） | `60` |
| `MISAKA_DROP_PENDING_UPDATES` | 启动时是否丢弃离线期间积压消息 | `false` |

</details>

---

## 备份、迁移与常见问题

- **推荐备份方式（WebUI 一键加密备份）**：在 WebUI **设置 → 备份与恢复** 中输入口令即可导出单个 `.misaka-backup` 加密归档（包含所有配置、模块数据、AI 密钥库、记忆、自动化任务及可选对话与邮件），新机器启动后直接导入恢复即可无痛迁移，恢复前会自动在数据目录生成 `.pre-restore-*` 快照。
- **卷级备份**：所有持久化文件（JSON 配置、`ai.sqlite`、`mail.sqlite` 与自动生成的 `ai-master.key`）均存放在 `MISAKA_DATA_DIR`（Compose 中为 `core_data` 卷）。迁移整个卷时请保留原 `ai-master.key`，并**切勿让多个实例同时挂载同一数据目录**。
- **常见问题**：
  - **打开 WebUI 提示来源无效（`INVALID_ORIGIN`）**：检查 `MISAKA_PUBLIC_BASE_URL` 是否与浏览器地址栏的 `https://域名` 完全一致，且反代已正确透传 `Host` 请求头。
  - **上传备份恢复时反代返回 413**：在 Nginx 中添加 `client_max_body_size 50m;`。
  - **SSH 沙箱提示未钉扎主机指纹**：先在 WebUI 沙箱配置页点击**测试连接**获取并保存服务器 `SHA256:...` 主机指纹后再启用。
  - **配置邮箱收件**：需已开启 WebUI 公网 HTTPS，按 [Cloudflare Email Worker 部署指南](cloudflare/mail-worker/README.md) 几步即可接入。

---

<div align="center">

Powered by [Node.js](https://nodejs.org/) · [grammY](https://grammy.dev/) · [Fastify](https://fastify.dev/) · [React](https://react.dev/) · [Vite](https://vite.dev/) · [Zod](https://zod.dev/) · [Sharp](https://sharp.pixelplumbing.com/)

</div>
