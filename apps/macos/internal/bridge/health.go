package bridge

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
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
		strings.HasSuffix(host, ".dev.hexly.ai")
}

// NewHandler creates the loopback bridge HTTP handler for health and permission status.
func NewHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		if !IsAllowedOrigin(r.Header.Get("Origin")) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status": "ok",
			"helper": "roso-macos",
			"tracks": []string{"mic", "remote"},
		})
	})
	return mux
}
