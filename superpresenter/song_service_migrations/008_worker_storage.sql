CREATE TABLE worker_epoch (
    epoch INTEGER NOT NULL
);
INSERT INTO worker_epoch VALUES (0);
CREATE TABLE worker_write_guard (
    valid INTEGER NOT NULL CONSTRAINT worker_epoch_match CHECK (valid = 1)
);

CREATE TABLE worker_song_search (
    song_id TEXT PRIMARY KEY NOT NULL REFERENCES songs,
    title_key TEXT NOT NULL,
    lyrics_key TEXT NOT NULL,
    sections TEXT NOT NULL
);
