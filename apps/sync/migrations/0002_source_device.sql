-- Track source machine (device) for meetings and uploaded audio/artifact blobs

ALTER TABLE meetings ADD COLUMN source_device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE meetings ADD COLUMN source_device_name TEXT NOT NULL DEFAULT '';

ALTER TABLE blobs ADD COLUMN source_device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE blobs ADD COLUMN source_device_name TEXT NOT NULL DEFAULT '';
