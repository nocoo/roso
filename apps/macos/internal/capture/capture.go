package capture

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"time"
)

const (
	TrackMic    byte = 0x01
	TrackRemote byte = 0x02
	TargetRate  int  = 16000
)

// NormalizeMode validates capture mode ("dual", "mic", or "remote"), defaulting unknown values to "dual".
func NormalizeMode(mode string) string {
	switch mode {
	case "mic", "remote", "dual":
		return mode
	default:
		return "dual"
	}
}

// NormalizeAecMode validates acoustic echo cancellation mode ("auto", "on", or "off"), defaulting to "auto".
func NormalizeAecMode(mode string) string {
	switch mode {
	case "auto", "on", "off":
		return mode
	default:
		return "auto"
	}
}

// Frame carries a single 16kHz mono PCM16 chunk for either mic or remote system audio.
type Frame struct {
	Track   byte
	Samples []int16
}

// Source produces dual-track or mic-only 16kHz mono PCM16 frames until ctx is canceled.
type Source interface {
	Name() string
	Stream(ctx context.Context, mode string, out chan<- Frame) error
}

// BidirectionalSource extends Source with echo-free playback command forwarding.
type BidirectionalSource interface {
	Source
	SupportsPlayback() bool
	StreamWithPlayback(ctx context.Context, mode string, out chan<- Frame, playbackIn <-chan []byte) error
}

// AecStreamSource allows passing per-stream AEC mode overrides ("auto" | "on" | "off").
type AecStreamSource interface {
	StreamWithAecPlayback(
		ctx context.Context,
		mode string,
		aecMode string,
		out chan<- Frame,
		playbackIn <-chan []byte,
	) error
}

// RawPacketSource streams wire-ready [trackByte][Int16LE...] packets directly without []int16 re-encoding.
type RawPacketSource interface {
	StreamRawPackets(
		ctx context.Context,
		mode string,
		aecMode string,
		out chan<- []byte,
		playbackIn <-chan []byte,
	) error
}

// EncodeBinaryPacket serializes a frame into [trackByte][Int16LE...] wire format.
func EncodeBinaryPacket(track byte, samples []int16) []byte {
	buf := make([]byte, 1+len(samples)*2)
	buf[0] = track
	for i, s := range samples {
		binary.LittleEndian.PutUint16(buf[1+i*2:], uint16(s))
	}
	return buf
}

// ResampleMonoLinear resamples mono float32 audio [-1.0, 1.0] from srcRate to dstRate Int16 PCM.
func ResampleMonoLinear(input []float32, srcRate int, dstRate int) []int16 {
	if len(input) == 0 || srcRate <= 0 || dstRate <= 0 {
		return nil
	}
	if srcRate == dstRate {
		out := make([]int16, len(input))
		for i, v := range input {
			out[i] = floatToPCM16(v)
		}
		return out
	}

	ratio := float64(srcRate) / float64(dstRate)
	outLen := int(math.Max(1, math.Floor(float64(len(input))/ratio)))
	out := make([]int16, outLen)
	last := len(input) - 1

	for i := 0; i < outLen; i++ {
		pos := float64(i) * ratio
		idx := int(math.Floor(pos))
		frac := float32(pos - float64(idx))
		a := input[idx]
		b := a
		if idx+1 <= last {
			b = input[idx+1]
		}
		out[i] = floatToPCM16(a + (b-a)*frac)
	}
	return out
}

func floatToPCM16(v float32) int16 {
	scaled := float64(v) * 32767.0
	if scaled > 32767.0 {
		return 32767
	}
	if scaled < -32768.0 {
		return -32768
	}
	return int16(math.Round(scaled))
}

// SyntheticSource emits deterministic 16kHz sine frames for testing and headless environments.
type SyntheticSource struct {
	Interval    time.Duration
	FrameLength int
}

func NewSyntheticSource() *SyntheticSource {
	return &SyntheticSource{
		Interval:    20 * time.Millisecond,
		FrameLength: 320,
	}
}

func (s *SyntheticSource) Name() string {
	return "synthetic-16k"
}

func (s *SyntheticSource) Stream(ctx context.Context, mode string, out chan<- Frame) error {
	mode = NormalizeMode(mode)
	interval := s.Interval
	if interval <= 0 {
		interval = 20 * time.Millisecond
	}
	n := s.FrameLength
	if n <= 0 {
		n = 320
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	step := 0
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			step++
			if mode != "remote" {
				mic := make([]int16, n)
				for i := 0; i < n; i++ {
					mic[i] = int16(math.Sin(float64(i+step*13)*0.18) * 4800)
				}
				select {
				case out <- Frame{Track: TrackMic, Samples: mic}:
				case <-ctx.Done():
					return nil
				}
			}

			if mode != "mic" {
				rem := make([]int16, n)
				for i := 0; i < n; i++ {
					rem[i] = int16(math.Sin(float64(i+step*17)*0.11) * 5200)
				}
				select {
				case out <- Frame{Track: TrackRemote, Samples: rem}:
				case <-ctx.Done():
					return nil
				}
			}
		}
	}
}

