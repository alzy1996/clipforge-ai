-- P2 step 8 (docs/02 §8, §12)
-- 1. Job options survive a restart or resume: export folder, 9:16 layout, top N, detected caption language.
ALTER TABLE jobs ADD COLUMN options_json TEXT NOT NULL DEFAULT '{}';
-- 2. Every export keeps its measured QC (loudness, true peak, duration, passes): a fail is flagged, never hidden.
ALTER TABLE exports ADD COLUMN qc_json TEXT;
