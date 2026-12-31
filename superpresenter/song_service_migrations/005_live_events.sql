CREATE TABLE live_events (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    active_entry INTEGER,
    part INTEGER NOT NULL DEFAULT 0,
    controller TEXT,
    lease_until REAL NOT NULL DEFAULT 0
);

CREATE TABLE live_event_queue (
    id INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES live_events(id),
    song_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    FOREIGN KEY (song_id, revision) REFERENCES song_revisions(song_id, revision)
);

CREATE INDEX live_event_queue_event ON live_event_queue(event_id, id);
