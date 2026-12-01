CREATE TABLE workos_signup_sweep (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  event_cursor TEXT CHECK (length(event_cursor) BETWEEN 1 AND 200)
) STRICT;
INSERT INTO workos_signup_sweep (singleton, event_cursor) VALUES (1, NULL);

CREATE TABLE workos_signup_retries (
  workos_user_id TEXT PRIMARY KEY,
  last_attempt_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX workos_signup_retries_due ON workos_signup_retries(last_attempt_at, workos_user_id);
