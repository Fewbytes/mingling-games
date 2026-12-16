-- Multi-event: each meetup ("room") has its own game and event log.
CREATE TABLE IF NOT EXISTS rooms (
  slug       TEXT PRIMARY KEY,          -- URL id: /e/<slug>/
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  archived   INTEGER NOT NULL DEFAULT 0 -- hidden from the event picker
);
ALTER TABLE events ADD COLUMN room TEXT NOT NULL DEFAULT 'main';
CREATE INDEX IF NOT EXISTS events_room_seq ON events (room, seq);
