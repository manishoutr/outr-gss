-- 86/87 hardening (Main release review): explicit destination side per slot
-- ('a' = Team A, 'b' = Team B). The side is part of the slot config so
-- resolution can never shift a team into the wrong place when the other side
-- is unresolved.
-- Apply once: npx wrangler d1 execute <db> --remote --file=migrations/0002-bracket-side.sql
-- (A "duplicate column name: side" error means it is already applied.)
-- Rollback: ALTER TABLE bracket_slots DROP COLUMN side;
ALTER TABLE bracket_slots ADD COLUMN side TEXT NOT NULL DEFAULT '';
