# Misaka0 Cloudflare Email Worker

轻量级 Cloudflare Email Worker，在 Cloudflare 边缘用 `postal-mime` 解析邮件（丢弃大附件二进制，只保留正文与附件元信息），通过 HMAC-SHA256 签名推送到 Misaka0 的 `/webhooks/mail/inbound` 接口（仅收件）。

## 部署步骤（推荐：Cloudflare 网页单目录直连 Git 部署）

无需本地安装 `wrangler` 或执行命令，只需在网页填 2 个变量：

1. **在 Misaka0 获取 Webhook 地址与密钥**
   - 在 Telegram `/settings` → 模块配置 → **邮箱**（或 WebUI → 模块管理 → 邮箱 → 配置）中：
     - 启用邮箱模块并填写你的收件域名（例如 `example.com`）
     - 点击 **随机生成密钥** 并复制（这就是 `MISAKA_MAIL_WEBHOOK_SECRET`）
     - 复制 **Webhook 地址**（形如 `https://<你的WebUI域名>/webhooks/mail/inbound`，这就是 `MISAKA_MAIL_WEBHOOK_URL`）

2. **在 Cloudflare Dashboard 关联本目录部署**
   - 打开 Cloudflare Dashboard → **Workers & Pages** → **Create** → **Import a repository**（关联 GitHub 仓库）
   - 展开 **Build configuration**：
     - **Root directory**：填 `cloudflare/mail-worker`
     - **Build command**：留空（Cloudflare 会自动执行 `npm install`）
     - **Deploy command**：`npx wrangler deploy`
   - 点击 **Save and Deploy** 完成部署

3. **填写 2 个环境变量（均选 Secret / 密钥）**
   - 进入刚部署好的 Worker → **Settings** → **Variables and Secrets** → **Add**：
     - `MISAKA_MAIL_WEBHOOK_URL`（类型选 **Secret / 密钥**，避免被 `wrangler deploy` 覆盖）：填入第 1 步复制的 Webhook 地址
     - `MISAKA_MAIL_WEBHOOK_SECRET`（类型选 **Secret / 密钥**）：填入第 1 步生成的 Webhook 密钥
   - 保存生效
   - 可选：在 **Settings → Builds → Build watch paths → Include paths** 填入 `cloudflare/mail-worker/**`，避免修改主项目代码时重复触发 Worker 构建

4. **绑定 Cloudflare Email Routing**
   - 打开 Cloudflare Dashboard → 选择你的收件根域名 → **Email** → **Email Routing** → **Routing rules**
   - 启用 **Catch-all address**，Action 选择 **Send to a Worker** → 选择 `misaka-mail-inbound`

---

### 可选：本地 CLI 部署

如果你更习惯命令行部署：

```bash
cd cloudflare/mail-worker
npm install
npx wrangler secret put MISAKA_MAIL_WEBHOOK_URL
npx wrangler secret put MISAKA_MAIL_WEBHOOK_SECRET
npm run deploy
```
