# Rosō

Local-first meeting intelligence monorepo: `apps/web` (React + `@nocoo/basalt` Tailwind v4 MVVM UI, Node/SQLite daemon, `roso` CLI), `apps/macos` (Go + Swift `ScreenCaptureKit` audio helper), and `apps/sync` (optional Cloudflare Workers + D1 `roso-db` + R2 `roso` + Access `roso-auth` multi-Mac sync backend at `https://roso-sync.worker.hexly.ai`).
Docs: [README](README.md) · [Architecture](docs/01-architecture.md) · [Audio & AI](docs/02-audio-and-ai-pipeline.md) · [Quality](docs/03-quality-and-self-eval.md) · [Plugins](docs/04-plugin-system.md) · [macOS](apps/macos/AGENTS.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Local dev: `pnpm run dev` (`https://roso.dev.hexly.ai`, `:7068`), `pnpm run daemon` (`:37068`), `pnpm run macos:dev` (`:47068`), `pnpm run sync:build` / `pnpm run sync:deploy` (`apps/sync`, `cf 1.0`); seed env in `.env.example`.
- Setup: run `pnpm install --frozen-lockfile` and `pnpm run hooks:install` (sets `core.hooksPath` to `.githooks/`) once per clone.
- E2E order: run `pnpm run build` before `pnpm run test:e2e`; never build inside `test:e2e` or run a dev server (`browser-server.ts` serves `apps/web/dist/`).
- Evals & replay: `pnpm run eval:pipeline` runs offline L1–L5 checks; `pnpm run verify:replay` requires `--confirm-provider-usage` for live audio replay.

## Invariants

- Keep `apps/macos` (Go + Swift `ScreenCaptureKit`/`CoreAudio`) and `apps/web` (`@roso/web`) independent; share contracts via loopback HTTP/WS only.
- Persist Web settings/keys in `~/.roso/app.sqlite` (`0600`; `.env` is seed fallback) and meeting data in `<Workspace>/.roso/roso.sqlite` + `.md`/`audio/`.
- Keep workspace UI read-first (AI single-writer): users submit text/block notes for AI tool-call revisions rather than editing raw Markdown concurrently.
- Keep STT/LLM in `apps/web/src/server/providers.ts` (Gemini Transcribe, Larky Gateway MAI `2-streaming`/`2.5`, Magpie `group/workflow`); default translation off.
- Never touch `~/.roso/app.sqlite`, daily vaults, or daily ports in tests; Node uses `mkdtempSync` + port `0`, Playwright uses `:27068+` (`ROSO_AI_MOCK=1`).
- Keep `pnpm-lock.yaml` free of mirror `tarball:` URLs (`rg -c 'tarball:' pnpm-lock.yaml` = `0`) and CI `PNPM_VERSION` on pure-JS `11.x` (`--ignore-scripts`).
- Follow `system1-design-basalt` (`>= 3.5.1`) for web UI chrome, matte surfaces, and `@nocoo/basalt/icons`; avoid custom raw controls or hand-written colors.
- Keep API keys (`lky_...`, Gemini, Magpie), Larky gateway hostnames, and personal audio out of Git; local Larky credentials live in `~/.config/larky/keys/roso.env` (`0600`).

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)); `quality / Z1: Gate` is required on `main`.

- `L2 Runtime`: `N/A` (plain Node.js; `node:sqlite` exercised in `L1`/`L3`). Live dual-track replay (`pnpm run verify:replay`): `manual`.
- `L1 Unit` scope: 90% lines / 85% branches / 90% functions in `apps/web/src/` (excludes `.tsx`, `use*`, `types.ts`, `src/cli/`, `src/server/index.ts`).
- `L4 E2E` scope: Desktop Chromium specs (`apps/web/tests/browser/*.spec.ts`) against pre-built `apps/web/dist/`; `apps/macos` runs `go test` in `L1`.

## Resources & Isolation

| Lane  | Endpoint / State                                                                                     | Boundary                                                 |
| ----- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Dev   | `https://roso.dev.hexly.ai` (`:7068`), Daemon `:37068`, Helper `:47068`, `~/.roso/app.sqlite`, vault | Daily local settings & personal vault; never touch in CI |
| Tests | Node: port `0` + `mkdtempSync`; Playwright: `127.0.0.1:27068+` (`ROSO_AI_MOCK=1`, helper port `1`)   | Isolated ephemeral fixtures only                         |
