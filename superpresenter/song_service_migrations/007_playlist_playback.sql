CREATE TABLE playlist_playback (
    playlist_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    part INTEGER NOT NULL DEFAULT 0,
    controller TEXT,
    lease_until REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (playlist_id, version),
    FOREIGN KEY (playlist_id, version) REFERENCES playlist_versions(playlist_id, version) ON DELETE CASCADE
);
