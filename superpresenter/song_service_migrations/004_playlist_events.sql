CREATE TABLE playlist_events (
    sunday TEXT NOT NULL,
    band_id TEXT NOT NULL REFERENCES bands,
    name TEXT NOT NULL,
    PRIMARY KEY (sunday, band_id)
);
