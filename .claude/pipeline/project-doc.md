# Project Documentation

> Generated: 2026-12-09T02:40:10Z | Mode: FULL

## Tech Stack

- Runtime: Cloudflare Workers (V8 isolates, `nodejs_compat`, compat `2024-11-01`) for the bot; Vercel Node 22 serverless function for the dump extractor. Dev/test on Node >=22 (CI pins 22.x; local Termux runs Node 26).
- Language: TypeScript 5.9, ESM (`"type": "module"`), strict mode, `moduleResolution: Bundler` (extensionless imports throughout).
- Framework: grammY 1.46 (`Bot<BotContext>`, Composer) + Hono 4.13 as a thin env-guard shell. `@grammyjs/auto-retry` 2.0.2, `@grammyjs/parse-mode` 2.3.0.
- Database: Cloudflare D1 (`DB` binding, `deltaxapp_db`) via hand-rolled `DatabaseService`/`Collection`; optional KV (`AI_CACHE`) for AI responses. No ORM, no migrations — tables auto-created in code.
- Styling: n/a (Telegram HTML parse mode via `src/html.ts` tagged templates).
- State Management: in-isolate module-level caches (prefixes, AI cooldown, dump sessions) + D1 `settings`/`documents` tables. No external store; isolate caches never TTL-invalidate.

## Dependencies

Core (runtime, 4): `grammy`, `hono`, `@grammyjs/auto-retry`, `@grammyjs/parse-mode`.
Dev: `wrangler` 4.123 (build/deploy/dev; **not** a test dependency except `worker.test.mjs` shells `npm run build`), `typescript`, `eslint` 10 + `typescript-eslint` (type-checked), `prettier` 3.9, `husky` + `lint-staged`, `commitlint` (conventional), `@cloudflare/workers-types`.
Notable transitive/tooling: `esbuild` is used by `build:vercel` but is **not** in package.json — it resolves via wrangler's dependency tree.

## Architecture Pattern

Event-driven, single-pass webhook pipeline. Hono (`src/index.ts`) guards `BOT_TOKEN` then delegates every request to a process-wide singleton `TelegramBotServer`. Webhooks return `200` immediately; the update is handled inside `ExecutionContext.waitUntil()`. Middleware order is load-bearing: (1) context enrichment (`ctx.env/db/waitUntil/modules`, `ctx.reply` + guest-footer wrappers), (2) guest classification (`ctx.guest`), (3) central `CommandDispatcher`, (4) module composers.
Modules are OOP classes extending `BaseModule`, auto-discovered at build time into a generated registry. The command dispatcher (not per-module grammY `command()`) owns prefix parsing, owner gating, and guest-vs-normal reply routing via `ctx.respond`.

Two deployables share code:

- **Worker** (`wrangler.jsonc` → `src/index.ts`): bot + commands.
- **Vercel function** (`src/vercel/dump.ts` → bundled `api/dump.mjs`): OTA payload partition extraction offloaded from the Worker (pure-TS XZ/BZIP2 + whole-partition buffering strain the 128 MiB isolate). Worker POSTs `{url, dataStart, blockSize, partition{name,size,operations,compressedBytes}, chatId, replyToMessageId}` with `x-dump-secret`; Vercel uploads the document itself via raw Bot API `sendDocument` and returns `{fileId, messageId, …}`. No local fallback if the call fails.

## Folder Structure

- `src/index.ts` — Hono entry, `getBotServer()` singleton, BOT_TOKEN guard.
- `src/core/` — engine: `telegram_bot.ts` (Bot construction, API interceptors, HTTP routes `/`, `/health`, `/setWebhook`, `/getWebhookInfo`, `/deleteWebhook`, webhook POST), `command_dispatcher.ts` (prefix parse + `CommandContext.respond`), `guest_router.ts` (`classifyGuestMessage`, `buildCommandRegex`), `base_module.ts` (module base + fork helpers), `module_manager.ts` (register/init/syncCommands), `database.ts` (`DatabaseService`, `Collection`), `prefix_service.ts` (bot/guest prefixes + `isOwner`).
- `src/modules/` — features: `ai`, `downloader`, `dump`, `help`, `ping`, `start`, `wallpaper`, `web`. `index.ts` is generated (`AUTO_MODULES`); never edit by hand.
- `src/utils/` — `telegram.ts` (guest/chat helpers, `statusLine`, `HTML_TAGS`/`hasHtmlTags`), `media.ts` (albums, guest rich-media containers), `misc.ts` (`escapeRegex`, counters), `url.ts` (URL extraction), `logger.ts` (pino-shaped JSON logger), `extractors/` (IG/TikTok/X media + OTA `payload.ts`/`xz.ts`/`bzip2.ts`), plus unexported-from-barrel `escape_html.ts` and `dump_caption.ts`.
- `src/html.ts` — `html` tagged template (escapes interpolations), `SafeHtml/rawHtml`, `stripHtml` (iterative), `unescapeHtml` (single-pass), formatting helpers; re-exports `@grammyjs/parse-mode`.
- `src/vercel/dump.ts` — Vercel `POST` handler sharing `payload.ts` + `dump_caption.ts`.
- `src/config.ts` — `BOT_CONFIG` (name/version/AUTO_RETRY), `ROUTES`, `HTTP_HEADERS` constants.
- `src/types.ts` — `Env`, `BotContext`, `ModuleConstructor`, `ModuleInfo`, `CommandMeta`.
- `api/dump.mjs` — generated esbuild bundle, git-tracked; Vercel regenerates via `vercel.json` buildCommand.
- `scripts/` — `auto_import.mjs` (module registry generator, `--watch`), `create_module.mjs` (scaffolder), `fix_termux.mjs` (Android/Termux patches, runs on `prepare`) (hyphenated duplicates removed; underscore names are canonical).
- `tests/` — 10 `*.test.mjs` files, Node built-in runner (see Test Coverage).
- `.github/workflows/` — `ci.yml` (check + build + test), `codeql.yml`.

