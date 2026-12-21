package capture

import (
	"bytes"
	"context"
	"encoding/binary"
	"testing"
	"time"
)

func TestEncodeBinaryPacketAndResample(t *testing.T) {
	pkt := EncodeBinaryPacket(TrackRemote, []int16{1000, -1000})
	if len(pkt) != 5 || pkt[0] != TrackRemote {
		t.Fatalf("unexpected packet header: %v", pkt)
	}
	s0 := int16(binary.LittleEndian.Uint16(pkt[1:3]))
	s1 := int16(binary.LittleEndian.Uint16(pkt[3:5]))
	if s0 != 1000 || s1 != -1000 {
		t.Fatalf("unexpected decoded samples: %d, %d", s0, s1)
	}

	if got := ResampleMonoLinear(nil, 48000, 16000); got != nil {
		t.Fatalf("expected nil for empty input")
	}

	same := ResampleMonoLinear([]float32{0.5, -1.5, 1.5}, 16000, 16000)
	if len(same) != 3 || same[1] != -32768 || same[2] != 32767 {
		t.Fatalf("unexpected clamped 16k output: %v", same)
	}

	src48k := make([]float32, 480)
	for i := range src48k {
		src48k[i] = 0.25
	}
	down := ResampleMonoLinear(src48k, 48000, 16000)
	if len(down) != 160 {
		t.Fatalf("expected 160 samples after 48k->16k downsample, got %d", len(down))
	}
}

func TestSyntheticSourceAndFramedReader(t *testing.T) {
	src := &SyntheticSource{Interval: 5 * time.Millisecond, FrameLength: 160}
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Millisecond)
	defer cancel()

	ch := make(chan Frame, 32)
	if err := src.Stream(ctx, "dual", ch); err != nil {
		t.Fatalf("SyntheticSource.Stream failed: %v", err)
	}

	var sawMic, sawRemote bool
	close(ch)
	for f := range ch {
		if f.Track == TrackMic {
			sawMic = true
		}
		if f.Track == TrackRemote {
			sawRemote = true
		}
	}
	if !sawMic || !sawRemote {
		t.Fatalf("expected both mic and remote frames in dual mode, got mic=%v remote=%v", sawMic, sawRemote)
	}

	// Test ReadFramedStream
	var streamBuf bytes.Buffer
	streamBuf.WriteByte(TrackMic)
	_ = binary.Write(&streamBuf, binary.LittleEndian, uint32(4))
	_ = binary.Write(&streamBuf, binary.LittleEndian, int16(321))
	_ = binary.Write(&streamBuf, binary.LittleEndian, int16(-321))

	framedOut := make(chan Frame, 4)
	if err := ReadFramedStream(context.Background(), &streamBuf, framedOut); err != nil {
		t.Fatalf("ReadFramedStream failed: %v", err)
	}
	got := <-framedOut
	if got.Track != TrackMic || len(got.Samples) != 2 || got.Samples[0] != 321 || got.Samples[1] != -321 {
		t.Fatalf("unexpected framed output: %+v", got)
	}

	// Test ReadFramedRawStream zero-reencode wire packet path
	var rawBuf bytes.Buffer
	rawBuf.WriteByte(TrackRemote)
	_ = binary.Write(&rawBuf, binary.LittleEndian, uint32(4))
	_ = binary.Write(&rawBuf, binary.LittleEndian, int16(777))
	_ = binary.Write(&rawBuf, binary.LittleEndian, int16(-777))

	rawOut := make(chan []byte, 4)
	if err := ReadFramedRawStream(context.Background(), &rawBuf, rawOut); err != nil {
		t.Fatalf("ReadFramedRawStream failed: %v", err)
	}
	rawPkt := <-rawOut
	if len(rawPkt) != 5 || rawPkt[0] != TrackRemote {
		t.Fatalf("unexpected raw wire packet header: %v", rawPkt)
	}
	if int16(binary.LittleEndian.Uint16(rawPkt[1:3])) != 777 || int16(binary.LittleEndian.Uint16(rawPkt[3:5])) != -777 {
		t.Fatalf("unexpected raw wire packet samples: %v", rawPkt)
	}
}

func TestNormalizeAecModeAndResolution(t *testing.T) {
	if NormalizeAecMode("auto") != "auto" ||
		NormalizeAecMode("on") != "on" ||
		NormalizeAecMode("off") != "off" ||
		NormalizeAecMode("bogus") != "auto" {
		t.Fatalf("unexpected NormalizeAecMode behavior")
	}

	t.Setenv("ROSO_AEC_MODE", "on")
	src := &SubprocessSource{BinaryPath: "dummy"}
	if got := src.ResolveAecMode(""); got != "on" {
		t.Fatalf("expected env fallback aec=on, got %q", got)
	}
	if got := src.ResolveAecMode("off"); got != "off" {
		t.Fatalf("expected explicit request aec=off, got %q", got)
	}
	src.AecMode = "auto"
	if got := src.ResolveAecMode(""); got != "auto" {
		t.Fatalf("expected struct field aec=auto, got %q", got)
	}
}

func TestNormalizeModeAndSingleTrackStreams(t *testing.T) {
	if NormalizeMode("remote") != "remote" || NormalizeMode("mic") != "mic" || NormalizeMode("dual") != "dual" || NormalizeMode("") != "dual" {
		t.Fatalf("unexpected NormalizeMode behavior")
	}

	src := &SyntheticSource{Interval: 5 * time.Millisecond, FrameLength: 160}

	for _, tc := range []struct {
		mode       string
		wantMic    bool
		wantRemote bool
	}{
		{"remote", false, true},
		{"mic", true, false},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 35*time.Millisecond)
		ch := make(chan Frame, 32)
		if err := src.Stream(ctx, tc.mode, ch); err != nil {
			cancel()
			t.Fatalf("Stream(%q) failed: %v", tc.mode, err)
		}
		cancel()
		close(ch)
		var sawMic, sawRemote bool
		for f := range ch {
			if f.Track == TrackMic {
				sawMic = true
			}
			if f.Track == TrackRemote {
				sawRemote = true
			}
		}
		if sawMic != tc.wantMic || sawRemote != tc.wantRemote {
			t.Fatalf("mode=%q got mic=%v remote=%v, want mic=%v remote=%v", tc.mode, sawMic, sawRemote, tc.wantMic, tc.wantRemote)
		}
	}
}
