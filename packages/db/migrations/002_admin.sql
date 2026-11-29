CREATE TABLE sessions (digest bytea PRIMARY KEY, expires_at timestamptz NOT NULL);
CREATE INDEX sessions_expiry ON sessions(expires_at);
