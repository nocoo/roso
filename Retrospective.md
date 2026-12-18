# Retrospective

Accident narratives for this repo.

事故经过与根因只记在本文件；一次性事故到此为止。会复发的项目约束可往已有 `AGENTS.md` 追加一行；跨项目经验归全局规则，可确定性验证的预防措施落到测试或 hook。

## YYYY-MM-DD: {title}

- **What:**
- **Why:**
- **Follow-up:** {AGENTS.md rule / hook or test / none}

## 2026-12-08: Design prototype background looked muddy

- **What:** The light theme of `docs/design` read as grey and dirty across two rounds of feedback, despite near-identical colours to Mico.
- **Why:** The aurora was painted on a `<canvas>` with radial gradients fading to `transparent` (transparent black, interpolated unpremultiplied, which greys the edges), marked as a glisse backdrop so glisse redrew panel faces from those pixels, and glisse's default sidebar tint is grey `rgb(227 226 225)`.
- **Follow-up:** none; the backdrop is now Mico's CSS aurora (premultiplied gradients), panels are a single glass layer with refraction off inside, and the sidebar tint is set explicitly.

## 2026-12-08: Selection-note status regressed from applied to pending under fast WebSocket completion

- **What:** Playwright E2E failed waiting for `已应用` even though the AI had already revised the transcript and updated `glossary.md`.
- **Why:** Fast tool execution emitted the `annotation_updated` (`status: 'applied'`) WebSocket event before the `POST /api/meetings/:id/annotations` HTTP `201` (`status: 'pending'`) response resolved in the browser, causing the late HTTP payload to overwrite `'applied'` back to `'pending'`.
- **Follow-up:** Enforced monotonic status progression (`pending < revising < applied`) in `apps/web/src/web/viewmodels/sessionState.ts` and covered out-of-order updates in `sessionState.test.ts`.

## 2026-12-08: Live dual-track replay hit HTTP-200 error envelopes and 30s stdio plugin timeout

- **What:** During live replay of a real historical dual-track `.m4a` recording, `group/workflow`'s local `raven-local` upstream was offline (`connection refused` after 34.8s), returning an HTTP 200 `{ error }` JSON envelope while `pptx-deck` timed out at 30s before its fallback slide builder could run.
- **Why:** `MagpieLlmProvider` only checked `!res.ok` and ignored inline `{ error }` objects on HTTP 200 responses, and `PluginHost.executeStdioPlugin` killed subprocesses at 30s, shorter than upstream gateway retry windows.
- **Follow-up:** Added inline `{ error }` detection in `apps/web/src/server/providers.ts` (tested in `providers.test.ts`) and raised the stdio plugin timeout to 90s in `apps/web/src/server/pluginHost.ts`.

## 2026-12-08: MAI streaming transcript deltas flashed one token at a time before snapping to a full paragraph

- **What:** During live recording, streaming transcription words popped in one fragment at a time (overwriting the previous fragment) and then abruptly turned into a full paragraph on turn completion.
- **Why:** `AzureMaiSttProvider.createStreamSession` treated `input_audio_transcription.delta` as a complete utterance string (`.trim()`ming and overwriting prior tokens) instead of accumulating incremental `delta` chunks per utterance, ignored `msg.intermediate` on `.intermediate` events, and lacked a `maxSpeechMs` cap in `SilenceSegmenter`.
- **Follow-up:** Accumulated per-utterance `deltas`, added `dedupeHypothesis` for `.intermediate` tails and a 15s `maxSpeechMs` cap in `apps/web/src/server/providers.ts`, introduced pure progressive chunk reconciliation (`reconcileStreamChunks`) with reveal/settle animations in `sessionState.ts`/`LiveView.tsx`/`styles.css`, and added regression coverage in `providers.test.ts` and `sessionState.test.ts`.

## 2026-12-08: GitHub Actions Pipeline failed on pnpm v12 Exec format error, corporate lockfile URLs, and missing Go/pnpm in macOS slot

