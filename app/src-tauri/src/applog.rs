//! logs\app-YYYYMMDD.log (UTC days): the shell's own notes plus what the engine writes to stderr
//! (start-up errors and Python tracebacks land here before the engine's own log exists), except the
//! engine's INFO and DEBUG lines: those are already in its engine-*.log (`engine_info_line`).
//! Files older than 7 days are removed at start, like the engine's engine-*.log (docs/02 §3).
//! "Export logs" (logs.export) zips this folder, so the app log travels with the engine log.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const KEEP: Duration = Duration::from_secs(7 * 24 * 3600);

#[derive(Clone)]
pub struct AppLog {
    inner: Arc<Mutex<Inner>>,
}

struct Inner {
    dir: PathBuf,
    day: String,
    file: Option<File>,
}

impl AppLog {
    pub fn open(dir: &Path) -> std::io::Result<Self> {
        fs::create_dir_all(dir)?;
        prune(dir);
        Ok(Self { inner: Arc::new(Mutex::new(Inner { dir: dir.to_path_buf(), day: String::new(), file: None })) })
    }

    /// One line: `2026-12-04T07:31:02.512Z [source] text`. Never fails (a full disk must not stop the app).
    pub fn line(&self, source: &str, text: &str) {
        let (day, stamp) = utc_now();
        let mut g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if g.day != day || g.file.is_none() {
            let path = g.dir.join(format!("app-{day}.log"));
            g.file = OpenOptions::new().create(true).append(true).open(path).ok();
            g.day = day;
        }
        if let Some(f) = g.file.as_mut() {
            let _ = writeln!(f, "{stamp} [{source}] {}", text.trim_end());
        }
    }
}

/// True for one of the engine's own INFO or DEBUG log lines, e.g.
/// `2026-12-04 09:51:56,123 INFO clipforge.core: hello from app 0.1.0` (the format set in
/// engine/clipforge_engine/log.py; a test there pins it). Warnings, errors, tracebacks and any other
/// output are not, so they stay in the app log. If the format ever changes, lines are copied twice
/// again, never lost.
pub fn engine_info_line(line: &[u8]) -> bool {
    const STAMP: &[u8] = b"0000-00-00 00:00:00,000 ";
    let Some(rest) = line.get(STAMP.len()..) else { return false };
    let stamp_ok = STAMP.iter().zip(line).all(|(p, c)| if *p == b'0' { c.is_ascii_digit() } else { p == c });
    stamp_ok && (rest.starts_with(b"INFO ") || rest.starts_with(b"DEBUG "))
}

fn prune(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !(name.starts_with("app-") && name.ends_with(".log")) {
            continue;
        }
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > KEEP);
        if old {
            let _ = fs::remove_file(e.path());
        }
    }
}

/// ("YYYYMMDD", "YYYY-MM-DDTHH:MM:SS.mmmZ") for now, in UTC.
fn utc_now() -> (String, String) {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    stamp(d)
}

fn stamp(since_epoch: Duration) -> (String, String) {
    let secs = since_epoch.as_secs();
    let (y, m, d) = civil_from_days((secs / 86_400) as i64);
    let s = secs % 86_400;
    (
        format!("{y:04}{m:02}{d:02}"),
        format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", s / 3600, s / 60 % 60, s % 60, since_epoch.subsec_millis()),
    )
}

/// Days since 1970-01-01 → (year, month, day), proleptic Gregorian (H. Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(11_016), (2000, 2, 29));
        assert_eq!(civil_from_days(20_791), (2026, 12, 4));
        assert_eq!(civil_from_days(-1), (1969, 12, 31));
    }

    #[test]
    fn stamp_format() {
        let (day, s) = stamp(Duration::from_millis(20_791 * 86_400_000 + 7 * 3_600_000 + 31 * 60_000 + 2_512));
        assert_eq!(day, "20261204");
        assert_eq!(s, "2026-12-04T07:31:02.512Z");
    }

    #[test]
    fn engine_info_lines_are_recognised_and_nothing_else() {
        for skip in [
            "2026-12-04 09:51:56,123 INFO clipforge.core: hello from app 0.1.0\n",
            "2026-12-04 09:51:56,123 DEBUG clipforge.jobs: tick",
        ] {
            assert!(engine_info_line(skip.as_bytes()), "{skip}");
        }
        for keep in [
            "2026-12-04 09:51:56,123 WARNING clipforge.engine: command x (id c9) still running after 120 s",
            "2026-12-04 09:51:56,123 ERROR clipforge.jobs: stage see failed",
            "Traceback (most recent call last):",
            "  File \"core.py\", line 115, in hello",
            "2026-12-04 09:51:56 INFO no milliseconds: not the engine's format",
            "2026-12-04 09:51:56,123 INFORMATION not a level",
            "INFO 2026-12-04 09:51:56,123",
            "2026-12-04",
            "",
        ] {
            assert!(!engine_info_line(keep.as_bytes()), "{keep}");
        }
    }

    #[test]
    fn writes_and_appends() {
        let dir = std::env::temp_dir().join(format!("cf-applog-{}", std::process::id()));
        let log = AppLog::open(&dir).unwrap();
        log.line("app", "one\n");
        log.line("engine", "two");
        let (day, _) = utc_now();
        let text = fs::read_to_string(dir.join(format!("app-{day}.log"))).unwrap();
        let _ = fs::remove_dir_all(&dir);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].ends_with("[app] one") && lines[1].ends_with("[engine] two"));
    }
}
