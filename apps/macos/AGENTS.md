# Rosō macOS Helper (`apps/macos`)

Native macOS audio helper subproject (Go `1.27` + planned Swift `ScreenCaptureKit` / `CoreAudio` via MyGo), independent from `apps/web`.

## Commands

```sh
go test -v ./...   # L1: Unit (macOS)
go build ./...     # verify Go compilation
gofmt -l .         # S2: Lint (macOS) check-only
```

## Invariants

- Bind HTTP/WS bridge only to `127.0.0.1` and validate browser `Origin` via `internal/bridge/health.go`.
- Stream `mic` and `remote` audio as independent `16 kHz / Int16LE` tracks rather than flattening into mono.
