//go:build !darwin

package capture

// DefaultSource returns the cross-platform synthetic 16kHz PCM source on non-macOS hosts.
func DefaultSource() Source {
	return NewSyntheticSource()
}

// OpenScreenCapturePreferences is a no-op outside macOS.
func OpenScreenCapturePreferences() error {
	return nil
}
