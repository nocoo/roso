use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

use sonora::config::{
    EchoCanceller, EchoCanceller3Config, HighPassFilter, TransparentModeType,
};
use sonora::{AudioProcessing, Config, StreamConfig};

const DEFAULT_STREAM_DELAY_MS: i32 = 40;

pub struct RosoAec {
    apm: AudioProcessing,
    sample_rate_hz: u32,
    frame_samples: usize,
    aggressive_suppression: bool,
    render_scratch: Vec<i16>,
    capture_scratch: Vec<i16>,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct RosoAecStats {
    pub delay_ms: i32,
    pub erl_db: f64,
    pub erle_db: f64,
    pub residual_echo_likelihood: f64,
    pub has_stats: bool,
}

pub struct RosoAecHandle {
    inner: RosoAec,
}

fn is_supported_sample_rate(rate: u32) -> bool {
    matches!(rate, 8_000 | 16_000 | 32_000 | 48_000)
}

fn build_apm(sample_rate_hz: u32, aggressive_suppression: bool) -> AudioProcessing {
    let stream_cfg = StreamConfig::new(sample_rate_hz, 1);
    let config = Config {
        high_pass_filter: Some(HighPassFilter::default()),
        echo_canceller: Some(EchoCanceller {
            enforce_high_pass_filtering: true,
            transparent_mode: TransparentModeType::default(),
        }),
        ..Default::default()
    };

    let mut builder = AudioProcessing::builder()
        .config(config)
        .capture_config(stream_cfg)
        .render_config(stream_cfg)
        .echo_detector(true);

    if aggressive_suppression {
        let mut aec3_cfg = EchoCanceller3Config::default();
        aec3_cfg.suppressor.nearend_tuning.max_dec_factor_lf = 0.25;
        aec3_cfg.suppressor.normal_tuning.max_dec_factor_lf = 0.25;
        builder = builder.echo_canceller3_config(aec3_cfg);
    }

    let mut apm = builder.build();
    let _ = apm.set_stream_delay_ms(DEFAULT_STREAM_DELAY_MS);
    apm
}

impl RosoAec {
    pub fn new(sample_rate_hz: u32, aggressive_suppression: bool) -> Option<Self> {
        if !is_supported_sample_rate(sample_rate_hz) {
            return None;
        }
        let frame_samples = (sample_rate_hz / 100) as usize;
        let apm = build_apm(sample_rate_hz, aggressive_suppression);
        Some(Self {
            apm,
            sample_rate_hz,
            frame_samples,
            aggressive_suppression,
            render_scratch: vec![0; frame_samples],
            capture_scratch: vec![0; frame_samples],
        })
    }

    pub fn frame_samples(&self) -> usize {
        self.frame_samples
    }

    pub fn reset(&mut self) {
        self.apm = build_apm(self.sample_rate_hz, self.aggressive_suppression);
        self.render_scratch.fill(0);
        self.capture_scratch.fill(0);
    }

    pub fn set_stream_delay_ms(&mut self, delay_ms: i32) {
        let clamped = delay_ms.clamp(0, 500);
        let _ = self.apm.set_stream_delay_ms(clamped);
    }

    pub fn process_render_i16(&mut self, render: &[i16]) -> Result<(), ()> {
        if render.len() != self.frame_samples {
            return Err(());
        }
        self.apm
            .process_render_i16(render, &mut self.render_scratch)
            .map_err(|_| ())
    }

    pub fn process_capture_i16(&mut self, capture_in: &[i16], capture_out: &mut [i16]) -> Result<(), ()> {
        if capture_in.len() != self.frame_samples || capture_out.len() != self.frame_samples {
            return Err(());
        }
        self.capture_scratch.copy_from_slice(capture_in);
        self.apm
            .process_capture_i16(&self.capture_scratch, capture_out)
            .map_err(|_| ())
    }

    pub fn stats(&self) -> RosoAecStats {
        let s = self.apm.statistics();
        let has_stats = s.echo_return_loss.is_some()
            || s.echo_return_loss_enhancement.is_some()
            || s.delay_ms.is_some()
            || s.residual_echo_likelihood.is_some();
        RosoAecStats {
            delay_ms: s.delay_ms.unwrap_or(0),
            erl_db: s.echo_return_loss.unwrap_or(0.0),
            erle_db: s.echo_return_loss_enhancement.unwrap_or(0.0),
            residual_echo_likelihood: s.residual_echo_likelihood.unwrap_or(0.0),
            has_stats,
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn roso_aec_create(
    sample_rate_hz: u32,
    aggressive_suppression: bool,
) -> *mut RosoAecHandle {
    let res = catch_unwind(|| RosoAec::new(sample_rate_hz, aggressive_suppression));
    match res {
        Ok(Some(inner)) => Box::into_raw(Box::new(RosoAecHandle { inner })),
        _ => std::ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn roso_aec_destroy(handle: *mut RosoAecHandle) {
    if handle.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
        drop(Box::from_raw(handle));
    }));
}

#[unsafe(no_mangle)]
pub extern "C" fn roso_aec_reset(handle: *mut RosoAecHandle) {
    if handle.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
        (*handle).inner.reset();
    }));
}