// ReadFramedStream parses [track:1B][payloadBytes:uint32LE][Int16LE...] packets from an io.Reader.
func ReadFramedStream(ctx context.Context, r io.Reader, out chan<- Frame) error {
	br := bufio.NewReaderSize(r, 32*1024)
	var header [5]byte

	for {
		if ctx.Err() != nil {
			return nil
		}
		if _, err := io.ReadFull(br, header[:]); err != nil {
			if errors.Is(err, io.EOF) || ctx.Err() != nil {
				return nil
			}
			return err
		}
		track := header[0]
		byteLen := binary.LittleEndian.Uint32(header[1:5])
		if byteLen == 0 || byteLen > 1024*1024 || byteLen%2 != 0 {
			return errors.New("invalid capture frame length")
		}
		payload := make([]byte, byteLen)
		if _, err := io.ReadFull(br, payload); err != nil {
			return err
		}
		samples := make([]int16, int(byteLen)/2)
		for i := range samples {
			samples[i] = int16(binary.LittleEndian.Uint16(payload[i*2:]))
		}
		select {
		case out <- Frame{Track: track, Samples: samples}:
		case <-ctx.Done():
			return nil
		}
	}
}

// ReadFramedRawStream parses [track:1B][payloadBytes:uint32LE][Int16LE...] packets directly into
// wire-ready [track:1B][Int16LE...] WebSocket binary frames without intermediate []int16 allocation.
func ReadFramedRawStream(ctx context.Context, r io.Reader, out chan<- []byte) error {
	br := bufio.NewReaderSize(r, 32*1024)
	var header [5]byte

	for {
		if ctx.Err() != nil {
			return nil
		}
		if _, err := io.ReadFull(br, header[:]); err != nil {
			if errors.Is(err, io.EOF) || ctx.Err() != nil {
				return nil
			}
			return err
		}
		track := header[0]
		byteLen := binary.LittleEndian.Uint32(header[1:5])
		if byteLen == 0 || byteLen > 1024*1024 || byteLen%2 != 0 {
			return errors.New("invalid capture frame length")
		}
		pkt := make([]byte, 1+int(byteLen))
		pkt[0] = track
		if _, err := io.ReadFull(br, pkt[1:]); err != nil {
			return err
		}
		select {
		case out <- pkt:
		case <-ctx.Done():
			return nil
		}
	}
}

// SubprocessSource runs the native Swift ScreenCaptureKit/CoreAudio helper binary.
type SubprocessSource struct {
	BinaryPath string
	AecMode    string
}

func (s *SubprocessSource) Name() string {
	return "screencapturekit-swift"
}

func (s *SubprocessSource) SupportsPlayback() bool {
	return true
}

func (s *SubprocessSource) ResolveAecMode(requested string) string {
	if requested != "" {
		return NormalizeAecMode(requested)
	}
	if s.AecMode != "" {
		return NormalizeAecMode(s.AecMode)
	}
	return NormalizeAecMode(os.Getenv("ROSO_AEC_MODE"))
}

func (s *SubprocessSource) Stream(ctx context.Context, mode string, out chan<- Frame) error {
	return s.StreamWithAecPlayback(ctx, mode, "", out, nil)
}

func (s *SubprocessSource) StreamWithPlayback(
	ctx context.Context,
	mode string,
	out chan<- Frame,
	playbackIn <-chan []byte,
) error {
	return s.StreamWithAecPlayback(ctx, mode, "", out, playbackIn)
}

func (s *SubprocessSource) StreamWithAecPlayback(
	ctx context.Context,
	mode string,
	aecMode string,
	out chan<- Frame,
	playbackIn <-chan []byte,
) error {
	mode = NormalizeMode(mode)
	resolvedAec := s.ResolveAecMode(aecMode)
	cmd := exec.CommandContext(ctx, s.BinaryPath, "--mode", mode, "--aec", resolvedAec)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	var stdin io.WriteCloser
	if playbackIn != nil {
		stdin, err = cmd.StdinPipe()
		if err != nil {
			return err
		}
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	if stdin != nil && playbackIn != nil {
		go func() {
			defer stdin.Close()
			for {
				select {
				case <-ctx.Done():
					return
				case pkt, ok := <-playbackIn:
					if !ok {
						return
					}
					if len(pkt) == 0 {
						continue
					}
					if _, wErr := stdin.Write(pkt); wErr != nil {
						return
					}
				}
			}
		}()
	}
	readErr := ReadFramedStream(ctx, stdout, out)
	_ = cmd.Wait()
	if ctx.Err() != nil {
		return nil
	}
	return readErr
}

func (s *SubprocessSource) StreamRawPackets(
	ctx context.Context,
	mode string,
	aecMode string,
	out chan<- []byte,
	playbackIn <-chan []byte,
) error {
	mode = NormalizeMode(mode)
	resolvedAec := s.ResolveAecMode(aecMode)
	cmd := exec.CommandContext(ctx, s.BinaryPath, "--mode", mode, "--aec", resolvedAec)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	var stdin io.WriteCloser
	if playbackIn != nil {
		stdin, err = cmd.StdinPipe()
		if err != nil {
			return err
		}
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	if stdin != nil && playbackIn != nil {
		go func() {
			defer stdin.Close()
			for {
				select {
				case <-ctx.Done():
					return
				case pkt, ok := <-playbackIn:
					if !ok {
						return
					}
					if len(pkt) == 0 {
						continue
					}
					if _, wErr := stdin.Write(pkt); wErr != nil {
						return
					}
				}
			}
		}()
	}
	readErr := ReadFramedRawStream(ctx, stdout, out)
	_ = cmd.Wait()
	if ctx.Err() != nil {
		return nil
	}
	return readErr
}
