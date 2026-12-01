-- Protected secret forms requested by a signed-in CLI (device login) or a user API token (W54 Task 13).
-- Like integration_portal_handoffs, the row keeps the caller's own credential as an immutable origin, never a token value;
-- unlike mcp_portal_handoffs it has no client and no consent column, because a device login and a token have neither.
-- The link token is never stored: request_hash is its SHA-256 and is also the public request id.
CREATE TABLE secret_input_requests (
  request_hash TEXT PRIMARY KEY CHECK(length(request_hash)=64),
  organization_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  environment_name TEXT NOT NULL CHECK(length(environment_name) BETWEEN 1 AND 63),
  principal_id TEXT NOT NULL CHECK(principal_id GLOB 'user:user_*'),
  credential_id TEXT NOT NULL CHECK(length(credential_id) BETWEEN 1 AND 2048),
  origin TEXT NOT NULL CHECK(json_valid(origin) AND json_type(origin)='object'),
  names TEXT NOT NULL CHECK(json_valid(names) AND json_type(names)='array' AND json_array_length(names) BETWEEN 1 AND 10),
  ownership_version INTEGER NOT NULL,
  billing_epoch_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  submission_id TEXT,
  results TEXT CHECK(results IS NULL OR (json_valid(results) AND json_type(results)='array')),
  completed_at TEXT,
  CHECK((consumed_at IS NULL) = (submission_id IS NULL)),
  CHECK((results IS NULL) = (completed_at IS NULL)),
  CHECK(results IS NULL OR consumed_at IS NOT NULL),
  FOREIGN KEY(organization_id,project_id) REFERENCES projects(organization_id,project_id)
) STRICT;
CREATE INDEX secret_input_requests_expiry ON secret_input_requests(expires_at);
CREATE TRIGGER secret_input_request_identity_immutable BEFORE UPDATE OF request_hash,organization_id,project_id,environment_id,environment_name,principal_id,credential_id,origin,names,ownership_version,billing_epoch_id,created_at,expires_at ON secret_input_requests BEGIN SELECT RAISE(ABORT,'secret input request identity immutable'); END;
