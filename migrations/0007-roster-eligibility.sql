CREATE TABLE IF NOT EXISTS roster_eligibility (
 edition_id TEXT NOT NULL, team_id TEXT NOT NULL, player_id TEXT NOT NULL,
 decision TEXT NOT NULL CHECK(decision IN ('verified','override')),
 checked_reg TEXT NOT NULL, checked_name TEXT NOT NULL, roster_created_at INTEGER,
 actor TEXT NOT NULL, reason TEXT NOT NULL, checked_at INTEGER NOT NULL,
 PRIMARY KEY(edition_id,team_id,player_id)
);
