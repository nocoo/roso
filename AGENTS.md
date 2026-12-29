# Rosō

Local-first meeting intelligence monorepo: `apps/web` (React/`@nocoo/basalt` UI, Node/SQLite daemon, CLI), `apps/macos` (Go/Swift/Rust AEC3 helper), `apps/sync` (CF Worker sync).
Product north star: turn meeting dread into looking forward to the next meeting — arrive prepared, stay present with the freedom to drift, and walk away with zero post-meeting chore; every UX/AI choice must lower cognitive load.
Docs: [README](README.md) · [Architecture](docs/01-architecture.md) · [Audio & AI](docs/02-audio-and-ai-pipeline.md) · [Quality](docs/03-quality-and-self-eval.md) · [Plugins](docs/04-plugin-system.md) · [Open Platform & MCP](docs/05-open-platform-and-mcp.md) · [Buffer-to-Batch](docs/06-buffer-to-batch-timeline.md) · [Dual-Bus FSM](docs/07-dual-bus-fsm-live-architecture.md) · [macOS](apps/macos/AGENTS.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Local dev: `bun run dev` (`https://roso.dev.hexly.ai`, `:7068`), `bun run daemon` (`:37068`, Node >= 26 runtime), `bun run macos:dev` (`:47068`); seed env in `.env.example`.
- First setup: `bun install --frozen-lockfile --ignore-scripts`, `bun run hooks:install`, and `bun run macos:build:capture` (macOS 15+); see `roso-setup` skill.
- Toolchain: Bun 1.5 (`bun check --no-script`, `bun lint --no-script --max-warnings=0`, `bun fmt --check --no-script`, `bun test`), configured in `bunfig.toml`. Never introduce `Bun.*` globals into `apps/web/src/` or `apps/sync/src/` (daemon/CLI target Node >= 26; sync targets `workerd`).
- Local ML audio: zero Python ML/weights in repo; run Kiwy (`~/workspace/personal/kiwy`, `:37070/v1`) for batch STT and realtime diarization (paralinguistics uses Gemini Decision 2).
- E2E order: `bun run build` before `bun run test:e2e`; never build inside `test:e2e` or run dev (`browser-server.ts` serves `apps/web/dist/`).
- Evals & replay: `bun run eval:pipeline` (offline L1–L5); `bun run verify:replay` needs `--confirm-provider-usage` for live audio.

## Invariants

- Keep `apps/macos` and `apps/web` independent; share contracts via loopback HTTP/WS only.
- Keep ML weights/workers in Kiwy via aliases only (`stt/default`, `diarization/default`).
- Persist settings/keys in `~/.roso/app.sqlite` (`0600`; `.env` seed); meeting data in `<Workspace>/.roso/roso.sqlite` + `.md`/`audio/`.
- Keep workspace UI read-first (AI single-writer): users submit notes for AI tool-call revisions instead of editing Markdown directly.
- Keep STT/LLM in `apps/web/src/server/providers.ts` (Gemini, Larky MAI, Kiwy batch STT, Magpie `group/workflow`); default translation off.
- Never touch `~/.roso/app.sqlite`, daily vaults, or live ports in tests (Node: `mkdtempSync` + port `0`; E2E: `:27068+`, `ROSO_AI_MOCK=1`).
- Keep `bun.lock` free of mirror URLs (`rg -c '", "https://' bun.lock` = `0`); CI runs `bun install --frozen-lockfile --ignore-scripts`.
- Follow `system1-design-basalt` (`>= 3.5.1`) for web UI chrome, matte surfaces, and `@nocoo/basalt/icons`; avoid raw controls/hand-written colors.
- Keep API keys (`lky_...`, Gemini, Magpie), Larky hostnames, and personal audio out of Git; Larky keys live in `~/.config/larky/keys/roso.env` (`0600`). For `/api/live` and monitoring setup, use `system1-live`.

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml), `base-ci v2026.29`); `quality / Z1: Gate` required on `main`.

- `L2 Runtime`: `N/A` (Node.js; `node:sqlite` in `L1`/`L3`, real Node daemon/CLI verified in `P1: Package`). Live replay (`bun run verify:replay`): `manual`.
- `L1 Unit`: aggregate `>= 90%` lines / `>= 90%` funcs via Bun LCOV (`lcov_gate.ts` + `source-globs`) in `apps/web/src/` (excl. `.tsx`, `use*`, `types.ts`, `src/cli/`, `src/server/index.ts`). Bun LCOV emits no `BRF/BRH` branch records; branch thresholds are not gated in CI.
- `S2 Lint` gap: `bun lint` omits CSS rules (`noDescendingSpecificity`), and `bun:test/no-focused-tests` ignores `node:test` — `.only`/`.skip` are blocked via `no-restricted-properties` in `bunfig.toml` `[[lint.overrides]]`.
- `L4 E2E`: Desktop Chromium (`apps/web/tests/browser/*.spec.ts`) on pre-built `apps/web/dist/`; `apps/macos` runs `go test` in `L1`.

## Skills

- `roso-setup` ([SKILL.md](.agents/skills/roso-setup/SKILL.md)): local setup, service topology, macOS helper, credentials, smoke checks.
- `roso-kiwy-audio` ([SKILL.md](.agents/skills/roso-kiwy-audio/SKILL.md)): Kiwy batch STT and realtime diarization.
- `roso-mcp` ([SKILL.md](skills/roso-mcp/SKILL.md)): external consumer skill (sync with `/mcp` & CLI; served as `roso://guide.md`).

## Resources & Isolation

| Lane     | Endpoint / State                                                           | Boundary                                     |
| -------- | -------------------------------------------------------------------------- | -------------------------------------------- |
| Dev      | `roso.dev.hexly.ai` (`:7068`), Daemon `:37068`, Helper `:47068`, `~/.roso` | Daily settings & vault; never touch in tests |
| Gateways | Kiwy (`:37070/v1`, `kiwy.dev.hexly.ai`), Magpie (`:3425/v1`)               | External ML/LLM gateways; mock in CI/tests   |
| Tests    | Node: port `0` + `mkdtempSync`; E2E: `:27068+` (`ROSO_AI_MOCK=1`)          | Ephemeral fixtures only (helper port `1`)    |
