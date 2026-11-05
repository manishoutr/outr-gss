-- Accepted live scoring snapshots only. First/last are observed write times, not
-- time worked, continuous connection, or a per-ball event count.
CREATE TABLE IF NOT EXISTS scoring_activity (
 id TEXT PRIMARY KEY,
 edition_id TEXT NOT NULL,
 match_key TEXT NOT NULL,
 sport TEXT NOT NULL,
 actor TEXT NOT NULL,
 lease_since INTEGER NOT NULL,
 first_at INTEGER NOT NULL,
 last_at INTEGER NOT NULL,
 last_rev INTEGER NOT NULL DEFAULT 0,
 accepted_updates INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scoring_activity_edition ON scoring_activity(edition_id,last_at DESC);
