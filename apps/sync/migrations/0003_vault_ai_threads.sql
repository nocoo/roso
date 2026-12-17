-- Sync cross-meeting Vault AI conversation threads and messages

CREATE TABLE IF NOT EXISTS vault_ai_threads (
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	id TEXT NOT NULL,
	version INTEGER NOT NULL DEFAULT 1,
	title TEXT NOT NULL,
	pinned INTEGER NOT NULL DEFAULT 0,
	message_count INTEGER NOT NULL DEFAULT 0,
	content_sha256 TEXT NOT NULL DEFAULT '',
	record_json TEXT NOT NULL DEFAULT '{}',
	updated_at TEXT NOT NULL,
	deleted_at TEXT,
	PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_vault_ai_threads_user_updated
	ON vault_ai_threads (user_id, updated_at DESC);
