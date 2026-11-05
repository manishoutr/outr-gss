-- 86/87 hardening r4 (Main release review): revision bumps move INTO the data
-- boundary. Each trigger bumps the global bracket_source_rev atomically within
-- the same statement/transaction as the source write, so no interleaving of
-- "source write -> generation write -> bump" can land a stale qualifier, and
-- coverage no longer depends on audit action names or write paths (scorer
-- sync, imports, corrections, admin - every path hits the same triggers).
-- Column-scoped where safe: fixtures.team_a/team_b fills by generation do NOT
-- bump (generation's own writes must not invalidate its remaining targets);
-- status/label/pool/stage/sport/deleted changes do.
-- Apply once: npx wrangler d1 execute <db> --remote --file=migrations/0004-bracket-rev-triggers.sql
-- Rollback: DROP TRIGGER statements for each name below (idempotent IF EXISTS).
CREATE TRIGGER IF NOT EXISTS bsr_matches_ins AFTER INSERT ON matches BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_matches_upd AFTER UPDATE ON matches BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_matches_del AFTER DELETE ON matches BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_innings_ins AFTER INSERT ON match_innings BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_innings_upd AFTER UPDATE ON match_innings BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_innings_del AFTER DELETE ON match_innings BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_fixtures_ins AFTER INSERT ON fixtures BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_fixtures_upd AFTER UPDATE OF status,label,pool,stage,sport,deleted ON fixtures BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_fixtures_del AFTER DELETE ON fixtures BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_teams_ins AFTER INSERT ON teams BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_teams_upd AFTER UPDATE ON teams BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_teams_del AFTER DELETE ON teams BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_points_ins AFTER INSERT ON points_adjustments BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_slots_ins AFTER INSERT ON bracket_slots BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_slots_upd AFTER UPDATE ON bracket_slots BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_slots_del AFTER DELETE ON bracket_slots BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_tiebreak_ins AFTER INSERT ON bracket_tiebreak BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_tiebreak_upd AFTER UPDATE ON bracket_tiebreak BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER IF NOT EXISTS bsr_editions_upd AFTER UPDATE ON editions BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
-- Rollback:
-- DROP TRIGGER IF EXISTS bsr_matches_ins; DROP TRIGGER IF EXISTS bsr_matches_upd; DROP TRIGGER IF EXISTS bsr_matches_del;
-- DROP TRIGGER IF EXISTS bsr_innings_ins; DROP TRIGGER IF EXISTS bsr_innings_upd; DROP TRIGGER IF EXISTS bsr_innings_del;
-- DROP TRIGGER IF EXISTS bsr_fixtures_ins; DROP TRIGGER IF EXISTS bsr_fixtures_upd; DROP TRIGGER IF EXISTS bsr_fixtures_del;
-- DROP TRIGGER IF EXISTS bsr_teams_ins; DROP TRIGGER IF EXISTS bsr_teams_upd; DROP TRIGGER IF EXISTS bsr_teams_del;
-- DROP TRIGGER IF EXISTS bsr_points_ins;
-- DROP TRIGGER IF EXISTS bsr_slots_ins; DROP TRIGGER IF EXISTS bsr_slots_upd; DROP TRIGGER IF EXISTS bsr_slots_del;
-- DROP TRIGGER IF EXISTS bsr_tiebreak_ins; DROP TRIGGER IF EXISTS bsr_tiebreak_upd;
-- DROP TRIGGER IF EXISTS bsr_editions_upd;
