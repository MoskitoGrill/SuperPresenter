CREATE TABLE song_versions (
    song_id TEXT PRIMARY KEY NOT NULL REFERENCES songs,
    family_id TEXT REFERENCES songs,
    label TEXT NOT NULL,
    source_hint TEXT
);
CREATE INDEX song_versions_family ON song_versions(family_id);
