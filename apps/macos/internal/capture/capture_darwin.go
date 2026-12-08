//go:build darwin

package capture

import (
	"os"
	"os/exec"
	"path/filepath"
)

// DefaultSource selects the native Swift ScreenCaptureKit binary when built, or synthetic fallback.
func DefaultSource() Source {
	if os.Getenv("ROSO_CAPTURE_SOURCE") == "synthetic" {
		return NewSyntheticSource()
	}
	if custom := os.Getenv("ROSO_CAPTURE_BIN"); custom != "" {
		if _, err := os.Stat(custom); err == nil {
			return &SubprocessSource{BinaryPath: custom}
		}
	}
	candidates := []string{
		filepath.Join("swift", ".build", "release", "roso-audio-capture"),
		filepath.Join("swift", ".build", "debug", "roso-audio-capture"),
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return &SubprocessSource{BinaryPath: c}
		}
	}
	if path, err := exec.LookPath("roso-audio-capture"); err == nil {
		return &SubprocessSource{BinaryPath: path}
	}
	return NewSyntheticSource()
}

// OpenScreenCapturePreferences opens macOS System Settings to Screen & System Audio Recording.
func OpenScreenCapturePreferences() error {
	if os.Getenv("ROSO_NO_GUI_OPEN") == "1" {
		return nil
	}
	return exec.Command(
		"open",
		"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
	).Start()
}
