# Rosō

Local-first meeting intelligence monorepo: `apps/web` (React + `@nocoo/basalt` MVVM UI, Node/SQLite daemon, CLI), `apps/macos` (Go/Swift/Rust AEC3 capture helper), and `apps/sync` (optional Cloudflare Worker sync).
Docs: [README](README.md) · [Architecture](docs/01-architecture.md) · [Audio & AI](docs/02-audio-and-ai-pipeline.md) · [Quality](docs/03-quality-and-self-eval.md) · [Plugins](docs/04-plugin-system.md) · [Open Platform & MCP](docs/05-open-platform-and-mcp.md) · [macOS](apps/macos/AGENTS.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Local dev: `pnpm run dev` (`https://roso.dev.hexly.ai`, `:7068`), `pnpm run daemon` (`:37068`), `pnpm run macos:dev` (`:47068`); seed env in `.env.example`.
- First setup: `pnpm install --frozen-lockfile`, `pnpm run hooks:install`, and `pnpm run macos:build:capture` (macOS 15+); see `roso-setup` skill.
- Local ML audio: Rosō owns zero Python ML/weights; run Kiwy (`~/workspace/personal/kiwy`, `:37070/v1`) for batch STT, diarization, ATD, and Audio-Jev.
- E2E order: run `pnpm run build` before `pnpm run test:e2e`; never build inside `test:e2e` or run a dev server (`browser-server.ts` serves `apps/web/dist/`).
- Evals & replay: `pnpm run eval:pipeline` runs offline L1–L5 checks; `pnpm run verify:replay` requires `--confirm-provider-usage` for live audio replay.

## Invariants

- Keep `apps/macos` (Go/Swift/Rust capture) and `apps/web` (`@roso/web`) independent; share contracts via loopback HTTP/WS only.
- Keep ML weights/workers in Kiwy; use only Kiwy aliases (`stt/default`, `diarization/default`, `turn-detection/default`, `audio-decision/default`).
- Persist Web settings/keys in `~/.roso/app.sqlite` (`0600`; `.env` is seed fallback) and meeting data in `<Workspace>/.roso/roso.sqlite` + `.md`/`audio/`.
- Keep workspace UI read-first (AI single-writer): users submit text/block notes for AI tool-call revisions rather than editing raw Markdown concurrently.
- Keep STT/LLM in `apps/web/src/server/providers.ts` (Gemini, Larky MAI, Kiwy batch STT, Magpie `group/workflow`); default translation off.
- Never touch `~/.roso/app.sqlite`, daily vaults, or live ports in tests; Node uses `mkdtempSync` + port `0`, Playwright uses `:27068+` (`ROSO_AI_MOCK=1`).
- Keep `pnpm-lock.yaml` free of mirror `tarball:` URLs (`rg -c 'tarball:' pnpm-lock.yaml` = `0`) and CI `PNPM_VERSION` on pure-JS `11.x` (`--ignore-scripts`).
- Follow `system1-design-basalt` (`>= 3.5.1`) for web UI chrome, matte surfaces, and `@nocoo/basalt/icons`; avoid raw controls or hand-written colors.
- Keep API keys (`lky_...`, Gemini, Magpie), Larky hostnames, and personal audio out of Git; local Larky keys live in `~/.config/larky/keys/roso.env` (`0600`).

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)); `quality / Z1: Gate` is required on `main`.

- `L2 Runtime`: `N/A` (plain Node.js; `node:sqlite` exercised in `L1`/`L3`). Live dual-track replay (`pnpm run verify:replay`): `manual`.
- `L1 Unit` scope: 90% lines / 85% branches / 90% functions in `apps/web/src/` (excludes `.tsx`, `use*`, `types.ts`, `src/cli/`, `src/server/index.ts`).
- `L4 E2E` scope: Desktop Chromium specs (`apps/web/tests/browser/*.spec.ts`) against pre-built `apps/web/dist/`; `apps/macos` runs `go test` in `L1`.

## Skills

- `roso-setup` ([SKILL.md](.agents/skills/roso-setup/SKILL.md)): local setup, service topology, macOS helper build, credentials, and smoke checks.
- `roso-kiwy-audio` ([SKILL.md](.agents/skills/roso-kiwy-audio/SKILL.md)): Kiwy gateway for batch STT, realtime diarization, ATD, and Audio-Jev.
- `roso-mcp` ([SKILL.md](.agents/skills/roso-mcp/SKILL.md)): Daemon-embedded Streamable HTTP MCP (`http://127.0.0.1:37068/mcp`), 10 tools / 5 resources, automation CLI, and host setup.

## Resources & Isolation

| Lane     | Endpoint / State                                                           | Boundary                                     |
| -------- | -------------------------------------------------------------------------- | -------------------------------------------- |
| Dev      | `roso.dev.hexly.ai` (`:7068`), Daemon `:37068`, Helper `:47068`, `~/.roso` | Daily settings & vault; never touch in tests |
| Gateways | Kiwy (`:37070/v1`, `kiwy.dev.hexly.ai`), Magpie (`:3425/v1`)               | External ML/LLM gateways; mock in CI/tests   |
| Tests    | Node: port `0` + `mkdtempSync`; E2E: `:27068+` (`ROSO_AI_MOCK=1`)          | Ephemeral fixtures only (helper port `1`)    |
