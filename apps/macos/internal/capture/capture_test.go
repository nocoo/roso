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
}