## Code Style Conventions

- Prettier: single quotes, semis, 2-space, `trailingComma: es5`, print width 100 (`.prettierrc.json`). LF, final newline, trailing-ws trim (`.editorconfig`).
- ESLint type-checked for `*.ts`: `no-explicit-any` error, `consistent-type-imports` (separate type imports), `no-floating-promises`, unused vars error with `_` ignore pattern, `eqeqeq`, `no-console` error (off only in `src/utils/logger.ts` and JS files).
- Every `src/` file starts with the MIT copyright header block. Files are `snake_case.ts`; classes `PascalCase`; private fields `_camelCase`; public methods on modules are `setup()`/`init()`, registration helpers are `protected` (`command`, `on`, `hears`, `callbackQuery`, `use`, `fork*`).
- Named exports only (barrels `src/core/index.ts`, `src/utils/index.ts`). Type-only imports use `import type`.
- Path aliases exist in tsconfig (`@core`, `@utils`, `@modules`, …) but source overwhelmingly uses relative imports — follow the file you're editing.
- Extensionless relative imports (`./base_module`) — required by Workers bundling and by the Node test hook in `payload.test.mjs`.
- Logging is pino-shaped: `logger.info({bindings}, 'message')`. Never `console.*` outside the logger.

## Modularity Practices

- One feature per file in `src/modules/`, class extends `BaseModule`, declares `id`/`name`/`description`, registers everything in `setup()` via `this.command(...)` (dispatcher) or `this.on/hears/callbackQuery/fork*` (composer).
- Registration is build-time codegen: `scripts/auto_import.mjs` regex-scans for the first `export class X extends BaseModule` per file and rewrites `src/modules/index.ts` (sorted). Files/exports it can't see (dot/`_`-prefixed, second class in a file) are silently skipped.
- No module is `forked: true`; help/dump fork individual callback listeners only to answer callback queries instantly.
- Shared logic goes to `src/utils/` (re-exported via barrel) or `src/html.ts`; extractor strategies live under `src/utils/extractors/` with `findSupportedUrl` dispatch (IG → TikTok → X).
- The Vercel entry imports light utils by direct path (`utils/dump_caption`, `utils/escape_html`) to keep the bundle free of Workers-only code.

## Data Architecture

- D1, two auto-created tables (`DatabaseService.init()`, fire-and-forget via `waitUntil`): `settings(key,value,updated_at)` and `documents(collection,id,data JSON,updated_at)` with PK `(collection,id)`.
- `Collection<T>.get/set/delete/find/count`: in-isolate memory `Map` consulted **before** D1 (stale reads possible within an isolate; `set` writes memory first). Settings are likewise cached per `DatabaseService` instance forever. Without a D1 binding everything silently degrades to in-memory maps.
- Known collections: `ai_cache` (KV `AI_CACHE` preferred when bound, D1 fallback), `dump_sessions`.
- Prefixes: D1 settings keys `bot_prefix`/`guest_prefix`, mirrored in never-expiring module-level caches in `PrefixService` — writes on one isolate don't propagate to warm isolates until cold start.
- Dump sessions + AI per-user cooldowns are in-isolate `Map`s (dump sessions also mirrored to D1, 30-min TTL on read; cooldown resets on cold start).

## Cross-Cutting Concerns

