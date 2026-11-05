-- 0005 (r5): close stale-qualification gaps found in review.
-- Fixture team OVERWRITES are resolution inputs: fixture_winner/loser mappings
-- derive the loser from a completed source fixture's teams, and a target
-- fixture's untouched side is part of the reviewed snapshot. Generation fills
-- only ever write NULL sides (the guarded UPDATE requires it and uses a
-- dynamic SET naming only the sides it fills), so WHEN OLD.team_x IS NOT NULL
-- fires on genuine team CHANGES only - a multi-target generation never
-- self-invalidates.
-- Rollback order: DROP these triggers (and 0004's) BEFORE dropping
-- bracket_source_rev. Keeping triggers while rolling the worker back is safe:
-- extra bumps only invalidate earlier, never accept stale writes.
CREATE TRIGGER bsr_fixtures_upd_teama AFTER UPDATE OF team_a ON fixtures WHEN OLD.team_a IS NOT NULL BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER bsr_fixtures_upd_teamb AFTER UPDATE OF team_b ON fixtures WHEN OLD.team_b IS NOT NULL BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
-- points_adjustments and bracket_tiebreak are resolution inputs; the app only
-- inserts/upserts them today, but cover UPDATE/DELETE so no future path can
-- change them without invalidating reviewed generations.
CREATE TRIGGER bsr_points_upd AFTER UPDATE ON points_adjustments BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER bsr_points_del AFTER DELETE ON points_adjustments BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER bsr_tiebreak_del AFTER DELETE ON bracket_tiebreak BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
