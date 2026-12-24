# Misaka0 Cloudflare Email Worker

[← 返回 Misaka0 主文档](../../README.md)

轻量级 Cloudflare Email Worker，用于在 Cloudflare 边缘接收自定义域名邮件、通过 `postal-mime` 解析正文与附件元信息（**不转发附件二进制**，省流量且安全），并以 HMAC-SHA256 签名实时推送至 Misaka0 的 `/webhooks/mail/inbound` 接口（仅收件，不发件）。

---

## 部署前准备

1. **已开启 Misaka0 WebUI 公网 HTTPS**：你的 Misaka0 实例可通过 `https://<你的域名>` 正常访问。
2. **自有域名已托管在 Cloudflare**：并在域名后台开启了 **Email Routing**（按 Cloudflare 提示完成 MX / TXT 记录配置）。

---

## 快速部署（推荐：Cloudflare 网页直连 Git，免装 CLI）

全程在浏览器内完成，只需填写 **2 个 Secret**：

### 第 1 步：在 Misaka0 获取 Webhook 地址与密钥

打开 Telegram `/settings` → 模块配置 → **邮箱**（或 WebUI → 模块管理 → **邮件收件箱** → 配置）：

1. 开启邮箱模块，填写你的收件域名（如 `example.com`）并保存；
2. 点击**随机生成密钥**并复制（作为 `MISAKA_MAIL_WEBHOOK_SECRET`）；
3. 复制页面显示的 **Webhook 地址**（形如 `https://<你的WebUI域名>/webhooks/mail/inbound`，作为 `MISAKA_MAIL_WEBHOOK_URL`）。

### 第 2 步：在 Cloudflare 导入本目录部署

1. 打开 Cloudflare Dashboard → **Workers & Pages** → **Create** → **Import a repository**，关联本项目仓库；
2. 展开 **Build configuration** 并按如下填写：
   - **Root directory**：`cloudflare/mail-worker`
   - **Build command**：留空（Cloudflare 会自动执行 `npm install`）
   - **Deploy command**：`npx wrangler deploy`
3. 点击 **Save and Deploy** 等待部署完成（Worker 名称默认为 `misaka-mail-inbound`）。

### 第 3 步：配置 2 个 Secret 环境变量

进入刚创建的 Worker → **Settings** → **Variables and Secrets** → **Add**，添加以下两项（**类型务必选择 Secret / 密钥**，否则后续 `wrangler deploy` 会覆盖普通变量）：

| 变量名 | 类型 | 填写内容 |
| --- | --- | --- |
| `MISAKA_MAIL_WEBHOOK_URL` | **Secret** | 第 1 步复制的 `https://<你的WebUI域名>/webhooks/mail/inbound` |
| `MISAKA_MAIL_WEBHOOK_SECRET` | **Secret** | 第 1 步生成的 Webhook 密钥 |

> **小建议**：在 Worker 的 **Settings → Builds → Build watch paths → Include paths** 填入 `cloudflare/mail-worker/**`，这样主仓库更新其他代码时不会重复触发 Worker 构建。

### 第 4 步：绑定 Cloudflare Email Routing

1. 打开 Cloudflare Dashboard → 选择你的收件域名 → **Email** → **Email Routing** → **Routing rules**；
2. 启用 **Catch-all address**，Action 选择 **Send to a Worker** → 选择 **`misaka-mail-inbound`** 并保存。
   *(如果不想接收全域名邮件，也可以不开启 Catch-all，改为为指定地址单独创建 Custom address 规则指向该 Worker。)*

---

## 验证收件

1. 在 Misaka0 的 WebUI 或 `/mail` 中创建一个邮箱地址（例如 `test@example.com`）；
2. 用任意外部邮箱向该地址发送一封测试邮件；
3. 几秒后在 Telegram（若已开启通知）或 WebUI 收件箱中即可看到新邮件及自动提取的验证码。

---

<details>
<summary>备选方式：本地 Wrangler CLI 部署</summary>

```sh
cd cloudflare/mail-worker
npm install
npx wrangler secret put MISAKA_MAIL_WEBHOOK_URL
npx wrangler secret put MISAKA_MAIL_WEBHOOK_SECRET
npm run deploy
```

</details>

---

## 限制说明与常见问题

- **内容裁剪与附件处理**：单封邮件纯文本最多保留 180,000 字符、HTML 最多保留 350,000 字符；附件仅保留最多 32 个文件名/MIME/大小元信息，不会存储或转发附件二进制内容。
- **Worker 日志报错 `HTTP 401` / `AUTH_INVALID`**：`MISAKA_MAIL_WEBHOOK_SECRET` 与 Misaka0 中保存的密钥不一致（或误建成了普通文本变量导致部署时被清空），请确保两侧密钥一致且 Cloudflare 端类型为 **Secret**。
- **Worker 日志报错 `HTTP 404` / `503`**：检查 `MISAKA_MAIL_WEBHOOK_URL` 路径是否为 `/webhooks/mail/inbound`，以及 Misaka0 已开启 `MISAKA_WEB_ENABLED=true` 且邮箱模块处于启用状态。
- **发邮件后完全没有投递记录**：在 Cloudflare 域名的 **Email Routing → Overview** 检查 MX 记录是否已生效，并确认 Catch-all（或对应地址规则）已指向 `misaka-mail-inbound`。
