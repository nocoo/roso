# Rosō

Local-first personal meeting intelligence monorepo with two independent apps: `apps/web` (React + `@nocoo/basalt` Tailwind v4 MVVM UI, Node/SQLite daemon, `roso` CLI) and `apps/macos` (Go + Swift `ScreenCaptureKit` audio helper).
Docs: [README.md](README.md) · [Architecture](docs/01-architecture.md) · [Audio & AI Pipeline](docs/02-audio-and-ai-pipeline.md) · [Quality & Self-Eval](docs/03-quality-and-self-eval.md) · [Plugin System](docs/04-plugin-system.md) · [Retrospective](Retrospective.md)

## Commands

Run from root with Node >= 26 (`v26.14.0`), pnpm (`11.29.0` in CI / lockfile v9), and Go (`1.27`). Seed env defaults live in `.env.example`.

```sh
pnpm install --frozen-lockfile   # preserve pnpm-lock.yaml for CI supply-chain checks
pnpm run hooks:install           # point core.hooksPath to .githooks/ once per clone
pnpm run dev                     # Vite dev UI (127.0.0.1:7068 -> https://roso.dev.hexly.ai)
pnpm run daemon                  # Node HTTP/WS daemon in apps/web (127.0.0.1:37068)
pnpm run macos:dev               # Go + Swift audio helper (127.0.0.1:47068)
pnpm run roso -- --help          # local CLI entry
pnpm run check                   # S2 Biome (0 warnings) + S1 tsc --noEmit
pnpm run test:unit               # L1 Web: ViewModels, Markdown, Vault, providers, orchestrator
pnpm run macos:test              # L1 macOS: Go bridge & capture unit tests in apps/macos
pnpm run test:integration        # L3: real daemon HTTP/WS + dual SQLite + plugins + CLI
pnpm run build                   # B1: Vite production bundle (apps/web/dist/)
pnpm run test:e2e                # L4: Desktop Chromium smoke against built dist/
pnpm run eval:pipeline           # Offline deterministic Eval L1-L5 invariants
```

## Invariants

- Always load, open, verify, and share the registered Caddy HTTPS URL `https://roso.dev.hexly.ai` (never `http://localhost:7068` or `http://127.0.0.1:7068`).
- Keep `apps/macos` (Go + Swift `ScreenCaptureKit`/`CoreAudio`) and `apps/web` (`@roso/web`, TypeScript + Vite + `@nocoo/basalt`) independent; share contracts via loopback HTTP/WS only.
- Persist Web-configured settings/keys in `~/.roso/app.sqlite` (`0600`; `.env` is seed fallback only) and meeting state in `<Workspace>/.roso/roso.sqlite` + `.md`/`audio/`/`artifacts/`.
- Keep the workspace UI read-first (AI single-writer): users select text/blocks and submit notes to drive AI tool-call revisions rather than editing raw Markdown concurrently.
- Keep STT/LLM behind `apps/web/src/server/providers.ts` (Entra/az zero-secret MAI `2-streaming` + `2.5`, Magpie `group/workflow`); default translation off (`enabled: false`).
- Never target `~/.roso/app.sqlite`, daily vaults, or daily ports from tests; Node tests use `mkdtempSync` and port `0`, and Playwright (`apps/web/scripts/browser-server.ts`) launches isolated per-test daemons on `127.0.0.1:27068+` with mock STT/LLM and unreachable helper port `1`.
- Never build inside `test:e2e` or start a separate dev server before Playwright; `apps/web/scripts/browser-server.ts` serves pre-built `apps/web/dist/`.
- Keep `pnpm-lock.yaml` free of corporate mirror `tarball:` URLs (`rg -c 'tarball:' pnpm-lock.yaml` must stay `0`) and keep CI `PNPM_VERSION` on pure-JS `11.x` so `base-ci` `setup-js` (`--ignore-scripts`) works cleanly.
- Follow `system1-design-basalt` (`>= 3.5.1`) for all web UI chrome, matte surface hierarchy, and icons (`@nocoo/basalt/icons`); avoid custom raw controls or hand-written surface colors.
- Keep API keys, Azure resource hostnames, tenant GUIDs, and personal audio out of Git; run `git diff --check` before committing.

## Quality & Local Gates

Follows `system1-quality`; CI slot definitions live in `.github/workflows/quality-slots.yml` (native mode, pinned to `nocoo/base-ci` `v2026.26`, `quality / Z1: Gate` required on `main`). Status vocabulary: `enforced`, `planned`, `manual`, `N/A`.

- **Exceptions / gaps**: `L2 Runtime` is `N/A` (plain Node.js); live Azure MAI + Magpie dual-track audio replay (`pnpm run verify:replay`) is `manual` (`--confirm-provider-usage`).
- **L1 coverage scope**: 90% lines / 85% branches / 90% functions in `apps/web/src/` (excludes `.tsx`, `use*` hooks, `types.ts`, `src/cli/`, `src/server/index.ts`); `apps/macos` runs `go test`.
- **L4 E2E scope**: 6 modular Desktop Chromium specs (`apps/web/tests/browser/*.spec.ts`, 13 tests across 2 workers) covering boot/empty states, FTS5 search, tags/series, meetings library + batch plugins, live recording + parallel translation + notes/entities/Copilot, post-meeting review + audio replay + plugins, and settings persistence.
- **Local hooks**: `pnpm run hooks:install` activates `.githooks/`; `pre-commit` checks staged index snapshots (`S2/S1/L1/G1`), and `pre-push` checks pushed OIDs (`B1/L3/L4/G2`).

## Resources & Isolation

| Lane  | Endpoint / State                                                                                                          | Boundary                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Dev   | `https://roso.dev.hexly.ai` (`7068`), `127.0.0.1:37068` (Daemon), `127.0.0.1:47068` (Helper), `~/.roso/app.sqlite`, vault | Daily local settings & personal vault; never touch in CI |
| Tests | Node: port `0` + `mkdtempSync` DBs/vault; Playwright: `127.0.0.1:27068` (`ROSO_AI_MOCK=1`)                                | Isolated ephemeral fixtures only                         |

## Retrospective

Record incident narratives in [Retrospective.md](Retrospective.md); promote recurring project constraints to `Invariants` above and enforceable safeguards to tests/hooks.
