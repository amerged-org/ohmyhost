-- Keep API/ledger history while fencing and retiring the physical version resources.
ALTER TABLE container_job_versions ADD COLUMN retirement_state TEXT NOT NULL DEFAULT 'live' CHECK(retirement_state IN('live','retiring','retired'));
ALTER TABLE container_job_versions ADD COLUMN retirement_checked_at TEXT;
ALTER TABLE container_job_versions ADD COLUMN retirement_identified_at TEXT;
ALTER TABLE container_job_versions ADD COLUMN retirement_digest TEXT;
ALTER TABLE container_job_versions ADD COLUMN retirement_namespace_id TEXT;
ALTER TABLE container_job_versions ADD COLUMN retirement_application_id TEXT;
CREATE INDEX container_job_retirement_due ON container_job_versions(region,retirement_state,retirement_checked_at,version_id);
CREATE INDEX container_job_versions_by_name ON container_job_versions(organization_id,project_id,environment_id,name,state,created_at,version_id);
CREATE INDEX container_job_quotes_for_version ON container_job_quotes(version_id,expires_at);
