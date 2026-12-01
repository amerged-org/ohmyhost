-- Forward-only. No historical checkout, provider or user identifiers are exposed to analytics.
CREATE TABLE paid_checkout_conversions (
  checkout_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE CASCADE,
  workos_user_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  grant_key TEXT UNIQUE REFERENCES credit_grant(key) ON DELETE CASCADE,
  receipt_id TEXT UNIQUE,
  paid_at TEXT,
  value_minor INTEGER CHECK(value_minor > 0),
  ga4_claimed_at TEXT,
  ads_claimed_at TEXT,
  FOREIGN KEY(organization_id,workos_user_id) REFERENCES organization_memberships(organization_id,workos_user_id) ON DELETE CASCADE,
  CHECK ((grant_key IS NULL AND receipt_id IS NULL AND paid_at IS NULL AND value_minor IS NULL AND ga4_claimed_at IS NULL AND ads_claimed_at IS NULL)
      OR (grant_key IS NOT NULL AND receipt_id IS NOT NULL AND paid_at IS NOT NULL AND value_minor IS NOT NULL))
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX first_paid_conversion_per_organization
  ON paid_checkout_conversions(organization_id) WHERE grant_key IS NOT NULL;
CREATE INDEX conversion_checkout_membership
  ON paid_checkout_conversions(organization_id,workos_user_id);

CREATE TABLE signup_conversion_claims (
  workos_user_id TEXT NOT NULL REFERENCES user_signup(workos_user_id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('ga4','openai_ads')),
  organization_id TEXT NOT NULL REFERENCES organizations(organization_id) ON DELETE CASCADE,
  claimed_at TEXT NOT NULL,
  acquisition_creative TEXT,
  acquisition_context TEXT,
  CHECK ((acquisition_creative IS NULL) = (acquisition_context IS NULL)),
  PRIMARY KEY (workos_user_id,provider)
) STRICT, WITHOUT ROWID;

CREATE INDEX conversion_checkout_expiry ON paid_checkout_conversions(COALESCE(paid_at,started_at));
CREATE INDEX conversion_signup_expiry ON signup_conversion_claims(claimed_at);
-- Eligibility also enforces expiry on reads. Physically clear bounded batches as new receipts arrive.
CREATE TRIGGER conversion_checkout_retention AFTER INSERT ON paid_checkout_conversions BEGIN
  DELETE FROM paid_checkout_conversions WHERE checkout_id IN (
    SELECT checkout_id FROM paid_checkout_conversions WHERE COALESCE(paid_at,started_at)<strftime('%Y-%m-%dT%H:%M:%f',NEW.started_at,'-7 days')||'000Z' ORDER BY COALESCE(paid_at,started_at) LIMIT 100);
END;
CREATE TRIGGER conversion_signup_retention AFTER INSERT ON signup_conversion_claims BEGIN
  DELETE FROM signup_conversion_claims WHERE (workos_user_id,provider) IN (
    SELECT workos_user_id,provider FROM signup_conversion_claims WHERE claimed_at<strftime('%Y-%m-%dT%H:%M:%f',NEW.claimed_at,'-30 days')||'000Z' ORDER BY claimed_at LIMIT 100);
  DELETE FROM paid_checkout_conversions WHERE checkout_id IN (
    SELECT checkout_id FROM paid_checkout_conversions WHERE COALESCE(paid_at,started_at)<strftime('%Y-%m-%dT%H:%M:%f',NEW.claimed_at,'-7 days')||'000Z' ORDER BY COALESCE(paid_at,started_at) LIMIT 100);
END;
CREATE TRIGGER conversion_deleted_workspace AFTER UPDATE OF state ON organizations
WHEN NEW.state='deleted' AND OLD.state<>'deleted' BEGIN
  DELETE FROM paid_checkout_conversions WHERE organization_id=NEW.organization_id;
  DELETE FROM signup_conversion_claims WHERE organization_id=NEW.organization_id;
END;
CREATE INDEX conversion_signup_workspace ON signup_conversion_claims(organization_id);
CREATE TRIGGER conversion_revoked_membership AFTER UPDATE OF state ON organization_memberships
WHEN NEW.state='revoked' AND OLD.state<>'revoked' BEGIN
  DELETE FROM paid_checkout_conversions WHERE organization_id=NEW.organization_id AND workos_user_id=NEW.workos_user_id;
  DELETE FROM signup_conversion_claims WHERE organization_id=NEW.organization_id AND workos_user_id=NEW.workos_user_id;
END;

CREATE INDEX conversion_checkout_user ON paid_checkout_conversions(workos_user_id);
CREATE TRIGGER conversion_deleted_user_signup AFTER DELETE ON user_signup BEGIN
  DELETE FROM paid_checkout_conversions WHERE workos_user_id=OLD.workos_user_id;
END;