#[unsafe(no_mangle)]
pub extern "C" fn roso_aec_set_stream_delay_ms(handle: *mut RosoAecHandle, delay_ms: i32) {
    if handle.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
        (*handle).inner.set_stream_delay_ms(delay_ms);
    }));
}

#[unsafe(no_mangle)]
pub extern "C" fn roso_aec_process_render_i16(
    handle: *mut RosoAecHandle,
    render_in: *const i16,
    sample_count: usize,
) -> i32 {
    if handle.is_null() || render_in.is_null() || sample_count == 0 {
        return -1;
    }
    let res = catch_unwind(AssertUnwindSafe(|| unsafe {
        let slice = slice::from_raw_parts(render_in, sample_count);
        (*handle).inner.process_render_i16(slice)
    }));
    match res {
        Ok(Ok(())) => 0,
        _ => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn roso_aec_process_capture_i16(
    handle: *mut RosoAecHandle,
    capture_in: *const i16,
    capture_out: *mut i16,
    sample_count: usize,
) -> i32 {
    if handle.is_null() || capture_in.is_null() || capture_out.is_null() || sample_count == 0 {
        return -1;
    }
    let res = catch_unwind(AssertUnwindSafe(|| unsafe {
        let input = slice::from_raw_parts(capture_in, sample_count);
        // Copy input into scratch before creating the exclusive mutable slice so in-place
        // aliasing (capture_in == capture_out) avoids Rust UB and preserves input samples.
        let inner = &mut (*handle).inner;
        if input.len() != inner.frame_samples {
            return Err(());
        }
        inner.capture_scratch.copy_from_slice(input);
        let output = slice::from_raw_parts_mut(capture_out, sample_count);
        inner
            .apm
            .process_capture_i16(&inner.capture_scratch, output)
            .map_err(|_| ())
    }));
    match res {
        Ok(Ok(())) => 0,
        _ => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn roso_aec_get_stats(handle: *const RosoAecHandle, out_stats: *mut RosoAecStats) {
    if handle.is_null() || out_stats.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
        *out_stats = (*handle).inner.stats();
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE_16K: usize = 16_000;
    const FRAME_16K: usize = 160;

    fn pseudo_speech_noise(len: usize, seed: u64, amp: f32) -> Vec<f32> {
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut prev = 0.0f32;
        (0..len)
            .map(|i| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                let white = ((state >> 40) as f32 / (1u64 << 24) as f32) * 2.0 - 1.0;
                // Modulated slightly to avoid stationary white-noise cancellation bias.
                let env = 0.65 + 0.35 * (2.0 * std::f32::consts::PI * (i as f32) / 3200.0).sin();
                prev = 0.72 * prev + 0.28 * white;
                (prev * env * amp).clamp(-0.95, 0.95)
            })
            .collect()
    }

    fn to_i16(samples: &[f32]) -> Vec<i16> {
        samples
            .iter()
            .map(|&s| (s * 32767.0).round().clamp(-32768.0, 32767.0) as i16)
            .collect()
    }

    fn rms(samples: &[i16]) -> f64 {
        if samples.is_empty() {
            return 0.0;
        }
        let sum_sq: f64 = samples.iter().map(|&x| (x as f64) * (x as f64)).sum();
        (sum_sq / (samples.len() as f64)).sqrt()
    }

    #[test]
    fn suppresses_delayed_speaker_echo_by_at_least_18db() {
        let len = 4 * RATE_16K;
        let far_f32 = pseudo_speech_noise(len, 42, 0.55);
        let delay_samples = RATE_16K * 50 / 1000; // 50 ms speaker->mic acoustic delay

        let mut raw_mic_f32 = vec![0.0f32; len];
        for n in (delay_samples + 12)..len {
            raw_mic_f32[n] = 0.4 * far_f32[n - delay_samples] + 0.08 * far_f32[n - delay_samples - 12];
        }

        let far = to_i16(&far_f32);
        let raw_mic = to_i16(&raw_mic_f32);
        let mut clean_mic = Vec::with_capacity(len);

        let mut aec = RosoAec::new(RATE_16K as u32, true).expect("16kHz AEC must initialize");
        let mut out_frame = [0i16; FRAME_16K];

        for chunk in 0..(len / FRAME_16K) {
            let start = chunk * FRAME_16K;
            let end = start + FRAME_16K;
            aec.process_render_i16(&far[start..end]).unwrap();
            aec.process_capture_i16(&raw_mic[start..end], &mut out_frame)
                .unwrap();
            clean_mic.extend_from_slice(&out_frame);
        }

        let tail_start = len - (RATE_16K * 3 / 2);
        let raw_rms = rms(&raw_mic[tail_start..]);
        let clean_rms = rms(&clean_mic[tail_start..]);
        assert!(raw_rms > 1000.0, "expected strong raw echo, got {raw_rms}");
        let attenuation_db = 20.0 * (raw_rms / clean_rms.max(1e-6)).log10();
        assert!(
            attenuation_db >= 18.0,
            "expected >= 18 dB echo attenuation, got {attenuation_db:.2} dB (raw={raw_rms:.1}, clean={clean_rms:.1})"
        );
    }

    #[test]
    fn preserves_near_end_speech_during_double_talk() {
        let len = 5 * RATE_16K;
        let far_f32 = pseudo_speech_noise(len, 101, 0.5);
        let near_f32 = pseudo_speech_noise(len, 202, 0.45);
        let delay_samples = RATE_16K * 45 / 1000;

        let mut raw_mic_f32 = vec![0.0f32; len];
        let mut near_only_f32 = vec![0.0f32; len];
        for n in 0..len {
            let echo = if n >= delay_samples {
                0.35 * far_f32[n - delay_samples]
            } else {
                0.0
            };
            // Alternating 0.5s echo-only and 0.5s double-talk windows after initial convergence.
            let sec_half = n / (RATE_16K / 2);
            let near = if n >= 2 * RATE_16K && sec_half % 2 == 1 {
                near_f32[n]
            } else {
                0.0
            };
            near_only_f32[n] = near;
            raw_mic_f32[n] = (echo + near).clamp(-0.98, 0.98);
        }

        let far = to_i16(&far_f32);
        let raw_mic = to_i16(&raw_mic_f32);
        let near_only = to_i16(&near_only_f32);
        let mut clean_mic = Vec::with_capacity(len);

        let mut aec = RosoAec::new(RATE_16K as u32, true).unwrap();
        let mut out_frame = [0i16; FRAME_16K];
        for chunk in 0..(len / FRAME_16K) {
            let start = chunk * FRAME_16K;
            let end = start + FRAME_16K;
            aec.process_render_i16(&far[start..end]).unwrap();
            aec.process_capture_i16(&raw_mic[start..end], &mut out_frame)
                .unwrap();
            clean_mic.extend_from_slice(&out_frame);
        }

        // Echo-only window at [4.0s..4.5s] after initial AEC3 convergence
        let echo_win_raw = rms(&raw_mic[4 * RATE_16K..4 * RATE_16K + RATE_16K / 2]);
        let echo_win_clean = rms(&clean_mic[4 * RATE_16K..4 * RATE_16K + RATE_16K / 2]);
        let echo_attenuation_db = 20.0 * (echo_win_raw / echo_win_clean.max(1e-6)).log10();
        eprintln!("double_talk test echo-only attenuation: {echo_attenuation_db:.2} dB");
        assert!(
            echo_attenuation_db >= 15.0,
            "echo-only window attenuation {echo_attenuation_db:.2} dB too low"
        );

        // Double-talk window at [4.5s..5.0s]: near-end speech should stay preserved
        let dt_start = 4 * RATE_16K + RATE_16K / 2;
        let near_rms = rms(&near_only[dt_start..]);
        let dt_clean_rms = rms(&clean_mic[dt_start..]);
        let ratio = dt_clean_rms / near_rms.max(1.0);
        assert!(
            ratio >= 0.45 && ratio <= 1.35,
            "double-talk near-end energy collapsed or amplified unexpectedly: ratio={ratio:.2} (near={near_rms:.1}, clean={dt_clean_rms:.1})"
        );
    }

    #[test]
    fn ffi_lifecycle_error_guards_and_aliasing() {
        assert!(roso_aec_create(44_100, false).is_null());
        assert_eq!(roso_aec_process_render_i16(std::ptr::null_mut(), std::ptr::null(), 0), -1);
        assert_eq!(
            roso_aec_process_capture_i16(std::ptr::null_mut(), std::ptr::null(), std::ptr::null_mut(), 0),
            -1
        );
        roso_aec_destroy(std::ptr::null_mut());
        roso_aec_reset(std::ptr::null_mut());
        roso_aec_set_stream_delay_ms(std::ptr::null_mut(), 10);

        let handle = roso_aec_create(16_000, false);
        assert!(!handle.is_null());

        let bad_buf = [0i16; 80];
        assert_eq!(roso_aec_process_render_i16(handle, bad_buf.as_ptr(), bad_buf.len()), -1);

        let render = [100i16; FRAME_16K];
        assert_eq!(roso_aec_process_render_i16(handle, render.as_ptr(), render.len()), 0);

        // In-place aliasing: capture_in == capture_out
        let mut capture = [200i16; FRAME_16K];
        assert_eq!(
            roso_aec_process_capture_i16(handle, capture.as_ptr(), capture.as_mut_ptr(), capture.len()),
            0
        );
        assert_eq!(
            roso_aec_process_capture_i16(handle, bad_buf.as_ptr(), capture.as_mut_ptr(), bad_buf.len()),
            -1
        );

        let mut stats = RosoAecStats::default();
        roso_aec_set_stream_delay_ms(handle, 45);
        roso_aec_get_stats(handle, &mut stats);
        roso_aec_reset(handle);
        roso_aec_destroy(handle);
    }
}
