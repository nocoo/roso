# Rosō macOS Helper (`apps/macos`)

Native macOS audio helper subproject (Go `1.27` loopback HTTP/WS bridge + Swift 6 `ScreenCaptureKit` / `CoreAudio` capture engine + Rust `aec/` WebRTC AEC3 staticlib), independent from `apps/web`.

## Commands

```sh
go test -v ./...                   # L1: Unit (macOS) bridge, resampler, framed stream
go build ./...                     # verify Go compilation
gofmt -l .                         # S2: Lint (macOS) check-only
pnpm run macos:aec:test            # test Rust WebRTC AEC3 staticlib (apps/macos/aec)
pnpm run macos:build:capture       # compile Rust AEC3 + Swift ScreenCaptureKit/CoreAudio helper on macOS 15+
```

## Invariants

- Bind HTTP/WS bridge only to `127.0.0.1` and validate browser `Origin` via `internal/bridge/health.go`.
- Stream `mic` (`0x01`) and `remote` (`0x02`) audio as independent `16 kHz / Int16LE` WebSocket binary frames rather than flattening into mono.
