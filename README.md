<div align="center">

# 御坂ゼロ (Misaka0)

轻量、单进程的 Telegram Bot 与内置 AI Agent，附带现代同源 Web 管理后台（支持 Telegram Mini App 与浏览器 OIDC 登录）。

[![Release](https://img.shields.io/github/v/release/Misakamoe/Misaka0?style=flat-square&label=Release&labelColor=3d434c&color=62ad55&logo=github&logoColor=ffffff)](https://github.com/Misakamoe/Misaka0/releases)
[![Docker Hub](https://img.shields.io/badge/Docker%20Hub-misakamoe%2Fmisaka0-5f7386?style=flat-square&labelColor=3d434c&logo=docker&logoColor=ffffff)](https://hub.docker.com/r/misakamoe/misaka0)
[![grammY](https://img.shields.io/badge/Bot-grammY-d66c63?style=flat-square&labelColor=3d434c&logo=telegram&logoColor=ffffff)](https://grammy.dev/)
[![React](https://img.shields.io/badge/WebUI-React%20%2B%20Vite-a87b60?style=flat-square&labelColor=3d434c&logo=react&logoColor=ffffff)](https://react.dev/)
[![i18n](https://img.shields.io/badge/Languages-简%20%7C%20繁%20%7C%20EN%20%7C%20日本語-c99a49?style=flat-square&labelColor=3d434c)](#内置功能与模块)

</div>

---

## 特性一览

- **开箱即用的轻量部署**：官方 Docker 镜像内置 Node.js 24 与 `ffmpeg`，以非 root、只读根目录安全运行，常态内存约 **50–60 MiB**，轻松运行在 1 CPU / 256 MiB 轻量实例上。
- **一站式 AI 控制面板**：支持 **OpenAI Responses / Chat Completions**、**Anthropic Messages**、**Google Gemini** 四大协议与任意 HTTPS 中转站；支持自定义请求头、一键测试连接、自动拉取可用模型、可选思考等级、免配置纯 HTTP 联网搜索（DuckDuckGo / Bing RSS，零 Chromium），以及配置可被对话 AI 调用的专用生图/工具模型预设。
- **13 个原生内置模块 + 远程沙箱**：RSS 订阅（含关键词过滤与跨群一键复用）、天气、汇率、贴纸转换与整包下载、订阅链接转换、替身联系、群管理（反广告/入群验证/AI 举报/每日摘要）、GitHub 说说发布、多语言命令别名、定时提醒、Emby 媒体库搜索与求片、以图搜图（SauceNAO / trace.moe / IQDB）、邮件收件箱，以及可选的 Fly Sprites / InstaBox / SSH 远程 Linux 沙箱与 Skills / MCP 扩展。
- **全端同源 WebUI**：学园都市深色终端界面，支持桌面、移动端与 Telegram Mini App 自适应，内置 SVG 资源监控图表，所有可配置模块均可在面板直接管理。
- **四语界面**：机器人回复与 WebUI 完整支持 **简体中文**、**繁体中文**、**English** 与 **日本語**。

---

## 快速部署（推荐 Docker）

### 1. 准备配置

新建部署目录并创建 `.env`：

```env
# 必填：从 https://t.me/BotFather 获取 Bot Token
MISAKA_BOT_TOKEN=123456789:your-bot-token

# 必填：管理员数字 ID，多个用英文逗号分隔：https://t.me/userinfobot
MISAKA_ADMIN_IDS=123456789

# 可选：Web 管理后台需 HTTPS，参见 https://core.telegram.org/bots/webapps
MISAKA_WEB_ENABLED=true
MISAKA_PUBLIC_BASE_URL=https://bot.example.com
```

创建 `docker-compose.yml`（直接拉取 [Docker Hub 镜像](https://hub.docker.com/r/misakamoe/misaka0)）：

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

### 2. 启动与升级

```sh
# 首次启动
docker compose up -d

# 查看日志
docker compose logs -f

# 更新镜像
docker compose pull && docker compose up -d
```

> **源码部署**：如需从源码本地运行，请安装 [Node.js 24 LTS](https://nodejs.org/)（以及可选的 [FFmpeg](https://ffmpeg.org/) 用于 VP9 视频贴纸转 GIF），克隆仓库后执行：
> ```sh
> npm ci && cp .env.example .env && npm run build && npm start
> ```

---

## Web 管理后台与 HTTPS 反向代理

管理后台默认仅监听本机 `127.0.0.1:8080`，请通过 HTTPS 反向代理暴露至公网：

<details>
<summary>Caddy 反向代理示例</summary>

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

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

</details>

### 登录方式

- **Telegram Mini App（推荐，免配置 OIDC）**：开启 `MISAKA_WEB_ENABLED=true` 并填写 `MISAKA_PUBLIC_BASE_URL` 后，超管私聊机器人发送 `/webui` 即可直接打开管理后台。
- **浏览器登录（可选）**：在 [@BotFather](https://t.me/BotFather) 配置登录回调 `https://你的域名/auth/callback`，并成对填写 `MISAKA_OIDC_CLIENT_ID` 与 `MISAKA_OIDC_CLIENT_SECRET`。

---

## 环境变量说明

除标准 `TZ` 时区变量外，程序仅读取 `MISAKA_` 前缀变量，修改后需重启容器生效。

### 基础必填

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `MISAKA_BOT_TOKEN` | Telegram Bot Token | **必填** |
| `MISAKA_ADMIN_IDS` | 超级管理员 Telegram 数字 ID，逗号分隔 | **必填** |
| `MISAKA_DATA_DIR` | JSON 状态与加密 SQLite 数据目录 | `data/misaka` |

### Web 后台与认证

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `MISAKA_WEB_ENABLED` | 是否启用 Web 管理后台 | `false` |
| `MISAKA_PUBLIC_BASE_URL` | 开启 Web 时**必填**，公网 HTTPS 地址（如 `https://bot.example.com`） | — |
| `MISAKA_WEB_HOST` / `MISAKA_WEB_PORT` | HTTP 监听地址与端口 | `127.0.0.1` / `8080` |
| `MISAKA_OIDC_CLIENT_ID` / `MISAKA_OIDC_CLIENT_SECRET` | 浏览器 OIDC 登录凭据（成对配置；仅用 Mini App 时留空） | — |
| `MISAKA_AI_MASTER_KEY` | 64 位十六进制加密主密钥；留空时首次启动自动生成并保存于数据目录 | 自动生成 |

### 可选模块扩展密钥

| 变量名 | 关联服务 | 说明 |
| --- | --- | --- |
| `MISAKA_QWEATHER_API_KEY` / `MISAKA_QWEATHER_API_HOST` | [和风天气](https://dev.qweather.com/) | 天气主数据源密钥与专属域名（`*.qweatherapi.com`） |
| `MISAKA_OPENWEATHER_API_KEY` | [OpenWeather](https://openweathermap.org/) | 备用天气数据源 |
| `MISAKA_OPEN_METEO_ENABLED` | [Open-Meteo](https://open-meteo.com/) | 免密钥备用天气源（默认 `true`，开箱即用） |
| `MISAKA_EXCHANGE_RATE_API_KEY` | [ExchangeRate-API](https://www.exchangerate-api.com/) | 法币汇率数据源 |
| `MISAKA_COINGECKO_API_KEY` | [CoinGecko](https://www.coingecko.com/) | 可选数字货币 Demo API Key（提升限额） |
| `MISAKA_SAUCENAO_API_KEY` / `MISAKA_TRACEMOE_API_KEY` | SauceNAO / trace.moe | 以图搜图引擎密钥（亦可在 WebUI / `/settings` 配置） |
| `MISAKA_EMBY_PASSWORD` | Emby 求片服务 | Emby 登录密码（亦可在 WebUI / `/settings` 配置） |
| `MISAKA_SHUO_GITHUB_TOKEN` | GitHub | 说说发布专用 Token（建议仅授予目标仓库 Contents 读写权限） |
| `MISAKA_AI_SECRET_OPENAI` / `ANTHROPIC` / `GOOGLE` / `DEEPSEEK` | AI 供应商 | 可选环境变量引用形式的 AI 密钥（`env:OPENAI` 等） |
| `MISAKA_AI_REDACT_SECRETS` | AI 隐私脱敏 | 是否在 AI 工具输出中自动脱敏常见密钥格式（默认 `false`；建议在共享或不完全可信的群聊场景开启） |

### 运行调优

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `MISAKA_LOG_LEVEL` | 日志级别（`TRACE` / `DEBUG` / `INFO` / `WARN` / `ERROR` / `FATAL` / `SILENT`） | `INFO` |
| `MISAKA_POLLING_TIMEOUT` | Telegram 长轮询超时（秒，1–50） | `30` |
| `MISAKA_REQUEST_TIMEOUT` | API 请求超时（秒，须大于轮询超时，最大 300） | `60` |
| `MISAKA_DROP_PENDING_UPDATES` | 启动时是否丢弃离线期间积压消息 | `false` |
| `TZ` | Bot 与定时任务默认时区（IANA 时区名） | `Asia/Shanghai` |

---

## AI 配置上手

打开 WebUI 的 **AI 管理** 页面即可完成全部配置，无需修改配置文件：

1. **快速向导**：首次使用填写协议、Base URL（支持官方地址或中转站）、模型与 API Key 即可一键启用，自动开启免配置联网搜索并预勾选常用工具。
2. **供应商管理**：支持配置多个供应商、自定义 HTTPS 中转地址与最多 16 条自定义请求头（如 `HTTP-Referer`、`X-Title`），支持一键测试连接。
3. **模型预设**：支持点击 **获取模型** 自动拉取供应商可用模型列表、设置可选思考等级（`low` / `medium` / `high` / `xhigh`）、以及勾选 **允许被其他 AI 预设调用**（例如配置专用生图模型预设，让对话 AI 自主调用并直接将生成的图片发到聊天中）。
4. **联网搜索**：默认使用免配置、免费的纯 HTTP 搜索（DuckDuckGo + Bing Search RSS 自动降级，无需浏览器）；也可按需切换自建 [SearXNG](https://github.com/searxng/searxng)、[Tavily](https://tavily.com/)、[Brave Search](https://brave.com/search/api/)、[Serper](https://serper.dev/)、[Exa](https://exa.ai/) 或 DeepSeek。
5. **会话上下文**：单会话默认按当前模型输入预算自动滚动窗口，长期聊天无需频繁手动新开会话。

---

## 内置功能与模块

### 常用命令

- **私聊 / 通用**：`/help`、`/ai`、`/weather`、`/rate`、`/rss`、`/subconv`、`/settings`、`/cancel`（完整列表见 `/commands`）
- **超管私聊**：`/webui`（管理后台）、`/stats`（运行与资源状态）、`/relay`（替身收件箱）、`/shuo`（说说发布）、`/addgroup`、`/listgroups`、`/alias`
- **群聊**（需先由超管发送 `/addgroup` 授权）：`/ai`（或 @提及 / 回复触发）、`/mod`、`/report`、`/rss`、`/weather`、`/rate`

### 13 个原生模块

| 模块 | 入口 | 说明与相关项目 |
| --- | --- | --- |
| **RSS 订阅** (`rss`) | `/rss` & WebUI | 按私聊/群/话题独立订阅，支持静音、暂停、关键词包含/排除、多图富文本与**跨对话一键复用已有订阅** |
| **天气查询** (`weather`) | `/weather`、`/forecast` & WebUI | 实时天气与未来预报（[和风天气](https://dev.qweather.com/) → [OpenWeather](https://openweathermap.org/) → [Open-Meteo](https://open-meteo.com/)），私聊支持默认城市 |
| **汇率换算** (`rate`) | `/rate` | 法币（[ExchangeRate-API](https://www.exchangerate-api.com/)）与数字货币（[CoinGecko](https://www.coingecko.com/)）实时互换，支持四语币名 |
| **贴纸转换** (`sticker`) | 私聊直接发贴纸 / `/sticker` | 静态转 PNG/JPG/WebP，TGS/VP9 转 GIF 或首帧 PNG，发贴纸包链接下载整包 ZIP；自动队列防内存溢出 |
| **订阅转换** (`subconv`) | `/subconv` & WebUI | 适配 [Subconverter](https://github.com/tindy2013/subconverter) 后端，支持 Clash / sing-box / Surge / Quantumult X / Loon / Surfboard 链接生成 |
| **替身联系** (`relay`) | `/relay`、`/contact` & WebUI | 访客经同意后通过机器人中转联系主人；主人回复访客消息即回信，普通私聊直接与 AI 对话 |
| **群管理** (`moderation`) | `/mod`、`/report` & WebUI | 按群开启：入群验证、关键词与域名反广告、成员举报 AI 审核、每日群摘要与服务消息自动清理 |
| **说说发布** (`shuo`) | `/shuo` & WebUI | 私聊撰写 Markdown/HTML 说说，预览确认后写入 GitHub 仓库的 [Hexo Theme Butterfly](https://github.com/jerryc127/hexo-theme-butterfly) 说说 JSON |
| **命令别名** (`alias`) | `/alias` & WebUI | 自定义多语言斜杠命令别名（内置 `/帮助`、`/幫助`、`/ヘルプ` 等） |
| **定时提醒** (`remind`) | `/remind` & WebUI | 零 Token 消耗的定时提醒（单次 / 每日 / 每周 / 间隔），支持私聊、群与话题独立触发 |
| **Emby 媒体库** (`emby`) | `/emby` & WebUI | 对接自建 Emby / 求片门户，支持影视搜索、推荐、缺集查询、封面发送与求片提交 |
| **以图搜图** (`sauce`) | `/sauce` & WebUI | 聚合 trace.moe（番剧截图）、SauceNAO（插画）与 IQDB（图站）以图搜源 |
| **邮件收件箱** (`mail`) | WebUI | 管理收件域、邮箱、通知和邮件；支持临时邮箱、验证码提取及 webhook 接入 |

---

## 运维与常见问题

- **数据备份**：所有持久化状态（JSON 文件、`ai.sqlite`、`mail.sqlite` 与自动生成的 `ai-master.key`）均存放在 `MISAKA_DATA_DIR`。Compose 示例统一使用 `core_data` 卷；定期备份该卷即可完整迁移。请勿让多个实例同时挂载同一数据目录。
---

<div align="center">

Powered by [Node.js](https://nodejs.org/) · [grammY](https://grammy.dev/) · [Fastify](https://fastify.dev/) · [React](https://react.dev/) · [Vite](https://vite.dev/) · [Zod](https://zod.dev/) · [Sharp](https://sharp.pixelplumbing.com/)

</div>
