-- 0006 (r6): a completed fixture whose NULL side somehow gains a team changes
-- fixture_loser/winner derivation - invalidate reviewed generations if it ever
-- happens. Generation's own fills always target status='upcoming' (guarded),
-- so these never fire for own fills. Under supported writes a TBD fixture is
-- unscorable (fixture-link guard), so completed+NULL should be impossible;
-- these triggers make it loudly invalidating instead of silently assumed.
CREATE TRIGGER bsr_fixtures_upd_teama_completed AFTER UPDATE OF team_a ON fixtures WHEN OLD.team_a IS NULL AND OLD.status='completed' BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
CREATE TRIGGER bsr_fixtures_upd_teamb_completed AFTER UPDATE OF team_b ON fixtures WHEN OLD.team_b IS NULL AND OLD.status='completed' BEGIN INSERT INTO bracket_source_rev(id,rev) VALUES ('*',1) ON CONFLICT(id) DO UPDATE SET rev=rev+1; END;
