-- T5 (docs/05 §9.2): files the user imports into the editor (music, own videos, images). Not tied to a scan:
-- they stay in the library across scans. path = the user's own file (never moved or deleted by the engine);
-- the engine keeps its own copies under cache/assets/<id>/ (proxy_name: proxy.mp4 | audio.m4a | image.png
-- | image.jpg, plus wave.json for sound). Re-importing the same path returns the same row (rebuilt when the
-- file changed: size or mtime_ns). lufs = integrated loudness of the sound (ebur128 I), NULL when silent.
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('video','image','audio')),
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mtime_ns INTEGER NOT NULL,
  duration_s REAL NOT NULL,
  width INTEGER, height INTEGER, fps_num INTEGER, fps_den INTEGER,
  has_audio INTEGER NOT NULL DEFAULT 0,
  lufs REAL,
  proxy_name TEXT NOT NULL,
  probe_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
