CREATE TABLE make_credential_requests (
  organization_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  grant_id TEXT NOT NULL REFERENCES workspace_connection_grants(grant_id),
  request_id TEXT NOT NULL CHECK(length(request_id)=64),
  input_digest TEXT NOT NULL CHECK(length(input_digest)=64),
  provider_organization_id INTEGER NOT NULL CHECK(provider_organization_id>0),
  team_id INTEGER NOT NULL CHECK(team_id>0),
  zone TEXT NOT NULL CHECK(zone IN ('eu1','eu2','we','us1','us2','eu1-celonis','us1-celonis')),
  grant_generation INTEGER NOT NULL CHECK(grant_generation>0),
  state TEXT NOT NULL CHECK(state IN ('running','created','denied','uncertain')),
  provider_request_id TEXT,
  link_nonce TEXT,
  link_ciphertext TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(organization_id,principal_id,grant_id,request_id),
  CHECK((state='created' AND provider_request_id IS NOT NULL AND link_nonce IS NOT NULL AND link_ciphertext IS NOT NULL)
     OR (state<>'created' AND provider_request_id IS NULL AND link_nonce IS NULL AND link_ciphertext IS NULL))
) STRICT, WITHOUT ROWID;
