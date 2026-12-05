-- T2 (docs/05 §7.4): copies of saved editor projects the app could not open (damaged, or made by a newer
-- version). project.save {backup: true} copies the row it is about to replace here first, so such a
-- project is never lost to an autosave. Removing the recording removes them (vods → jobs → backups).
CREATE TABLE project_backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  project_json TEXT NOT NULL,
  history_json TEXT,
  rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  backed_up_at TEXT NOT NULL
);
CREATE INDEX project_backups_job ON project_backups(job_id);
