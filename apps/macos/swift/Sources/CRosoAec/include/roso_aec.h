#ifndef ROSO_AEC_H
#define ROSO_AEC_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct RosoAecHandle RosoAecHandle;

typedef struct RosoAecStats {
    int32_t delay_ms;
    double erl_db;
    double erle_db;
    double residual_echo_likelihood;
    bool has_stats;
} RosoAecStats;

RosoAecHandle *roso_aec_create(uint32_t sample_rate_hz, bool aggressive_suppression);
void roso_aec_destroy(RosoAecHandle *handle);
void roso_aec_reset(RosoAecHandle *handle);
void roso_aec_set_stream_delay_ms(RosoAecHandle *handle, int32_t delay_ms);
int32_t roso_aec_process_render_i16(
    RosoAecHandle *handle,
    const int16_t *render_in,
    size_t sample_count
);
int32_t roso_aec_process_capture_i16(
    RosoAecHandle *handle,
    const int16_t *capture_in,
    int16_t *capture_out,
    size_t sample_count
);
void roso_aec_get_stats(const RosoAecHandle *handle, RosoAecStats *out_stats);

#ifdef __cplusplus
}
#endif

#endif
