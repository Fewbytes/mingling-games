-- Append-only game event log. Replaying rows in seq order rebuilds the game.
CREATE TABLE IF NOT EXISTS events (
  seq   INTEGER PRIMARY KEY AUTOINCREMENT,
  t     INTEGER NOT NULL,           -- ms since epoch
  type  TEXT    NOT NULL,           -- 'join' | 'connect'
  a     TEXT    NOT NULL,
  b     TEXT,
  attrs TEXT                        -- JSON
);
