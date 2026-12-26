# AGENTS.md

Repository guidance for coding agents working on **御坂ゼロ (Misaka0)**.
See `README.md` for deployment, environment variables, and user-facing documentation.

## Stack & Layout

- **Runtime**: Node.js 24 LTS (`>=24 <25`), strict TypeScript ESM (`NodeNext`, explicit `.js` relative imports in backend/shared code), grammY (`@grammyjs/runner`, `@grammyjs/auto-retry`), Fastify 5, built-in `node:sqlite`. Single process, single bot.
- **Workspaces**: Root npm workspace + `webui/` (React 19 + Vite 8), managed by root `package-lock.json`. Install with `npm ci`.
- **Directories**:
  - `src/` — Backend runtime:
    - `actions.ts` — Unified Action executor (Zod validation, auth, confirmation tokens, timeouts, MCP/AI tool discovery, `APP_VERSION`).
    - `app.ts`, `config.ts`, `configuration.ts`, `access.ts`, `storage.ts`, `backup.ts`, `backup-webdav.ts`, `guest-retention.ts`, `migrations.ts`, `migrate-cli.ts`, `network.ts`, `resources.ts`, `system-metrics.ts`, `log-buffer.ts` — Lifecycle, startup config, versioned JSON persistence, encrypted full backup/restore & WebDAV sync (`fast-xml-parser`), 7-day guest inactivity retention & purge, centralized schema migration & legacy field pruning, SSRF-safe networking, hardware sizing, diagnostics.
    - `ai/` — AI service (`service.ts`), encrypted SQLite store (`store.ts`, `vault.ts`), OpenAI Responses & Chat Completions / Anthropic Messages / Google Gemini protocols (`protocol-*.ts`, `providers.ts`), web search & fetch + optional Cloudflare Browser Run (`retrieval.ts`, `defuddle-worker.ts`), STT/TTS speech with `remark` AST text cleanup (`speech.ts`), file/media validation & extraction (`artifacts.ts`, `file-formats.ts` with `mime`/`file-type`, `file-extract.ts` with `fflate`/`htmlparser2`/`iconv-lite`, `media-cache.ts`), secret redaction (`redaction.ts`), skills & HTTP/SSE/stdio MCP extensions (`extensions.ts`, `skills.ts`, `skill-import.ts`, `mcp*.ts` using `z.fromJSONSchema`), automations (`automation*.ts` with `croner`), moderation AI (`moderation*.ts`).
    - `modules/` — **13** native modules registered explicitly in `src/modules/index.ts` (`alias`, `rss`, `rate`, `weather` with lazy `pinyin-pro`, `sticker` with lazy `fflate` streaming ZIP, `subconv`, `relay`, `moderation`, `shuo`, `remind`, `emby`, `sauce`, `mail`) plus remote Linux sandbox (`sandbox.ts`, `sandbox-ssh.ts` for Fly Sprites / InstaBox / SSH).
    - `telegram/` — grammY adapters, native RichText & Markdown-to-RichText rendering (`rich.ts`, `ai-rich.ts`), streaming drafts, interactive panels (`panels.ts`, `aiconfig.ts`, `module-config.ts`).
    - `web/` — Fastify server (`server.ts`), Telegram Mini App + optional OIDC auth (`auth.ts`, supporting both admin and guest sessions), HTTP API routes (`routes.ts`, with strict admin vs. `/api/me/*` self-scoped boundaries), and bearer-token MCP server (`mcp-server.ts` at `/mcp`).
  - `shared/` — Shared Zod v4 schemas (`shared/schemas/`), timezone & `croner`-backed scheduling utilities (`shared/time.ts`), and 4-language i18n bundles (`shared/locales/{zh-CN,zh-TW,en,ja}/{common,bot,web}.json`).
  - `webui/` — Same-origin Academy City terminal WebUI (`webui/src/`, including guest self-service views in `GuestPages.tsx`).
  - `cloudflare/mail-worker/` — Companion Cloudflare Email Worker for inbound mail webhooks.
  - `scripts/` — Compiled entry and bundle isolation verifier (`verify-dist.mjs`).
  - `tests/` — Vitest unit and integration suite.

## Architecture & Invariants

