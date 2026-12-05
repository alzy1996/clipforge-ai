-- T3 (docs/05 §8.8): montage exports of the editor's timeline, one row per batch × format. Not in
-- `exports`, whose clip_id is NOT NULL: a montage has no single clip. Removing the recording removes its
-- rows (vods → jobs → timeline_exports). rev = the project revision the app rendered (recorded only).
-- status: queued → running → done | failed | cancelled; a row still running when the engine starts
-- becomes failed with error_code INTERRUPTED. qc_json = the measured QC (frames, LUFS, true peak, decode).
CREATE TABLE timeline_exports (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  rev INTEGER,
  batch_id TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('16x9','9x16')),
  path TEXT,
  encoder TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled')),
  frames INTEGER,
  lufs REAL,
  true_peak_db REAL,
  size_bytes INTEGER,
  qc_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX timeline_exports_job ON timeline_exports(job_id);
CREATE INDEX timeline_exports_batch ON timeline_exports(batch_id);
