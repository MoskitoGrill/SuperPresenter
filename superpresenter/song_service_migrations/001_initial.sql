CREATE TABLE accounts (
    username TEXT PRIMARY KEY NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('leader', 'member', 'desktop')),
    password TEXT,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    CHECK ((role = 'desktop') = (password IS NULL))
);

CREATE TABLE tokens (
    digest TEXT PRIMARY KEY NOT NULL,
    username TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
    expires_at INTEGER
);
CREATE INDEX tokens_expiry ON tokens(expires_at);

CREATE TABLE songs (
    id TEXT PRIMARY KEY NOT NULL
);

CREATE TABLE song_revisions (
    song_id TEXT NOT NULL REFERENCES songs,
    revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    xml TEXT NOT NULL,
    created_by TEXT REFERENCES accounts ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (song_id, revision)
);

CREATE TABLE bands (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL
);
INSERT INTO bands VALUES ('default', 'Výchozí kapela');

CREATE TABLE playlists (
    id TEXT PRIMARY KEY NOT NULL,
    sunday TEXT NOT NULL,
    band_id TEXT NOT NULL REFERENCES bands,
    UNIQUE (sunday, band_id)
);

CREATE TABLE playlist_readers (
    playlist_id TEXT NOT NULL REFERENCES playlists,
    username TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
    PRIMARY KEY (playlist_id, username)
);

CREATE TABLE playlist_versions (
    playlist_id TEXT NOT NULL REFERENCES playlists,
    version INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft', 'confirmed')),
    created_by TEXT REFERENCES accounts ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (playlist_id, version)
);

CREATE TABLE playlist_items (
    playlist_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    position INTEGER NOT NULL,
    song_id TEXT NOT NULL,
    song_revision INTEGER NOT NULL,
    arrangement TEXT NOT NULL,
    PRIMARY KEY (playlist_id, version, position),
    FOREIGN KEY (playlist_id, version) REFERENCES playlist_versions,
    FOREIGN KEY (song_id, song_revision) REFERENCES song_revisions
);