- **Single Trust Boundary (`src/actions.ts`)**: Route Telegram, HTTP, MCP, and AI tool calls through `ActionExecutor`. Only trusted adapters construct `InvocationContext`; never accept actor ID, roles, invocation source, or approval state from user or model input.
- **Strict Contracts & Lean Eager Imports**:
  - Validate Action inputs/outputs and persisted documents with `z.strictObject(...)` in `shared/schemas/`. Note that Zod v4 `.max(N)` counts Unicode code points; keep explicit `.refine(v => v.length <= N)` where UTF-16 code-unit bounds are required.
  - Keep business logic decoupled from grammY `Context` and Fastify `Request`.
  - Respect lazy-loading boundaries enforced by `tests/import-boundaries.test.ts`: `src/modules/index.ts` and `src/actions.ts` must not eagerly import heavy module implementations (`alias`, `rss`, `rate`, `weather`, `sticker`, `subconv`, `shuo`); `src/app.ts` must not eagerly import optional runtime dependencies (`fastify`, `openid-client`, `sharp`, `@lottiefiles/*`, `fflate`, `decimal.js`, `cldr-core`, `fast-xml-parser`, `htmlparser2`, `linkify-it`, `tlds`, `pinyin-pro`, `file-type`, `iconv-lite`, `unified`, `remark-parse`, `remark-gfm`, `mdast-util-to-string`) or lazy adapters (`src/modules/weather-pinyin.ts`, etc.); `src/web/auth.ts` must not eagerly import `openid-client`.
- **Explicit Module Registration & Centralized Migrations**:
  - Register native modules explicitly in `src/modules/index.ts` with metadata in `src/modules/metadata.ts`. Do not add legacy re-export shims.
  - Keep all backwards-compatibility transforms and obsolete-field pruning centralized in `src/migrations.ts` (automatically executed on startup in `src/index.ts`, also runnable via `npm run migrate` / `dist/src/migrate-cli.js`, and reused during backup restore). Do not scatter legacy schema shims in `shared/schemas/` or business modules.
- **Scope, Permissions & Revisions**: Scope personal defaults to the authenticated user, derive forum topic scope via `messageTopicId` (`is_topic_message`), respect group allowlisting, and guard sensitive/destructive mutations with confirmation tokens and optimistic `revision` checks.
- **AI, Retrieval & Execution**:
  - Support native OpenAI Responses/Chat Completions, Anthropic Messages, and Google Gemini protocols plus custom HTTPS relays and headers.
  - Keep default web search pure HTTP (DuckDuckGo / Bing RSS fallback) with zero local Chromium/browser runtime dependency; optional JS rendering uses remote Cloudflare Browser Run.
  - Keep AI vault credentials, module secrets, and backup archives encrypted; route all outbound fetches through SSRF-checked public-address resolvers (`src/network.ts`) and never leak secrets in responses, confirmation previews, or logs.
  - Use remote sandboxes (`src/modules/sandbox.ts`) for code execution (requiring pinned SSH host keys) and reviewed skills / MCP (`src/ai/extensions.ts`) for external tools.

## Locales, Telegram & WebUI

- **i18n**: Keep all user-facing copy in `shared/locales/{zh-CN,zh-TW,en,ja}/{common,bot,web}.json` with identical key trees, interpolation placeholders, and plural forms across all four locales (`en` fallback). Remove dead keys across all four locales together.
- **Persona**: The bot refers to itself as **御坂ゼロ**.
- **Telegram Rendering**: Prefer native `sendRichMessage` / structured RichText (`src/telegram/rich.ts`, `src/telegram/ai-rich.ts`), reuse `isMessageNotModified` (`src/telegram/effects.ts`), render multi-value cycle-button option hints (`bot:ai.cfg.optionsLine`) as `paragraph` blocks above the buttons (before notices), and guard streaming drafts against empty/whitespace-only payloads.
- **WebUI (`webui/src/`)**: Keep the Academy City terminal UI responsive across desktop, mobile, and Telegram Mini App (`MiuixSelect` and `MiuixDateTimePicker` backed by `@floating-ui/react`, `Subpage`, `ModalDialog`), keep CSS free of unused selectors/tokens, and never leak backend modules or startup secrets into `webui/dist/`.

## Validation

Run relevant checks from the repository root before finishing changes:

- `npm run lint` — ESLint across `src`, `shared`, `webui/src`, `tests`, `scripts`, and root `*.ts`.
- `npm run typecheck` — TypeScript checks for root (`tsconfig.json`) and `webui/`.
- `npm test` — Full Vitest suite (requires `ffmpeg` for VP9 sticker tests and `/tmp/kilo` / `.kilo` directories).
- `npm run build` — Build backend (`dist/`) and WebUI (`webui/dist/`).
- `npm run migrate` — Run data directory schema migration and prune obsolete fields (supports `--dry-run` and `--data-dir <dir>`).
- `npm run verify:dist` — Verify compiled entry point and public WebUI bundle isolation.

## Operational & Git Safety

- Never expose `.env`, bot tokens, admin IDs, API keys, OIDC secrets, SSH keys, or private user data in code, logs, fixtures, or commits.
- Keep dependencies and code lean—avoid heavy SDKs, dead compatibility shims, and duplicated helpers.
- Preserve existing JSON/SQLite user data; never delete or reset state to hide errors.
- Commit or push only when explicitly requested by the user.
