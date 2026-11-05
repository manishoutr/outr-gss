-- Atomic first statement of a fixture-plan batch. D1 batch rolls back on error.
-- The trigger rejects a stale preview before any fixture or slot insertion.
-- Unique token makes a duplicate/concurrent retry fail without partial writes.
CREATE TABLE IF NOT EXISTS fixture_plan_commits (
 token TEXT PRIMARY KEY,
 expected_rev INTEGER NOT NULL,
 edition_id TEXT NOT NULL,
 sport TEXT NOT NULL,
 created_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS fixture_plan_commit_guard BEFORE INSERT ON fixture_plan_commits
WHEN NEW.expected_rev != COALESCE((SELECT rev FROM bracket_source_rev WHERE id='*'),0)
BEGIN SELECT RAISE(ABORT,'Draft is stale; preview again'); END;
