-- 86/87 bracket qualification tables. Idempotent: safe to re-run.
-- Apply:  npx wrangler d1 execute <db> --remote --file=migrations/0001-bracket.sql
-- Rollback: DROP TABLE IF EXISTS bracket_slots; DROP TABLE IF EXISTS bracket_tiebreak;
-- (prod release 83f5c2fa never references these tables, so rollback only
-- removes bracket configuration data, never match/team/fixture data.)
CREATE TABLE IF NOT EXISTS bracket_slots (id TEXT PRIMARY KEY, edition_id TEXT NOT NULL, sport TEXT NOT NULL, stage TEXT NOT NULL, slot TEXT NOT NULL, fixture_label TEXT, source_kind TEXT NOT NULL, source_ref TEXT NOT NULL, created_by TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS bracket_tiebreak (edition_id TEXT NOT NULL, sport TEXT NOT NULL, rules_json TEXT NOT NULL, updated_by TEXT, updated_at INTEGER, PRIMARY KEY (edition_id, sport));
