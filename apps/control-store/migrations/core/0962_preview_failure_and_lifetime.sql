-- A preview records why its last start attempt failed, and every preview lives 24 hours.
-- Failure is a closed code with at most 1 KiB of closed facts (paths, rule); never message text or SQL.
ALTER TABLE project_previews ADD COLUMN failure_code TEXT CHECK(failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 64);
ALTER TABLE project_previews ADD COLUMN failure_detail TEXT CHECK(failure_detail IS NULL OR (failure_code IS NOT NULL AND length(failure_detail) BETWEEN 2 AND 1024));
ALTER TABLE project_previews ADD COLUMN failure_source_sequence INTEGER CHECK(failure_source_sequence IS NULL OR (failure_code IS NOT NULL AND failure_source_sequence>0));
ALTER TABLE project_previews ADD COLUMN failed_at TEXT CHECK(failed_at IS NULL OR (failure_code IS NOT NULL AND failed_at GLOB '????-??-??T??:??:??.??????Z'));

-- The deadline is creation plus 24 hours. The column stays nullable only so that an insert from a
-- Core Worker that predates this migration receives its deadline from the database, never an epoch.
ALTER TABLE project_previews ADD COLUMN expires_at TEXT CHECK(expires_at IS NULL OR expires_at GLOB '????-??-??T??:??:??.??????Z');
-- Every existing preview is due 24 hours after its own creation; older ones expire at the cutover.
UPDATE project_previews SET expires_at=strftime('%Y-%m-%dT%H:%M:%S',substr(created_at,1,19),'+24 hours')||substr(created_at,20);
-- A saved checkpoint never outlives its preview.
UPDATE project_previews SET backup_expires_at=expires_at WHERE backup_handle IS NOT NULL;
CREATE TRIGGER project_previews_expiry_default AFTER INSERT ON project_previews WHEN NEW.expires_at IS NULL
BEGIN UPDATE project_previews SET expires_at=strftime('%Y-%m-%dT%H:%M:%S',substr(NEW.created_at,1,19),'+24 hours')||substr(NEW.created_at,20) WHERE preview_id=NEW.preview_id; END;
CREATE TRIGGER project_previews_expiry_immutable BEFORE UPDATE OF expires_at ON project_previews WHEN OLD.expires_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'preview expiry is immutable'); END;
