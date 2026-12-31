ALTER TABLE playlist_items ADD COLUMN snapshot_xml TEXT;
ALTER TABLE playlist_versions ADD COLUMN source_draft INTEGER;

CREATE TABLE playlist_review_dismissals (
    playlist_id TEXT NOT NULL REFERENCES playlists,
    position INTEGER NOT NULL,
    song_id TEXT NOT NULL,
    base_revision INTEGER NOT NULL,
    proposed_revision INTEGER NOT NULL,
    PRIMARY KEY (playlist_id, position, song_id, base_revision, proposed_revision),
    FOREIGN KEY (song_id, base_revision) REFERENCES song_revisions,
    FOREIGN KEY (song_id, proposed_revision) REFERENCES song_revisions
);
