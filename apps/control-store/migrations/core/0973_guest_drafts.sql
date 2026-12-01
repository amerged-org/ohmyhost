-- Loginless preview drafts owned temporarily by the internal guest-pool organization.
-- Each draft runs live for 24 hours (with optional unclaimed Postgres DB), then archives
-- source + DB snapshot to R2 for 30 days so claim_url remains claimable before final purge.
CREATE TABLE guest_drafts (
  draft_id TEXT PRIMARY KEY CHECK(length(draft_id)=26),
  organization_id TEXT NOT NULL CHECK(length(organization_id)=26),
  project_id TEXT NOT NULL UNIQUE CHECK(length(project_id)=26),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 128),
  edit_token_sha256 BLOB NOT NULL UNIQUE CHECK(length(edit_token_sha256)=32),
  claim_token_sha256 BLOB NOT NULL UNIQUE CHECK(length(claim_token_sha256)=32),
  claim_token_public TEXT CHECK(claim_token_public IS NULL OR (length(claim_token_public) BETWEEN 32 AND 128 AND claim_token_public NOT GLOB '*[^A-Za-z0-9_-]*')),
  subject_hash BLOB CHECK(subject_hash IS NULL OR length(subject_hash)=32),
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','archived','claimed','expired')),
  database_status TEXT NOT NULL DEFAULT 'none' CHECK(database_status IN ('none','active','archived','deleted')),
  archive_bucket TEXT CHECK(archive_bucket IS NULL OR length(archive_bucket) BETWEEN 1 AND 128),
  archive_key TEXT CHECK(archive_key IS NULL OR length(archive_key) BETWEEN 1 AND 512),
  archive_sha256 TEXT CHECK(archive_sha256 IS NULL OR (length(archive_sha256)=64 AND archive_sha256 NOT GLOB '*[^0-9a-f]*')),
  archive_bytes INTEGER CHECK(archive_bytes IS NULL OR archive_bytes >= 0),
  archived_at TEXT CHECK(archived_at IS NULL OR archived_at GLOB '????-??-??T??:??:??.??????Z'),
  archive_expires_at TEXT CHECK(archive_expires_at IS NULL OR archive_expires_at GLOB '????-??-??T??:??:??.??????Z'),
  claimed_organization_id TEXT CHECK(claimed_organization_id IS NULL OR length(claimed_organization_id)=26),
  claimed_project_id TEXT CHECK(claimed_project_id IS NULL OR length(claimed_project_id)=26),
  claimed_by_user_id TEXT,
  claimed_at TEXT,
  claim_lock_user_id TEXT,
  claim_lock_org_id TEXT CHECK(claim_lock_org_id IS NULL OR length(claim_lock_org_id)=26),
  claim_lock_until TEXT CHECK(claim_lock_until IS NULL OR claim_lock_until GLOB '????-??-??T??:??:??.??????Z'),
  cleaned_at TEXT CHECK(cleaned_at IS NULL OR cleaned_at GLOB '????-??-??T??:??:??.??????Z'),
  expires_at TEXT NOT NULL CHECK(expires_at GLOB '????-??-??T??:??:??.??????Z'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(organization_id,project_id) REFERENCES projects(organization_id,project_id),
  CHECK((state='active' AND claim_token_public IS NOT NULL AND archive_key IS NULL AND archive_expires_at IS NULL AND claimed_organization_id IS NULL AND claimed_project_id IS NULL AND claimed_by_user_id IS NULL AND claimed_at IS NULL AND cleaned_at IS NULL)
    OR (state='archived' AND claim_token_public IS NOT NULL AND archive_bucket IS NOT NULL AND archive_key IS NOT NULL AND archive_sha256 IS NOT NULL AND archive_bytes IS NOT NULL AND archived_at IS NOT NULL AND archive_expires_at IS NOT NULL AND claimed_organization_id IS NULL AND claimed_project_id IS NULL AND claimed_by_user_id IS NULL AND claimed_at IS NULL)
    OR (state='claimed' AND claim_token_public IS NULL AND claimed_organization_id IS NOT NULL AND claimed_project_id IS NOT NULL AND claimed_by_user_id IS NOT NULL AND claimed_at IS NOT NULL)
    OR (state='expired' AND claim_token_public IS NULL))
) STRICT;
CREATE INDEX guest_drafts_subject_active ON guest_drafts(subject_hash,expires_at) WHERE state='active' AND subject_hash IS NOT NULL;
CREATE INDEX guest_drafts_expires_active ON guest_drafts(expires_at) WHERE state='active';
CREATE INDEX guest_drafts_archive_expires ON guest_drafts(archive_expires_at) WHERE state='archived';
CREATE INDEX guest_drafts_cleanup_pending ON guest_drafts(updated_at) WHERE state IN ('archived','claimed','expired') AND cleaned_at IS NULL;
