ALTER TABLE live_event_queue RENAME TO live_event_queue_old;

CREATE TABLE live_event_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL REFERENCES live_events(id),
    song_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    FOREIGN KEY (song_id, revision) REFERENCES song_revisions(song_id, revision)
);

INSERT INTO live_event_queue (id, event_id, song_id, revision)
    SELECT id, event_id, song_id, revision FROM live_event_queue_old;

DROP TABLE live_event_queue_old;

CREATE INDEX live_event_queue_event ON live_event_queue(event_id, id);
