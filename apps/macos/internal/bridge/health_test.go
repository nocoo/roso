package bridge

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/nocoo/roso/apps/macos/internal/capture"
)

func TestIsAllowedOrigin(t *testing.T) {
	cases := []struct {
		origin string
		want   bool
	}{
		{"", true},
		{"http://127.0.0.1:7068", true},
		{"http://localhost:7068", true},
		{"https://roso.dev.hexly.ai", true},
		{"https://roso.work.hexly.ai", true},
		{"https://evil.example", false},
		{"://bad-url", false},
	}

	for _, tc := range cases {
		if got := IsAllowedOrigin(tc.origin); got != tc.want {
			t.Fatalf("IsAllowedOrigin(%q) = %v, want %v", tc.origin, got, tc.want)
		}
	}
}

func TestHealthAndPermissionsEndpoints(t *testing.T) {
	_ = os.Setenv("ROSO_NO_GUI_OPEN", "1")
	defer os.Unsetenv("ROSO_NO_GUI_OPEN")

	handler := NewHandlerWithSource(capture.NewSyntheticSource())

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
		Engine string   `json:"engine"`
		Tracks []string `json:"tracks"`
		Aec    string   `json:"aec"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("failed to decode body: %v", err)
	}
	if payload.Status != "ok" || payload.Helper != "roso-macos" || len(payload.Tracks) != 2 || payload.Aec != "none" {
		t.Fatalf("unexpected health payload: %+v", payload)
	}

	swiftRec := httptest.NewRecorder()
	NewHandlerWithSource(&capture.SubprocessSource{}).ServeHTTP(swiftRec, req)
	var swiftHealth struct {
		Aec string `json:"aec"`
	}
	if err := json.Unmarshal(swiftRec.Body.Bytes(), &swiftHealth); err != nil {
		t.Fatalf("decode swift health failed: %v", err)
	}
	if swiftHealth.Aec != "webrtc-aec3" {
		t.Fatalf("expected aec=webrtc-aec3 for SubprocessSource, got %q", swiftHealth.Aec)
	}

	permReq := httptest.NewRequest(http.MethodPost, "/open-permissions", nil)
	permRec := httptest.NewRecorder()
	handler.ServeHTTP(permRec, permReq)
	if permRec.Code != http.StatusOK {
		t.Fatalf("expected 200 from /open-permissions, got %d", permRec.Code)
	}

	evilReq := httptest.NewRequest(http.MethodGet, "/health", nil)
	evilReq.Header.Set("Origin", "https://evil.example")
	evilRec := httptest.NewRecorder()
	handler.ServeHTTP(evilRec, evilReq)
	if evilRec.Code != http.StatusForbidden {
		t.Fatalf("expected status 403 for evil origin, got %d", evilRec.Code)
	}
}

func TestWebSocketDualTrackBinaryStream(t *testing.T) {
	src := &capture.SyntheticSource{
		Interval:    5 * time.Millisecond,
		FrameLength: 80,
	}
	srv := httptest.NewServer(NewHandlerWithSource(src))
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))

	wsKey := base64.StdEncoding.EncodeToString([]byte("roso-test-nonce!"))
	handshake := "GET /stream?mode=dual HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Origin: https://roso.dev.hexly.ai\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: " + wsKey + "\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"

	if _, err := conn.Write([]byte(handshake)); err != nil {
		t.Fatalf("write handshake failed: %v", err)
	}

	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		t.Fatalf("expected 101 Switching Protocols, got %q (%v)", statusLine, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("failed reading headers: %v", err)
		}
		if line == "\r\n" {
			break
		}
	}

	var sawMic, sawRemote bool
	for i := 0; i < 6 && (!sawMic || !sawRemote); i++ {
		var hdr [2]byte
		if _, err := io.ReadFull(br, hdr[:]); err != nil {
			t.Fatalf("read ws frame header failed: %v", err)
		}
		opcode := hdr[0] & 0x0f
		if opcode != 0x02 {
			t.Fatalf("expected binary opcode 0x02, got 0x%x", opcode)
		}
		length := int(hdr[1] & 0x7f)
		if length == 126 {
			var ext [2]byte
			if _, err := io.ReadFull(br, ext[:]); err != nil {
				t.Fatalf("read ext length failed: %v", err)
			}
			length = int(binary.BigEndian.Uint16(ext[:]))
		}
		payload := make([]byte, length)
		if _, err := io.ReadFull(br, payload); err != nil {
			t.Fatalf("read ws payload failed: %v", err)
		}
		if len(payload) != 1+80*2 {
			t.Fatalf("expected 161 byte packet, got %d", len(payload))
		}
		if payload[0] == capture.TrackMic {
			sawMic = true
		}
		if payload[0] == capture.TrackRemote {
			sawRemote = true
		}
	}

	if !sawMic || !sawRemote {
		t.Fatalf("expected both mic and remote WS frames, got mic=%v remote=%v", sawMic, sawRemote)
	}
}

type fakeBidiSource struct {
	received chan []byte
	lastMode chan string
}

func (f *fakeBidiSource) Name() string           { return "fake-bidi" }
func (f *fakeBidiSource) SupportsPlayback() bool { return true }
func (f *fakeBidiSource) Stream(ctx context.Context, mode string, out chan<- capture.Frame) error {
	return f.StreamWithPlayback(ctx, mode, out, nil)
}
func (f *fakeBidiSource) StreamWithPlayback(
	ctx context.Context,
	mode string,
	_ chan<- capture.Frame,
	playbackIn <-chan []byte,
) error {
	if f.lastMode != nil {
		select {
		case f.lastMode <- mode:
		default:
		}
	}
	for {
		select {
		case <-ctx.Done():
			return nil
		case pkt, ok := <-playbackIn:
			if !ok {
				return nil
			}
			f.received <- pkt
		}
	}
}

func TestWebSocketBidirectionalPlaybackForwarding(t *testing.T) {
	src := &fakeBidiSource{
		received: make(chan []byte, 4),
		lastMode: make(chan string, 4),
	}
	handler := NewHandlerWithSource(src)

	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	var health struct {
		Playback bool `json:"playback"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode health failed: %v", err)
	}
	if !health.Playback {
		t.Fatalf("expected playback=true for BidirectionalSource")
	}

	srv := httptest.NewServer(handler)
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))

	wsKey := base64.StdEncoding.EncodeToString([]byte("roso-bidi-nonce!"))
	handshake := "GET /stream?mode=remote HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Origin: http://127.0.0.1:7068\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: " + wsKey + "\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := conn.Write([]byte(handshake)); err != nil {
		t.Fatalf("write handshake failed: %v", err)
	}

	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		t.Fatalf("expected 101, got %q (%v)", statusLine, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read header failed: %v", err)
		}
		if line == "\r\n" {
			break
		}
	}

	select {
	case gotMode := <-src.lastMode:
		if gotMode != "remote" {
			t.Fatalf("expected mode=remote forwarded to source, got %q", gotMode)
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("timed out waiting for mode forwarding")
	}

	// Send masked binary frame: flush command [0x12]
	mask := [4]byte{0x11, 0x22, 0x33, 0x44}
	frame := []byte{0x82, 0x81, mask[0], mask[1], mask[2], mask[3], 0x12 ^ mask[0]}
	if _, err := conn.Write(frame); err != nil {
		t.Fatalf("write binary frame failed: %v", err)
	}

	select {
	case pkt := <-src.received:
		if len(pkt) != 1 || pkt[0] != 0x12 {
			t.Fatalf("unexpected playback payload: %v", pkt)
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("timed out waiting for playback packet")
	}
}
