-- 0001_init: the Phase 1 data model (docs/02 §8), unchanged.
CREATE TABLE schema_version (version INTEGER NOT NULL);

CREATE TABLE settings (
  key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE vods (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL, size_bytes INTEGER NOT NULL, mtime_utc TEXT,
  duration_s REAL NOT NULL, width INTEGER, height INTEGER,
  fps_num INTEGER, fps_den INTEGER, is_vfr INTEGER NOT NULL DEFAULT 0,
  vcodec TEXT, keyframe_gap_s REAL,
  tracks_json TEXT NOT NULL,
  mic_track INTEGER,
  start_utc TEXT, start_source TEXT CHECK (start_source IN ('filename','obs','mtime','ctime','manual')),
  game_id TEXT, game_source TEXT CHECK (game_source IN ('filename','folder','vlm','manual')),
  game_confidence REAL,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new','processing','ready','interrupted','failed','missing')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  vod_id TEXT NOT NULL REFERENCES vods(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('skill','funny','both','marked_only')),
  formats_json TEXT NOT NULL, caption_lang TEXT NOT NULL DEFAULT 'auto',
  profile_id TEXT NOT NULL, profile_version INTEGER NOT NULL,
  tier TEXT NOT NULL, engine_version TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('queued','running','paused','done','failed','cancelled','interrupted')),
  stage TEXT, error_code TEXT,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
);

CREATE TABLE stage_runs (
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','done','failed','skipped','cancelled')),
  artifact TEXT, started_at TEXT, finished_at TEXT, duration_s REAL,
  PRIMARY KEY (job_id, stage)
);

CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  t_s REAL NOT NULL, dur_s REAL NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,
  name TEXT,
  value REAL NOT NULL,
  source TEXT NOT NULL,
  payload_json TEXT
);
CREATE INDEX events_job_t ON events(job_id, t_s);

CREATE TABLE segments (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  t0_s REAL NOT NULL, t1_s REAL NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('black','frozen','menu','speech')),
  source TEXT NOT NULL
);

CREATE TABLE clips (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  rank INTEGER, kind TEXT NOT NULL CHECK (kind IN ('skill','funny','mark')),
  anchor_s REAL NOT NULL,
  in_s REAL NOT NULL, out_s REAL NOT NULL,
  user_in_s REAL, user_out_s REAL,
  s_funny REAL, s_skill REAL, s_pre REAL NOT NULL,
  vlm_keep INTEGER, vlm_score REAL,
  vlm_kind TEXT CHECK (vlm_kind IN ('skill','funny','other')),
  s_final REAL NOT NULL,
  signals_json TEXT NOT NULL,
  title TEXT, hook TEXT, reason TEXT,
  captions_on INTEGER NOT NULL DEFAULT 1, caption_lang TEXT,
  status TEXT NOT NULL DEFAULT 'candidate'
    CHECK (status IN ('candidate','kept','deleted','exported')),
  updated_by TEXT NOT NULL DEFAULT 'engine' CHECK (updated_by IN ('engine','user')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE words (
  clip_id TEXT NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  i INTEGER NOT NULL,
  t0_s REAL NOT NULL, t1_s REAL NOT NULL,
  text TEXT NOT NULL, prob REAL,
  user_text TEXT, hidden INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (clip_id, i)
);

CREATE TABLE marks (
  id INTEGER PRIMARY KEY,
  t_utc TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('hotkey','obs','manual')),
  vod_id TEXT REFERENCES vods(id) ON DELETE SET NULL,
  t_vod_s REAL,
  label TEXT,
  UNIQUE (t_utc, source)
);

CREATE TABLE layouts (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL UNIQUE,
  crop_x REAL,
  facecam_json TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);

CREATE TABLE exports (
  id TEXT PRIMARY KEY,
  clip_id TEXT NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  format TEXT NOT NULL CHECK (format IN ('16x9','9x16')),
  layout TEXT, path TEXT, encoder TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled')),
  lufs REAL, true_peak_db REAL, size_bytes INTEGER, duration_s REAL, error_code TEXT,
  created_at TEXT NOT NULL, finished_at TEXT
);

CREATE TABLE labels (
  id INTEGER PRIMARY KEY,
  vod_fingerprint TEXT NOT NULL,
  t0_s REAL NOT NULL, t1_s REAL NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('KEEP','DELETE')),
  kind TEXT CHECK (kind IN ('skill','funny','other')),
  note TEXT, created_at TEXT NOT NULL
);

CREATE TABLE models (
  name TEXT PRIMARY KEY, version TEXT NOT NULL, path TEXT NOT NULL,
  sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('missing','downloading','ready','corrupt')),
  updated_at TEXT NOT NULL
);
