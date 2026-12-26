# AGENTS.md

Guidance for coding agents working on **御坂ゼロ (Misaka0)**.
See `README.md` for deployment, environment variables, and user-facing documentation.

## Workspace Overview

- **Stack**: Node.js 24 LTS (`>=24 <25`), strict TypeScript ESM (`NodeNext` — use explicit `.js` extensions on relative imports in `src/` and `shared/`), grammY, Fastify 5, built-in `node:sqlite`, and React 19 + Vite 8 in the `webui/` npm workspace.
- **Layout**:
  - `src/` — Backend runtime (`actions.ts` unified action layer, `ai/`, `modules/`, `telegram/`, `web/`, and core lifecycle/storage/network/migration utilities).
  - `shared/` — Shared Zod v4 schemas (`shared/schemas/`), scheduling/time utilities (`shared/time.ts`), and 4-language i18n bundles (`shared/locales/{zh-CN,zh-TW,en,ja}/{common,bot,web}.json`).
  - `webui/` — Same-origin Academy City WebUI and Telegram Mini App frontend.
  - `cloudflare/mail-worker/` — Companion Cloudflare Email Worker for inbound mail webhooks.
  - `scripts/` & `tests/` — Build verification (`verify-dist.mjs`) and Vitest suite.

## Core Invariants

- **Single Trust Boundary**: Route Telegram, HTTP, MCP, and AI tool calls through `ActionExecutor` (`src/actions.ts`). Only trusted adapters construct `InvocationContext`; never accept actor ID, roles, invocation source, or approval state from user or model input. Keep business logic decoupled from grammY `Context` and Fastify `Request`.
- **Security & Secrets**: Keep AI vault credentials, module secrets, and backups encrypted; route outbound HTTP fetches through SSRF-checked resolvers (`src/network.ts`); never leak secrets or private user data in responses, confirmation previews, logs, fixtures, or commits.
- **Schemas & Validation**: Validate action contracts and persisted documents with `z.strictObject(...)` in `shared/schemas/`. Note that Zod v4 `.max(N)` counts Unicode code points—add explicit `.refine(v => v.length <= N)` where UTF-16 code-unit limits apply.
- **Lazy Import Boundaries**: Respect the eager-import boundaries enforced by `tests/import-boundaries.test.ts` (keep optional runtime dependencies and heavy module implementations lazily loaded).
- **Modules & Migrations**: Register native modules in `src/modules/index.ts` and `src/modules/metadata.ts`. Centralize persisted-data migrations and obsolete-field cleanup in `src/migrations.ts` (used on startup, CLI, and backup restore).
- **Scope & Mutations**: Respect authenticated user scope, forum topic scope (`messageTopicId` / `is_topic_message`), group allowlisting, confirmation tokens, and optimistic `revision` checks on sensitive/destructive mutations.
- **i18n & Persona**: Keep `shared/locales/{zh-CN,zh-TW,en,ja}/{common,bot,web}.json` in sync across all four locales (identical key trees, placeholders, and plural forms; `en` fallback). The bot's persona name is **御坂ゼロ**.
- **WebUI Isolation**: Never bundle backend modules or startup secrets into `webui/dist/` (verified by `npm run verify:dist`).

## Validation

Run relevant checks from the repository root before finishing changes:

- `npm run lint` — ESLint across backend, shared, WebUI, tests, and scripts.
- `npm run typecheck` — TypeScript checks for root and `webui/`.
- `npm test` — Full Vitest suite (requires `ffmpeg` for VP9 sticker tests and writable `/tmp/kilo` and `.kilo` directories).
- `npm run build` — Build backend (`dist/`) and WebUI (`webui/dist/`).
- `npm run verify:dist` — Verify compiled entry point and public WebUI bundle isolation.
- `npm run migrate` — Run data-directory schema migration (supports `--dry-run` and `--data-dir <dir>`).

## Operational Safety

- Preserve existing JSON/SQLite user data; never delete or reset state to hide errors.
- Commit or push only when explicitly requested by the user.
