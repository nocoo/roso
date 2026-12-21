package bridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/nocoo/roso/apps/macos/internal/capture"
)

// IsAllowedOrigin validates browser origins allowed to connect to the loopback bridge.
func IsAllowedOrigin(origin string) bool {
	if origin == "" {
		return true
	}
	parsed, err := url.Parse(origin)
	if err != nil {
		return false
	}
	host := parsed.Hostname()
	return host == "127.0.0.1" ||
		host == "localhost" ||
		host == "::1" ||
		strings.HasSuffix(host, ".dev.hexly.ai") ||
		strings.HasSuffix(host, ".work.hexly.ai")
}

// NewHandler creates the loopback bridge HTTP/WS handler using the platform default audio source.
func NewHandler() http.Handler {
	return NewHandlerWithSource(capture.DefaultSource())
}

// NewHandlerWithSource creates the loopback bridge HTTP/WS handler with an explicit capture source.
func NewHandlerWithSource(src capture.Source) http.Handler {
	if src == nil {
		src = capture.NewSyntheticSource()
	}

	mux := http.NewServeMux()
	bidiSrc, hasBidi := src.(capture.BidirectionalSource)
	supportsPlayback := hasBidi && bidiSrc.SupportsPlayback()
	aecEngine := "none"
	if src.Name() == "screencapturekit-swift" {
		aecEngine = "webrtc-aec3"
	}

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		if !IsAllowedOrigin(r.Header.Get("Origin")) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":   "ok",
			"helper":   "roso-macos",
			"engine":   src.Name(),
			"tracks":   []string{"mic", "remote"},
			"playback": supportsPlayback,
			"aec":      aecEngine,
		})
	})

	mux.HandleFunc("POST /open-permissions", func(w http.ResponseWriter, r *http.Request) {
		if !IsAllowedOrigin(r.Header.Get("Origin")) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		err := capture.OpenScreenCapturePreferences()
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})

	mux.HandleFunc("GET /stream", func(w http.ResponseWriter, r *http.Request) {
		if !IsAllowedOrigin(r.Header.Get("Origin")) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		ws, err := upgradeWebSocket(w, r)
		if err != nil {
			return
		}
		defer ws.Close()

		mode := capture.NormalizeMode(r.URL.Query().Get("mode"))
		aecMode := r.URL.Query().Get("aec")

		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()

		var playbackIn chan []byte
		if supportsPlayback {
			playbackIn = make(chan []byte, 64)
		}

		go func() {
			ws.ReadUntilCloseWithHandler(func(payload []byte) {
				if playbackIn == nil {
					return
				}
				select {
				case playbackIn <- payload:
				default:
					// Drop stale audio packet if playback queue is saturated
				}
			})
			cancel()
			if playbackIn != nil {
				close(playbackIn)
			}
		}()

		if rawSrc, ok := src.(capture.RawPacketSource); ok {
			packets := make(chan []byte, 64)
			go func() {
				_ = rawSrc.StreamRawPackets(ctx, mode, aecMode, packets, playbackIn)
				close(packets)
			}()
			for pkt := range packets {
				if err := ws.WriteBinary(pkt); err != nil {
					cancel()
					return
				}
			}
			return
		}

		frames := make(chan capture.Frame, 64)
		go func() {
			if aecSrc, ok := src.(capture.AecStreamSource); ok {
				_ = aecSrc.StreamWithAecPlayback(ctx, mode, aecMode, frames, playbackIn)
			} else if supportsPlayback {
				_ = bidiSrc.StreamWithPlayback(ctx, mode, frames, playbackIn)
			} else {
				_ = src.Stream(ctx, mode, frames)
			}
			close(frames)
		}()

		for frame := range frames {
			pkt := capture.EncodeBinaryPacket(frame.Track, frame.Samples)
			if err := ws.WriteBinary(pkt); err != nil {
				cancel()
				return
			}
		}
	})

	return mux
}
