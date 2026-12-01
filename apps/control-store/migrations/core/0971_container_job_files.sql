-- Opaque private temporary file records. The bytes live in R2.
CREATE TABLE container_job_files (
  file_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  data_environment_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('input','parameters','output')),
  state TEXT NOT NULL CHECK(state IN ('reserved','ready')),
  size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 0 AND 67108864),
  media_type TEXT NOT NULL,
  region TEXT NOT NULL CHECK(region IN ('us','eu')),
  etag TEXT,
  run_id TEXT,
  generation INTEGER,
  ordinal INTEGER,
  expires_at TEXT NOT NULL,
  UNIQUE (run_id,generation,ordinal),
  CHECK ((state='ready')=(etag IS NOT NULL)),
  CHECK (kind<>'parameters' OR size_bytes<=65536),
  CHECK ((kind='output' AND run_id IS NOT NULL AND generation IS NOT NULL AND generation>0 AND ordinal IS NOT NULL AND ordinal BETWEEN 0 AND 15)
    OR (kind<>'output' AND run_id IS NULL AND generation IS NULL AND ordinal IS NULL)),
  FOREIGN KEY (organization_id,project_id,environment_id) REFERENCES environments(organization_id,project_id,environment_id),
  FOREIGN KEY (organization_id,project_id,environment_id,run_id) REFERENCES container_job_runs(organization_id,project_id,environment_id,run_id)
) STRICT;
CREATE INDEX container_job_files_scope ON container_job_files(organization_id,project_id,environment_id,expires_at);
CREATE INDEX container_job_files_expiry ON container_job_files(expires_at);
CREATE TABLE container_job_transfer_grants (
  token_hash TEXT PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES container_job_files(file_id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK(method IN ('PUT','GET')),
  actor TEXT NOT NULL CHECK(json_valid(actor)),
  expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX container_job_grants_by_file ON container_job_transfer_grants(file_id);
CREATE INDEX container_job_grants_expiry ON container_job_transfer_grants(expires_at);
