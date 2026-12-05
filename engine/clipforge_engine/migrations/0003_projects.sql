-- T2 (docs/05 §7.4): the editor project of a scan, one row per job, autosaved by the app.
-- project_json = the timeline model (app/src/editor/model/types.ts, v 1); history_json = its last undo
-- steps, or NULL. rev goes up by one per save. Removing the recording removes it (vods → jobs → projects).
CREATE TABLE projects (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  project_json TEXT NOT NULL,
  history_json TEXT,
  rev INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
