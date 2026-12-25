-- Bluesky sessions rotate: access tokens last minutes and each refresh token
-- works once. They live apart from owned_accounts so a refresh rewrites one row.
-- `subject` is an owned account ID, or 'courier'.
CREATE TABLE bsky_sessions (
  subject TEXT PRIMARY KEY,
  owner   TEXT NOT NULL,
  sealed  TEXT NOT NULL,               -- vault envelope: tokens and the DPoP key
  lease   INTEGER NOT NULL DEFAULT 0   -- one refresh at a time, until this second
);
CREATE TRIGGER bsky_session_purge AFTER DELETE ON owned_accounts BEGIN
  DELETE FROM bsky_sessions WHERE subject=old.id;
END;
CREATE TRIGGER bsky_session_revoke AFTER UPDATE OF status ON owned_accounts
WHEN new.status='revoked' BEGIN
  DELETE FROM bsky_sessions WHERE subject=new.id;
END;
CREATE TRIGGER bsky_courier_purge AFTER DELETE ON couriers BEGIN
  DELETE FROM bsky_sessions WHERE subject='courier';
END;
-- A login in progress. `state` and `ticket` are stored hashed and work once.
CREATE TABLE bsky_logins (
  state      TEXT PRIMARY KEY,
  claim      TEXT NOT NULL,            -- hash of a secret only the starting browser holds
  ticket     TEXT UNIQUE,
  sealed     TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
-- The key this installation proves itself with. Created on first use.
CREATE TABLE bsky_client_key (id INTEGER PRIMARY KEY CHECK(id=1), sealed TEXT NOT NULL);
INSERT INTO schema_version VALUES(15,strftime('%Y-%m-%dT%H:%M:%SZ','now'),'Bluesky sessions and logins');
