-- A database migration job applies the saved version's migration files to one environment's database and creates
-- the database first when the environment has none. One unfinished job per project, and one attempt per job: the job's
-- own operation id is its provider claim id, and an attempt that is lost ends the job instead of starting a second one.
CREATE TABLE pgcf_database_migrations (
  operation_id TEXT NOT NULL PRIMARY KEY CHECK(length(operation_id)=26 AND operation_id GLOB '[0-7]*' AND operation_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
  organization_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment_id TEXT NOT NULL CHECK(length(environment_id)=26 AND environment_id GLOB '[0-7]*' AND environment_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
  data_environment_id TEXT NOT NULL CHECK(length(data_environment_id)=26),
  billing_epoch_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL CHECK(length(commit_sha)=40 AND commit_sha NOT GLOB '*[^0-9a-f]*'),
  files_sha256 TEXT NOT NULL CHECK(length(files_sha256)=64 AND files_sha256 NOT GLOB '*[^0-9a-f]*'),
  accepted_lifecycle_version INTEGER NOT NULL CHECK(accepted_lifecycle_version BETWEEN -2147483648 AND 2147483647),
  requested_at TEXT NOT NULL CHECK(requested_at GLOB '????-??-??T??:??:??.??????Z'),
  claim_expires_at TEXT CHECK(claim_expires_at IS NULL OR claim_expires_at GLOB '????-??-??T??:??:??.??????Z'),
  last_attempted_at TEXT CHECK(last_attempted_at IS NULL OR last_attempted_at GLOB '????-??-??T??:??:??.??????Z'),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 100),
  completed_at TEXT CHECK(completed_at IS NULL OR completed_at GLOB '????-??-??T??:??:??.??????Z'),
  failure_code TEXT CHECK(failure_code IS NULL OR (completed_at IS NOT NULL AND length(failure_code) BETWEEN 1 AND 64)),
  FOREIGN KEY(organization_id,project_id,operation_id) REFERENCES operations(organization_id,project_id,operation_id),
  FOREIGN KEY(organization_id,project_id,billing_epoch_id) REFERENCES billing_epochs(organization_id,project_id,billing_epoch_id),
  FOREIGN KEY(organization_id,project_id,data_environment_id) REFERENCES project_data_environments(organization_id,project_id,data_environment_id)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX pgcf_database_migrations_unfinished ON pgcf_database_migrations(project_id) WHERE completed_at IS NULL;
CREATE INDEX pgcf_database_migrations_files ON pgcf_database_migrations(project_id,data_environment_id,files_sha256) WHERE completed_at IS NOT NULL AND failure_code IS NULL;
CREATE INDEX pgcf_database_migrations_due ON pgcf_database_migrations(completed_at,claim_expires_at,requested_at) WHERE completed_at IS NULL;
