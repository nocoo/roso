-- Rosō Cloud Sync initial schema (D1 / SQLite)

CREATE TABLE IF NOT EXISTS users (
	id TEXT PRIMARY KEY,
	email TEXT NOT NULL UNIQUE COLLATE NOCASE,
	next_sync_seq INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_codes (
	code TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	email TEXT NOT NULL,
	code_challenge TEXT NOT NULL,
	device_name TEXT NOT NULL DEFAULT '',
	expires_at INTEGER NOT NULL,
	used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_codes_expires ON auth_codes (expires_at);

CREATE TABLE IF NOT EXISTS devices (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	platform TEXT NOT NULL DEFAULT 'macos',
	refresh_token_hash TEXT NOT NULL,
	created_at TEXT NOT NULL,
	last_seen_at TEXT NOT NULL,
	revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices (user_id, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS sync_events (
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	entity_type TEXT NOT NULL,
	entity_id TEXT NOT NULL,
	op TEXT NOT NULL,
	version INTEGER NOT NULL,
	payload_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	PRIMARY KEY (user_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_sync_events_entity
	ON sync_events (user_id, entity_type, entity_id);

CREATE TABLE IF NOT EXISTS meetings (
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	id TEXT NOT NULL,
	version INTEGER NOT NULL DEFAULT 1,
	title TEXT NOT NULL,
	scene TEXT NOT NULL,
	status TEXT NOT NULL,
	dir_name TEXT NOT NULL,
	bundle_key TEXT NOT NULL DEFAULT '',
	content_sha256 TEXT NOT NULL DEFAULT '',
	meta_json TEXT NOT NULL DEFAULT '{}',
	updated_at TEXT NOT NULL,
	deleted_at TEXT,
	PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_meetings_user_updated
	ON meetings (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tags (
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	id TEXT NOT NULL,
	name TEXT NOT NULL,
	name_lower TEXT NOT NULL,
	color TEXT NOT NULL,
	sort_order INTEGER NOT NULL,
	version INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	deleted_at TEXT,
	PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_tags_user_name
	ON tags (user_id, name_lower);

CREATE TABLE IF NOT EXISTS meeting_series (
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	id TEXT NOT NULL,
	name TEXT NOT NULL,
	name_lower TEXT NOT NULL,
	version INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	deleted_at TEXT,
	PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_series_user_name
	ON meeting_series (user_id, name_lower);

CREATE TABLE IF NOT EXISTS glossary_state (
	user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
	version INTEGER NOT NULL DEFAULT 1,
	terms_json TEXT NOT NULL DEFAULT '[]',
	deleted_terms_json TEXT NOT NULL DEFAULT '[]',
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blobs (
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	sha256 TEXT NOT NULL,
	r2_key TEXT NOT NULL,
	kind TEXT NOT NULL,
	mime_type TEXT NOT NULL,
	size_bytes INTEGER NOT NULL,
	meeting_id TEXT,
	created_at TEXT NOT NULL,
	PRIMARY KEY (user_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_blobs_meeting
	ON blobs (user_id, meeting_id);