- **Auth**: webhook secret verified against `X-Telegram-Bot-Api-Secret-Token` header when `WEBHOOK_SECRET` set (401 otherwise). Owner-gating: `CommandDispatcher` checks `isOwner(ctx)` for `ownerOnly` commands — currently only `setprefix` (`src/modules/web.ts`). `isOwner` compares caller id (`guest_bot_caller_user || from`) to `env.OWNER_ID`, falling back to hardcoded `DEFAULT_OWNER_ID = 7492470603`.
- **Guest mode**: two detectors coexist — dispatcher `isGuest` (msg.guest_bot_caller_user || update.guest_message) and util `isGuestMode` (adds `guest_query_id`). Classifier precedence: `command` (active guest prefix) > `reply` > `wrong-prefix` > `url` (social platforms only) > `none`. Guest footer + forced `parse_mode:HTML` are injected by API interceptors in `telegram_bot.ts` (dedup key: substring `deltadiscuss`) — modules never add them manually. Interceptor also retries "can't parse entities" failures without `parse_mode`.
- **Errors**: dispatcher catches handler throws → generic fail `statusLine`; `BaseModule` listeners log-and-swallow; bot-level `catch` logs. User-facing errors use `statusLine('warn'|'fail', …)` → `<code>warn</code> …`.
- **Validation**: HTML is the injection surface — all user/remote data interpolated into messages must go through the `html\`\``tag or`escapeHtml`; `ctx.respond`picks HTML parse mode iff`hasHtmlTags(text)`(substring check against`HTML_TAGS`; `<figure>`/`<span>` don't trigger it).
- **Secrets**: `BOT_TOKEN`/`WEBHOOK_SECRET`/`DUMP_API_SECRET` are Worker secrets; `DUMP_API_URL`/`OWNER_ID` are plain wrangler vars. `logger` reads level from `process.env.LOG_LEVEL` (usually unset on Workers), not `ctx.env`.

## Service Communication

- Telegram → Worker: webhook POSTs (secret-header verified), answered `200` immediately, handled in `waitUntil`.
- Worker → Telegram: grammY API through the interceptor chain (auto-retry 3×/60 s, HTML defaulting, guest footer). `canUseWebhookReply: () => false` — replies always go through the API.
- Worker → Vercel dump: `POST DUMP_API_URL` JSON + `x-dump-secret` header; Vercel calls Bot API `sendDocument` directly (no grammY).
- Extractors → third parties: Instagram (SSR scrape → snapsave → OG → GraphQL → embed), TikTok (TikWM API → web scrape), X (fxtwitter → guest API → vxtwitter; hardcoded public Bearer token in `twitter.ts`), Bing HPArchive (wallpaper), Microlink → thum.io (screenshots), Workers AI binding (chat; `llama-3.3-70b…` primary, `llama-3.1-8b…` fallback, websearch only for factual Indonesian questions).
- OTA payload: manifest protobuf parse + ZIP64 `payload.bin` offset walk; ranges fetched via `fetch` with `cf:{cacheTtl:0}`, falling back to raw `cloudflare:sockets` TLS when the proxy strips `Range` (poisoned-host set).

## Test Coverage

- Framework: Node built-in `node --test` only (`npm test` = `node --test tests/*.test.mjs`); 89 tests, all passing at scan time. No coverage tooling configured.
- **Critical pattern**: 8 of 10 test files inline hand-copied JS re-implementations of `src/` logic and test the copy — they do not import production code. Source changes must be mirrored into the copies by hand or tests pass against stale logic.
- Only `tests/payload.test.mjs` imports real TS (Node type-stripping + a `node:module` `registerHooks` shim resolving extensionless `./x` → `./x.ts`) and `tests/worker.test.mjs` exercises the real built bundle (`npm run build` in `before()`, imports `dist/index.js`, mocks the grammY API transformer). `module_system.test.mjs` is mixed and mutates the tracked `src/modules/index.ts` during the run.
- Fragile spots: `worker.test.mjs` hardcodes `Modules: 7` and assumes cold→warm ordering; `ai.test.mjs` asserts exact few-shot message counts; `database.test.mjs` mock D1 dispatches on SQL substrings.

## Entry Points

- Worker: `wrangler.jsonc` `main: src/index.ts` → Hono app → `TelegramBotServer.handleRequest`.
- Vercel: `api/dump.mjs` (esbuild bundle of `src/vercel/dump.ts`), `maxDuration: 60`.
- Local env: `.dev.vars` (template `.dev.vars.example` documents `BOT_TOKEN`, `WEBHOOK_SECRET`, `WEBHOOK_URL`, `OWNER_ID`, `LOG_LEVEL`, `AI_GATEWAY_ID`, `DUMP_API_URL`, `DUMP_API_SECRET`, `ENVIRONMENT`).
- Commands: `npm run dev` (predev regenerates modules), `npm run build` (dry-run bundle), `npm run deploy`, `npm run build:vercel`, `npm run check` (format:check + lint + typecheck), `npm test`, `npm run make:module <name>`, `npm run generate:modules`.

## Changed Files

(n/a — full scan)

## Last Scanned

2026-12-09T02:40:10Z
