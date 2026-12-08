package bridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestIsAllowedOrigin(t *testing.T) {
	cases := []struct {
		origin string
		want   bool
	}{
		{"", true},
		{"http://127.0.0.1:7083", true},
		{"http://localhost:7083", true},
		{"https://roso.dev.hexly.ai", true},
		{"https://evil.example", false},
		{"://bad-url", false},
	}

	for _, tc := range cases {
		if got := IsAllowedOrigin(tc.origin); got != tc.want {
			t.Fatalf("IsAllowedOrigin(%q) = %v, want %v", tc.origin, got, tc.want)
		}
	}
}

func TestHealthEndpoint(t *testing.T) {
	handler := NewHandler()

	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	req.Header.Set("Origin", "https://roso.dev.hexly.ai")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d", rec.Code)
	}

	var payload struct {
		Status string   `json:"status"`
		Helper string   `json:"helper"`
		Tracks []string `json:"tracks"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("failed to decode body: %v", err)
	}
	if payload.Status != "ok" || payload.Helper != "roso-macos" || len(payload.Tracks) != 2 {
		t.Fatalf("unexpected health payload: %+v", payload)
	}

	evilReq := httptest.NewRequest(http.MethodGet, "/health", nil)
	evilReq.Header.Set("Origin", "https://evil.example")
	evilRec := httptest.NewRecorder()
	handler.ServeHTTP(evilRec, evilReq)
	if evilRec.Code != http.StatusForbidden {
		t.Fatalf("expected status 403 for evil origin, got %d", evilRec.Code)
	}
}
