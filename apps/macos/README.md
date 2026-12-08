# Rosō Audio Helper (macOS)

Independent macOS audio capture helper package in the `roso` monorepo, built with Go (`1.27`) and native Swift `ScreenCaptureKit` & `CoreAudio` capture to stream isolated `mic` + `remote` PCM tracks over a loopback HTTP/WS bridge (`127.0.0.1:47068`).

## Commands

```sh
go test -v ./...
go build ./...
gofmt -l .
```

Architecture specification: [02-audio-and-ai-pipeline.md](../../docs/02-audio-and-ai-pipeline.md)
