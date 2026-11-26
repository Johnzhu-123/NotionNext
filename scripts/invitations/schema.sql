-- Dedicated invitation data. Never apply cache TTLs or eviction to these rows.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS invitation_codes (
  hash TEXT PRIMARY KEY CHECK(length(hash) = 64),
  batch_id TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  legacy INTEGER NOT NULL DEFAULT 0 CHECK(legacy IN (0, 1)),
  reserved_hash TEXT UNIQUE,
  reserved_until INTEGER,
  redeemed_by TEXT UNIQUE,
  redeemed_at INTEGER,
  revoked_at INTEGER,
  CHECK((reserved_hash IS NULL) = (reserved_until IS NULL)),
  CHECK((redeemed_by IS NULL) = (redeemed_at IS NULL))
);

CREATE TABLE IF NOT EXISTS invitation_users (
  user_id TEXT PRIMARY KEY,
  code_hash TEXT UNIQUE REFERENCES invitation_codes(hash),
  kind TEXT NOT NULL CHECK(kind IN ('invite', 'legacy')),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  CHECK((kind = 'invite' AND code_hash IS NOT NULL) OR
        (kind = 'legacy' AND code_hash IS NULL))
);

CREATE TABLE IF NOT EXISTS invitation_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

-- INSERTing the user and permanently redeeming the code must succeed or roll
-- back together. This also works through D1 REST's single-statement API.
CREATE TRIGGER IF NOT EXISTS invitation_redeem
AFTER INSERT ON invitation_users
WHEN NEW.kind = 'invite'
BEGIN
  UPDATE invitation_codes SET
    redeemed_by = NEW.user_id,
    redeemed_at = NEW.created_at,
    reserved_hash = NULL,
    reserved_until = NULL
  WHERE hash = NEW.code_hash AND redeemed_by IS NULL AND revoked_at IS NULL
    AND reserved_until > NEW.created_at;
  SELECT CASE WHEN changes() != 1
    THEN RAISE(ABORT, 'invitation_unavailable') END;
END;

-- Verified purchase identities are registered only by the trusted local CLI.
-- Append these tables to existing installations; do not rebuild user records.
CREATE TABLE IF NOT EXISTS invitation_legacy_entitlements (
  external_key TEXT PRIMARY KEY NOT NULL CHECK(
    substr(external_key, 1, 9) = 'linux_do:' AND
    length(external_key) BETWEEN 10 AND 41 AND
    substr(external_key, 10, 1) BETWEEN '1' AND '9' AND
    substr(external_key, 10) NOT GLOB '*[^0-9]*'
  ),
  registered_at INTEGER NOT NULL CHECK(
    typeof(registered_at) = 'integer' AND registered_at BETWEEN 1 AND 9007199254740991
  ),
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS invitation_legacy_claims (
  external_key TEXT PRIMARY KEY NOT NULL REFERENCES invitation_legacy_entitlements(external_key),
  user_id TEXT NOT NULL UNIQUE REFERENCES invitation_users(user_id),
  claimed_at INTEGER NOT NULL CHECK(
    typeof(claimed_at) = 'integer' AND claimed_at BETWEEN 1 AND 9007199254740991
  )
);

-- This INSERT and user creation are one SQLite statement/transaction. Existing
-- invite, manual legacy, and revoked records are never overwritten or revived.
CREATE TRIGGER IF NOT EXISTS invitation_legacy_claim
AFTER INSERT ON invitation_legacy_claims
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM invitation_legacy_entitlements
    WHERE external_key = NEW.external_key AND revoked_at IS NULL
  ) THEN RAISE(ABORT, 'invitation_legacy_unavailable') END;
  INSERT INTO invitation_users (user_id, kind, created_at)
  VALUES (NEW.user_id, 'legacy', NEW.claimed_at)
  ON CONFLICT(user_id) DO NOTHING;
END;

-- A later re-import, account deletion, or retry cannot free or reassign a
-- purchased identity. Revoke access on invitation_users instead of deleting it.
CREATE TRIGGER IF NOT EXISTS invitation_legacy_claim_no_update
BEFORE UPDATE ON invitation_legacy_claims
BEGIN
  SELECT RAISE(ABORT, 'invitation_legacy_binding_immutable');
END;

CREATE TRIGGER IF NOT EXISTS invitation_legacy_claim_no_delete
BEFORE DELETE ON invitation_legacy_claims
BEGIN
  SELECT RAISE(ABORT, 'invitation_legacy_binding_immutable');
END;
