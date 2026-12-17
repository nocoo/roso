-- Optimize hot active-row sync queries and covering blob lookups in Cloudflare D1

DROP INDEX IF EXISTS idx_meetings_user_updated;
CREATE INDEX IF NOT EXISTS idx_meetings_user_active_updated
	ON meetings (user_id, updated_at DESC)
	WHERE deleted_at IS NULL;

DROP INDEX IF EXISTS idx_tags_user_name;
CREATE INDEX IF NOT EXISTS idx_tags_user_active_name
	ON tags (user_id, name_lower)
	WHERE deleted_at IS NULL;

DROP INDEX IF EXISTS idx_series_user_name;
CREATE INDEX IF NOT EXISTS idx_series_user_active_name
	ON meeting_series (user_id, name_lower)
	WHERE deleted_at IS NULL;

DROP INDEX IF EXISTS idx_vault_ai_threads_user_updated;
CREATE INDEX IF NOT EXISTS idx_vault_ai_threads_user_active
	ON vault_ai_threads (user_id, updated_at DESC)
	WHERE deleted_at IS NULL;

DROP INDEX IF EXISTS idx_blobs_meeting;
CREATE INDEX IF NOT EXISTS idx_blobs_user_meeting_r2
	ON blobs (user_id, meeting_id, r2_key);
