-- Paid project-scoped finite jobs. Only opaque execution and transfer identifiers enter Core.
CREATE TABLE container_job_versions (
  version_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, project_id TEXT NOT NULL,
  environment_id TEXT NOT NULL, billing_epoch_id TEXT NOT NULL, name TEXT NOT NULL,
  source_revision TEXT NOT NULL, source_connection_id TEXT NOT NULL, context_path TEXT NOT NULL, dockerfile TEXT NOT NULL,
  entrypoint TEXT NOT NULL CHECK(json_valid(entrypoint)), region TEXT NOT NULL CHECK(region IN('eu','us')),
  max_runtime_seconds INTEGER NOT NULL CHECK(max_runtime_seconds BETWEEN 1 AND 60),
  state TEXT NOT NULL CHECK(state IN('queued','building','ready','failed')), image_digest TEXT, image_name TEXT,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, build_charge_micros INTEGER,
  publisher TEXT NOT NULL CHECK(json_valid(publisher)),
  UNIQUE(organization_id,project_id,environment_id,version_id),
  FOREIGN KEY(organization_id,project_id,billing_epoch_id) REFERENCES billing_epochs(organization_id,project_id,billing_epoch_id),
  FOREIGN KEY(organization_id,project_id,environment_id) REFERENCES environments(organization_id,project_id,environment_id),
  CHECK(state<>'ready' OR (image_digest IS NOT NULL AND image_name IS NOT NULL))
) STRICT;

CREATE TABLE container_job_quotes (
  quote_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, project_id TEXT NOT NULL,
  environment_id TEXT NOT NULL, version_id TEXT NOT NULL, principal_id TEXT NOT NULL,
  input_refs TEXT NOT NULL CHECK(json_valid(input_refs)), parameters_ref TEXT, file_pins TEXT NOT NULL CHECK(json_valid(file_pins)),
  max_runtime_seconds INTEGER NOT NULL CHECK(max_runtime_seconds BETWEEN 1 AND 60),
  rate_card_id TEXT NOT NULL REFERENCES published_credit_rate_cards(rate_card_id),
  activation_start TEXT NOT NULL, units_per_charge TEXT NOT NULL, credit_micros TEXT NOT NULL,
  max_credit_micros INTEGER NOT NULL CHECK(max_credit_micros>0), expires_at TEXT NOT NULL,
  UNIQUE(organization_id,project_id,environment_id,quote_id),
  FOREIGN KEY(organization_id,project_id,environment_id,version_id) REFERENCES container_job_versions(organization_id,project_id,environment_id,version_id)
) STRICT;

CREATE TABLE container_job_runs (
  run_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, project_id TEXT NOT NULL, environment_id TEXT NOT NULL,
  actor TEXT NOT NULL CHECK(json_valid(actor)), quote_id TEXT NOT NULL UNIQUE, generation INTEGER NOT NULL CHECK(generation>=1),
  state TEXT NOT NULL CHECK(state IN('queued','starting','running','cancelling','succeeded','cancelled','failed','timed_out')),
  created_at TEXT NOT NULL, claim_at TEXT, started_at TEXT, cancel_at TEXT, finished_at TEXT,
  refusal_reason TEXT CHECK(refusal_reason IN('job_scope_denied','job_invalid_inputs')),
  output_refs TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(output_refs)), elapsed_ms INTEGER, charged_micros INTEGER,
  UNIQUE(organization_id,project_id,environment_id,run_id),
  FOREIGN KEY(organization_id,project_id,environment_id,quote_id) REFERENCES container_job_quotes(organization_id,project_id,environment_id,quote_id)
) STRICT;
CREATE INDEX container_job_runs_open ON container_job_runs(organization_id,project_id,state);
CREATE INDEX container_job_versions_open ON container_job_versions(organization_id,project_id,state);

-- These rows outlive daily credit-log rotation and the idempotency endpoint's HTTP response.
CREATE TABLE container_job_acceptances (
  organization_id TEXT NOT NULL, project_id TEXT NOT NULL, environment_id TEXT NOT NULL,
  principal_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('build','run')), idem_key TEXT NOT NULL,
  request_hash TEXT NOT NULL, resource_id TEXT NOT NULL UNIQUE, response TEXT NOT NULL CHECK(json_valid(response)),
  PRIMARY KEY(organization_id,project_id,environment_id,principal_id,kind,idem_key)
) STRICT, WITHOUT ROWID;

CREATE TABLE container_job_build_rates (
  version_id TEXT PRIMARY KEY REFERENCES container_job_versions(version_id), rate_card_id TEXT NOT NULL REFERENCES published_credit_rate_cards(rate_card_id),
  activation_start TEXT NOT NULL, units_per_charge TEXT NOT NULL, credit_micros TEXT NOT NULL,
  reserved_micros INTEGER NOT NULL CHECK(reserved_micros>0)
) STRICT;

CREATE TABLE container_job_outbox (
  resource_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN('run','build','stop')), organization_id TEXT NOT NULL,
  project_id TEXT NOT NULL, environment_id TEXT NOT NULL, region TEXT NOT NULL CHECK(region IN('eu','us')), generation INTEGER NOT NULL,
  created_at TEXT NOT NULL, next_observation_at TEXT NOT NULL, queue_deadline TEXT,
  FOREIGN KEY(organization_id,project_id,environment_id) REFERENCES environments(organization_id,project_id,environment_id)
) STRICT;
CREATE INDEX container_job_outbox_work_due ON container_job_outbox(region,next_observation_at,resource_id) WHERE kind<>'stop';
CREATE INDEX container_job_outbox_stops_due ON container_job_outbox(region,next_observation_at,resource_id) WHERE kind='stop';
CREATE INDEX container_job_outbox_queue_expiry ON container_job_outbox(region,max(queue_deadline,next_observation_at),resource_id) WHERE queue_deadline IS NOT NULL;
