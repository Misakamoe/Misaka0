# AGENTS.md

Repository guidance for coding agents working on **御坂ゼロ (Misaka0)**.
See `README.md` for user-facing setup, environment variables, and deployment details.

## Stack & Layout

- **Runtime**: Node.js 24 LTS, strict TypeScript ESM (`NodeNext`, `.js` relative imports in backend code), grammY, Fastify 5. Single process, single bot.
- **Workspaces**: Root npm workspace + `webui/` (React 19 + Vite 8), managed by the root `package-lock.json`. Install with `npm ci`.
- **Directories**:
  - `src/` — Backend runtime: `actions.ts` (Action executor), `ai/` (AI engine, protocols, search, encrypted SQLite store), `modules/` (9 explicit native modules), `telegram/` (grammY adapters), `web/` (Fastify auth & API routes).
  - `shared/` — Shared Zod schemas (`shared/schemas/`) and 4-language i18n bundles (`shared/locales/{zh-CN,zh-TW,en,ja}/{common,bot,web}.json`).
  - `webui/` — Same-origin management console (Telegram Mini App + optional browser OIDC).
  - `scripts/` — Native sandbox build/smoke, dist verification, and resource-envelope scripts.
  - `tests/` — Vitest unit/integration tests and Playwright E2E tests (`tests/e2e/`).

## Architecture & Security Invariants

- **Unified Action Executor (`src/actions.ts`)**: Telegram, HTTP, and AI tool calls must go through the Action executor—never bypass validation, authorization, approvals, output validation, or redacted receipts.
- **Trusted Context Only**: Only trusted adapters construct `InvocationContext`. Never accept actor ID, roles, invocation source, or approval state from user/model input.
- **Strict Contracts**: Use Zod `strictObject` inputs (no unknown-field stripping or type coercion) and serializable DTO outputs. Keep business logic independent of grammY `Context` and HTTP `Request` objects.
- **Explicit Module Registration**: `src/modules/index.ts` explicitly registers `alias`, `rss`, `rate`, `weather`, `sticker`, `subconv`, `relay`, `moderation`, and `shuo`. Do not scan directories or load modules dynamically.
- **Scope Isolation**:
  - Personal language/weather defaults belong strictly to the authenticated user; group commands must not read or mutate private defaults.
  - Derive topic scope from `is_topic_message`, not `message_thread_id` alone.
  - Preserve group allowlisting and private-only administration; Telegram group admins are not automatically configured superadmins.
- **Approvals & Uncertainty**: Preserve one-time approvals, revision checks, and `OUTCOME_UNKNOWN` handling. Never replay a mutation or approval on expired panels or timeouts without checking current state.
- **Moderation & Shuo**:
  - Group moderation listening and automatic policies are opt-in per group, using executor-owned standing-policy authority. Acknowledged message deletion must precede kicking. Keep moderation AI tasks stateless and isolated from personal memory/history/tools.
  - Shuo publishing requires private superadmin approval bound to the exact GitHub target, revision, source blob, and draft. Keep its GitHub token startup-only, preserve untouched entries in the Butterfly JSON array, sanitize newly rendered HTML, and never expose publishing to AI.
- **AI Subsystem (`src/ai/`)**:
  - Support native OpenAI Responses/Chat Completions, Anthropic Messages, and Google Gemini protocols plus custom HTTPS relays and headers.
  - Keep default web search zero-config and pure HTTP (DuckDuckGo / Bing RSS fallback); do not add browser/Chromium runtime dependencies.
  - Keep AI credentials encrypted in SQLite via the master key; never leak secrets or raw provider errors to users or logs.

## Locales, Telegram & WebUI

- **i18n**: Put all user-facing copy in `shared/locales/{zh-CN,zh-TW,en,ja}/` (`common.json`, `bot.json`, `web.json`). Keep keys, interpolation variables, plural forms, and schema labels in sync across all four locales. Bind translators per invocation; preserve English fallback.
- **Bot Persona**: The bot refers to itself as **御坂ゼロ**.
- **Telegram Rendering**: Use native `sendRichMessage` and structured RichText. Keep dynamic content (group titles, RSS HTML, user input) literal and safely structured—never pass untrusted strings through raw Markdown/HTML parsers.
- **WebUI (`webui/src/`)**: Maintain the low-saturation Tokiwadai / night-vision palette with WCAG AA contrast in both light and dark themes, mobile responsiveness without horizontal overflow, and strict isolation from backend modules and startup secrets.

## Validation

Run relevant checks from the repository root before finishing code changes:

- `npm run lint` — ESLint across `src`, `shared`, `webui/src`, `tests`, `scripts`, and root configs.
- `npm run typecheck` — TypeScript check for backend/shared/tests and `webui/`.
- `npm test` — Vitest suite (requires `ffmpeg` for VP9 sticker tests and `/tmp/kilo` directory).
- `npm run build` — Compile backend, build native sandbox binary, and build `webui/dist`.
- `npm run verify:dist` — Verify compiled artifacts, sandbox manifest, and public bundle isolation.
- `npm run test:e2e` — Playwright desktop/mobile E2E suite (build first; requires Chromium).

## Operational & Git Safety

- Never expose `.env`, bot tokens, admin IDs, API keys, OIDC secrets, or private user data in code, logs, fixtures, screenshots, or commits.
- Startup configuration uses `MISAKA_*` environment variables and private `.env` only; it is not runtime-editable business config.
- Never run two pollers on one bot token or multiple writers on one `MISAKA_DATA_DIR`. Preserve existing JSON/SQLite state with atomic locked writes and revision checks; never delete or reset state to hide errors.
- Keep dependencies lean—do not add heavy SDKs or browsers. Commit or push only when explicitly requested by the user.
