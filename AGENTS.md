# Rosō

Local-first personal meeting management workspace with a React/Basalt MVVM web UI, a Node/SQLite daemon, and a `roso` CLI over a user-owned Markdown and audio vault.
Docs: [README.md](README.md) · [Architecture](docs/01-architecture.md) · [Audio & AI Pipeline](docs/02-audio-and-ai-pipeline.md) · [Quality & Self-Eval](docs/03-quality-and-self-eval.md) · [Retrospective](Retrospective.md)

## Commands

Run from root with Node >= 26 (`v26.14.0`) and pnpm (`12.18.0`). Env names live in `.env.example`.

```sh
pnpm install --frozen-lockfile   # preserve pnpm-lock.yaml for CI supply-chain checks
pnpm run hooks:install           # point core.hooksPath to .githooks/ once per clone
pnpm run dev                     # Vite dev UI (default 127.0.0.1:7083)
pnpm run daemon                  # Node HTTP/WS daemon (default 127.0.0.1:37083)
pnpm run roso -- --help          # local CLI entry
pnpm run check                   # S2 Biome (0 warnings) + S1 tsc --noEmit
pnpm run test:unit               # L1: ViewModels, shared Markdown, store, providers
pnpm run test:integration        # L3: real daemon HTTP + SQLite vault + CLI
pnpm run build                   # B1: Vite production bundle (dist/)
pnpm run test:e2e                # L4: Desktop Chromium smoke against built dist/
```

## Invariants

- User-selected vault files (`audio/*.wav`, `context.md`, `transcript.md`, `workspace.md`, `notes.md`) are the source of truth; `.roso/index.sqlite` is an index cache.
- Maintain strict MVVM separation: keep DOM/JSX out of `src/web/viewmodels/` and network/persistence out of `src/web/views/*.tsx`.
- Keep STT and LLM providers behind `src/server/providers.ts` interfaces; default translation off (`enabled: false`) until opted in by the user.
- Never point automated tests at a daily vault directory or daily ports; Node tests use `mkdtempSync` and port `0`, and Playwright uses `127.0.0.1:27083` with `ROSO_AI_MOCK=1`.
- Never build inside `test:e2e` or start a separate dev server before Playwright; `scripts/browser-server.ts` serves pre-built `dist/`.
- Keep API keys out of Git and vault Markdown files; run `git diff --check` before committing.

## Quality & Local Gates

Follows `system1-quality`; CI slot definitions live in `.github/workflows/quality-slots.yml` (`quality / Z1: Gate` required on `main`). Status vocabulary: `enforced`, `planned`, `manual`, `N/A`.

- **Exceptions / gaps**: `L2 Runtime` is `N/A` (plain Node.js runtime); macOS Helper and self-eval replay scripts are `planned` ([03-quality-and-self-eval.md](docs/03-quality-and-self-eval.md)).
- **L1 coverage scope**: 90% lines / 85% branches / 90% functions on core logic, ViewModels, and server modules (excludes `.tsx`, `use*` hooks, `types.ts`, `src/cli/`, `src/server/index.ts`).
- **Local hooks**: `pnpm run hooks:install` activates `.githooks/`; `pre-commit` checks staged index snapshots (`S2/S1/L1/G1`), and `pre-push` checks pushed OIDs (`B1/L3/G2`).

## Resources & Isolation

| Lane  | Endpoint / State                                                                 | Boundary                                      |
| ----- | -------------------------------------------------------------------------------- | --------------------------------------------- |
| Dev   | `127.0.0.1:7083` (Web), `127.0.0.1:37083` (Daemon), `ROSO_WORKSPACE_DIR`         | Daily personal vault; never target from tests |
| Tests | Node: port `0` + `mkdtempSync`; Playwright: `127.0.0.1:27083` (`ROSO_AI_MOCK=1`) | Isolated ephemeral fixtures only              |

## Retrospective

Record incident narratives in [Retrospective.md](Retrospective.md); promote recurring project constraints to `Invariants` above and enforceable safeguards to tests/hooks.
