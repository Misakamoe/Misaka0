# AGENTS.md

Repository guidance for coding agents working on **御坂ゼロ (Misaka0)**.
See `README.md` for deployment, environment variables, and user-facing documentation.

## Stack & Layout

- **Runtime**: Node.js 24 LTS, strict TypeScript ESM (`NodeNext`, `.js` relative imports in backend code), grammY, Fastify 5. Single process, single bot.
- **Workspaces**: Root npm workspace + `webui/` (React 19 + Vite 8), managed by the root `package-lock.json`. Install with `npm ci`.
- **Directories**:
  - `src/` — Backend runtime:
    - `actions.ts` — Unified Action executor (validation, auth, confirmation, timeouts, tool discovery).
    - `ai/` — AI service, OpenAI / Anthropic / Gemini protocols, pure-HTTP web search & fetch, encrypted SQLite store, skills & HTTP/SSE/stdio MCP extensions, automations, moderation AI.
    - `modules/` — 12 native modules registered in `src/modules/index.ts` (`alias`, `rss`, `rate`, `weather`, `sticker`, `subconv`, `relay`, `moderation`, `shuo`, `remind`, `emby`, `sauce`) plus remote sandbox (`sandbox.ts`).
    - `telegram/` — grammY adapters, RichText / streaming draft rendering, interactive panels.
    - `web/` — Fastify auth (Telegram Mini App + optional OIDC) and HTTP API routes.
  - `shared/` — Shared Zod schemas (`shared/schemas/`) and 4-language i18n bundles (`shared/locales/{zh-CN,zh-TW,en,ja}/{common,bot,web}.json`).
  - `webui/` — Same-origin management console (Academy City terminal UI).
  - `scripts/` — Dist/bundle verification (`verify-dist.mjs`).
  - `tests/` — Vitest unit and integration test suite.

## Architecture & Engineering Standards

- **Action Executor & Trust Boundaries**: Route Telegram, HTTP, and AI tool calls through `src/actions.ts`. Only trusted adapters build `InvocationContext`; never accept actor ID, roles, invocation source, or approval state from user or model input.
- **Contracts & Compatibility**: Validate Action inputs/outputs with Zod and keep business logic decoupled from grammY `Context` and Fastify `Request`. When evolving stored JSON/SQLite schemas, strip or migrate legacy fields on read rather than breaking existing data.
- **Explicit Module Registration**: Register native modules explicitly in `src/modules/index.ts`.
- **Scope & Permissions**: Keep personal defaults scoped to the authenticated user, derive topic scope from `is_topic_message`, respect group allowlisting, and guard sensitive/destructive mutations with confirmation and revision checks.
- **AI & Extensions**:
  - Support native OpenAI Responses/Chat Completions, Anthropic Messages, and Google Gemini protocols plus custom HTTPS relays and headers.
  - Keep default web search pure HTTP (DuckDuckGo / Bing RSS fallback) with no Chromium/browser dependency.
  - Keep AI credentials encrypted in SQLite; never leak secrets or raw provider credentials in responses or logs.
  - Use Fly Sprites, InstaBox, or SSH (`src/modules/sandbox.ts`) for remote code execution and command/HTTP/SSE MCP (`src/ai/mcp*.ts`) for external tools.

## Locales, Telegram & WebUI

- **i18n**: Put user-facing strings in `shared/locales/{zh-CN,zh-TW,en,ja}/` (`common.json`, `bot.json`, `web.json`). Keep keys, interpolation placeholders, and plural forms synchronized across all four locales with English fallback.
- **Persona**: The bot refers to itself as **御坂ゼロ**.
- **Telegram Rendering**: Prefer native `sendRichMessage` / structured RichText (`src/telegram/rich.ts`, `src/telegram/ai-rich.ts`) and guard streaming drafts against empty/whitespace-only payloads.
- **WebUI (`webui/src/`)**: Keep the Academy City terminal UI responsive across desktop, mobile, and Telegram Mini App, and keep backend modules and startup secrets out of the frontend bundle.

## Validation

Run relevant checks from the repository root before finishing code changes:

- `npm run lint` — ESLint across `src`, `shared`, `webui/src`, `tests`, `scripts`, and root configs.
- `npm run typecheck` — TypeScript check for backend/shared/tests and `webui/`.
- `npm test` — Vitest suite (requires `ffmpeg` for VP9 sticker tests and `/tmp/kilo` / `.kilo` directories).
- `npm run build` — Compile backend (`dist/`) and build `webui/dist/`.
- `npm run verify:dist` — Verify compiled entry point and public WebUI bundle isolation.

## Operational & Git Safety

- Never expose `.env`, bot tokens, admin IDs, API keys, OIDC secrets, or private user data in code, logs, fixtures, or commits.
- Keep dependencies lean—avoid heavy SDKs or browser runtimes.
- Preserve existing JSON/SQLite user data; never delete or reset state to hide errors.
- Commit or push only when explicitly requested by the user.