- **What:** All JS slots in `quality-slots.yml` failed in `base-ci` `setup-js` with `OSError: [Errno 8] Exec format error: 'pnpm'`; `L1: Unit (macOS)` failed with `pnpm: command not found`; and `pnpm-lock.yaml` contained 184 corporate `ms-feed-25.pkgs.visualstudio.com` `tarball:` URLs.
- **Why:** `base-ci` `setup-js` installs pnpm with `npm install --global --ignore-scripts`, whereas `pnpm@12.18.0` relies on `preinstall`/`postinstall` (`node install.js`) to install its binary shim (unlike pure-JS `pnpm@11.x`); `L1: Unit (macOS)` invoked `pnpm run macos:test` without `setup-js` or `actions/setup-go`; and initial local lockfile generation inherited the corporate npm proxy's tarball URLs.
- **Follow-up:** Pinned CI `PNPM_VERSION` to `"11.29.0"`, upgraded `base-ci` to `v2026.26`, stripped corporate `tarball:` URLs from `pnpm-lock.yaml`, added `actions/setup-go` (`v7.1.0`) to Go jobs to run `gofmt`/`go vet`/`go test`/`go build` directly, and recorded the lockfile/pnpm invariant in `AGENTS.md`.

## 2026-12-18: SettingsView scrolled past the bottom into blank ContentIsland void

- **What:** Scrolling down on `/settings` or clicking a TableOfContents anchor produced dual scrollbars and scrolled the entire `SettingsView` header and body off the top into empty space inside `ContentIsland`.
- **Why:** Basalt's `<CodeBlock copyable>` renders an `sr-only` (`position: absolute`) status span, and `SettingsView`'s inner scroll container lacked `position: relative`; because `[data-basalt-island]` has `backdrop-filter: blur(...)` (creating a containing block) and `overflow-y: auto`, the `sr-only` span escaped the inner scroller and inflated `[data-basalt-island].scrollHeight` to `4408px`.
- **Follow-up:** Added `relative` + `overscroll-contain` + `-mx-3 px-3` shadow bleed gutters on inner scroll containers (`SettingsView`, `ActionsView`, `StatsView`, `LiveView`, `ReviewView`, `.roso-split-scroll`) without `overflow-hidden` on the parent wrapper (which would clip `<LayerCard>`'s left ring and `--basalt-shadow-card` shadow), and added E2E assertions in `apps/web/tests/browser/settings.spec.ts` checking both zero phantom `ContentIsland` scroll overflow and unclipped card shadow gutters.

## 2026-12-18: Post-meeting whiteboard runs failed after 135–144s on real long meetings

- **What:** Two live generations of `meeting-whiteboard` on a 52-minute / 158-turn meeting spent 93–101s on the primary LLM call plus 42–43s on repair (135–144s total) and then failed silently in the Review UI.
- **Why:** `buildSystemPrompt` omitted the exact JSON schema and enum literals (forcing the LLM to guess fields and emit 20KB / 6.5k tokens before failing Zod validation), `buildUserPrompt` serialized turns as verbose 58KB JSON (20k input tokens despite a 6k turn budget), calls ran without `reasoningEffort: 'low'`, repair truncated the broken JSON at 8KB, frontend polling stopped at 90s, and `ReviewView` hid failed whiteboard runs.
- **Follow-up:** Switched `apps/web/src/server/whiteboard/extract.ts` to an explicit compact JSON wire schema with `S1`/`T1` aliases, strict total prompt token budget (`4200` tokens), `reasoningEffort: 'low'`, lenient JSON + deterministic normalizer, and a fast-path rescue retry; surfaced elapsed time and failed-run retry banners in `ReviewView.tsx`; and added 158-turn budget, synonym coercion, truncated-JSON recovery, and timeout-rescue tests in `extract.test.ts`.
