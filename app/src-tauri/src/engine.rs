//! The engine process (docs/02 §3 "Process model"): started from the bundle's launch.json inside a
//! Job Object, its stdout lines go to the UI, its stderr goes to logs\app-YYYYMMDD.log.
//!
//! Contract with app/src/engine/tauriTransport.ts (written to match it exactly):
//! - command `engine_send {line}`   one protocol line, no trailing newline
//! - command `engine_restart`       stop + start (a fresh Job Object); resolves once it is started
//! - event `engine-line`            payload: one JSON line (string)
//! - event `engine-exit`            payload: {code: number | null}
//! - event `engine-started`         no payload; the UI then sends hello again
//!
//! Keeping it alive: a crash or 60 s without a single line (the engine heartbeats every 5 s, idle
//! too) → engine-exit, then a fresh start. Exit code 0 (it chose to stop), exit code 2 (start-up
//! error: a restart would fail the same way) or 3 deaths within 60 s park it until the user presses
//! Restart. One supervisor thread makes every start/stop decision, so they never race.

use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::applog::{engine_info_line, AppLog};
#[cfg(windows)]
use crate::winjob::Job;

/// No line at all for this long (heartbeat every 5 s) → the engine is hung: kill and restart.
const SILENCE_LIMIT: Duration = Duration::from_secs(60);
/// More than MAX_DEATHS - 1 deaths inside DEATH_WINDOW → stop restarting, wait for the user.
const DEATH_WINDOW: Duration = Duration::from_secs(60);
const MAX_DEATHS: usize = 3;
/// Restart: stdin is closed first (the engine finishes its writes and exits 0); killed after this.
const STOP_GRACE: Duration = Duration::from_secs(5);
/// App exit: same, shorter.
const EXIT_GRACE: Duration = Duration::from_secs(3);
/// Exit code given to processes we kill (Job Object; elsewhere a plain kill).
#[cfg(windows)]
const KILLED: u32 = 0xC1F0;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// <bundle>\launch.json, written by tools/win/build_bundle.py (the one place it is defined).
#[derive(Deserialize)]
struct Launch {
    python: String,
    args: Vec<String>,
    data_dir_flag: String,
    /// Environment variables whose values are paths relative to the bundle folder.
    env_paths: BTreeMap<String, String>,
}

#[derive(Clone, Serialize)]
struct ExitPayload {
    code: Option<i32>,
}

enum Msg {
    /// The stdout reader of process generation N reached end of file.
    Eof(u64),
    Restart(Sender<Result<(), String>>),
    Shutdown(Sender<()>),
}

/// Managed state: what the two commands need. The supervisor thread owns everything else.
pub struct Engine {
    tx: Mutex<Sender<Msg>>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
}

struct Proc {
    gen: u64,
    child: Child,
    #[cfg(windows)]
    job: Job,
    out: Option<JoinHandle<()>>,
    err: Option<JoinHandle<()>>,
}

struct Supervisor {
    app: AppHandle,
    bundle: PathBuf,
    data_dir: PathBuf,
    log: AppLog,
    tx: Sender<Msg>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    /// Milliseconds since `epoch` when the last stdout line arrived.
    last_line: Arc<AtomicU64>,
    epoch: Instant,
    gen: u64,
    proc_: Option<Proc>,
    deaths: VecDeque<Instant>,
    watchdog_killed: bool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Drop the engine's stdin (end of file: it stops by itself). Never waits: a send that is blocked
/// on a full pipe holds the lock, and only killing the process makes that write fail.
fn try_close_stdin(stdin: &Mutex<Option<ChildStdin>>) -> bool {
    match stdin.try_lock() {
        Ok(mut g) => {
            *g = None;
            true
        }
        Err(TryLockError::Poisoned(p)) => {
            *p.into_inner() = None;
            true
        }
        Err(TryLockError::WouldBlock) => false,
    }
}

impl Engine {
    /// Start the engine now (before the window can send `hello`), then supervise it on a thread.
    pub fn start(app: AppHandle, bundle: PathBuf, data_dir: PathBuf, log: AppLog) -> Self {
        let (tx, rx) = mpsc::channel();
        let stdin = Arc::new(Mutex::new(None));
        let mut sup = Supervisor {
            app,
            bundle,
            data_dir,
            log,
            tx: tx.clone(),
            stdin: stdin.clone(),
            last_line: Arc::new(AtomicU64::new(0)),
            epoch: Instant::now(),
            gen: 0,
            proc_: None,
            deaths: VecDeque::new(),
            watchdog_killed: false,
        };
        if let Err(e) = sup.spawn() {
            sup.log.line("app", &format!("engine start failed: {e}"));
        }
        thread::Builder::new()
            .name("engine-supervisor".into())
            .spawn(move || sup.run(rx))
            .expect("engine supervisor thread");
        Engine { tx: Mutex::new(tx), stdin }
    }

    fn send(&self, msg: Msg) -> Result<(), String> {
        lock(&self.tx).send(msg).map_err(|_| "ENGINE_STOPPED: supervisor gone".to_string())
    }

    /// App exit: close stdin, give the engine EXIT_GRACE to finish, then end the job.
    pub fn shutdown(&self) {
        let (done_tx, done_rx) = mpsc::channel();
        if self.send(Msg::Shutdown(done_tx)).is_ok() {
            let _ = done_rx.recv_timeout(EXIT_GRACE + Duration::from_secs(2));
        }
    }
}

impl Supervisor {
    fn run(mut self, rx: Receiver<Msg>) {
        loop {
            match rx.recv_timeout(Duration::from_secs(1)) {
                Ok(Msg::Eof(gen)) => {
                    if self.proc_.as_ref().is_some_and(|p| p.gen == gen) {
                        self.on_death();
                    }
                }
                Ok(Msg::Restart(reply)) => {
                    let r = self.restart();
                    let _ = reply.send(r);
                }
                Ok(Msg::Shutdown(done)) => {
                    let code = self.reap(EXIT_GRACE);
                    self.log.line("app", &format!("app exit: engine stopped (exit code {code:?})"));
                    let _ = done.send(());
                    return;
                }
                Err(RecvTimeoutError::Timeout) => self.watchdog(),
                Err(RecvTimeoutError::Disconnected) => {
                    self.reap(EXIT_GRACE);
                    return;
                }
            }
        }
    }

    fn touch(&self) {
        self.last_line.store(self.epoch.elapsed().as_millis() as u64, Ordering::Relaxed);
    }

    fn launch(&self) -> Result<Launch, String> {
        let path = self.bundle.join("launch.json");
        let text = std::fs::read_to_string(&path).map_err(|e| format!("engine bundle missing ({}): {e}", path.display()))?;
        serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
    }

    fn spawn(&mut self) -> Result<(), String> {
        let launch = self.launch()?;
        let python = self.bundle.join(&launch.python);
        if !python.is_file() {
            return Err(format!("engine not found: {}", python.display()));
        }
        std::fs::create_dir_all(&self.data_dir).map_err(|e| format!("data folder {}: {e}", self.data_dir.display()))?;
        let mut cmd = Command::new(&python);
        cmd.args(&launch.args)
            .arg(&launch.data_dir_flag)
            .arg(&self.data_dir)
            .current_dir(&self.data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (key, rel) in &launch.env_paths {
            cmd.env(key, self.bundle.join(rel));
        }
        #[cfg(windows)]
        let job = {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
            Job::new().map_err(|e| format!("job object: {e}"))?
        };
        let mut child = cmd.spawn().map_err(|e| format!("start {}: {e}", python.display()))?;
        #[cfg(windows)]
        if let Err(e) = job.assign(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("job object assign: {e}"));
        }
        self.gen += 1;
        let gen = self.gen;
        let pid = child.id();
        let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("engine pipes missing".into());
        };
        *lock(&self.stdin) = child.stdin.take();
        self.touch();
        let out = {
            let (app, last, epoch, tx) = (self.app.clone(), self.last_line.clone(), self.epoch, self.tx.clone());
            thread::Builder::new()
                .name(format!("engine-stdout-{gen}"))
                .spawn(move || pump_stdout(stdout, &app, &last, epoch, gen, &tx))
                .map_err(|e| e.to_string())?
        };
        let err = {
            let log = self.log.clone();
            thread::Builder::new()
                .name(format!("engine-stderr-{gen}"))
                .spawn(move || pump_stderr(stderr, &log))
                .map_err(|e| e.to_string())?
        };
        self.proc_ = Some(Proc {
            gen,
            child,
            #[cfg(windows)]
            job,
            out: Some(out),
            err: Some(err),
        });
        self.watchdog_killed = false;
        self.log.line("app", &format!("engine started: pid {pid}, run {gen}, {}", python.display()));
        let _ = self.app.emit("engine-started", ());
        Ok(())
    }

    /// Stop the current process (stdin closed → it exits by itself; killed after `grace`), end its
    /// job (any ffmpeg left behind) and wait for both readers. Returns the exit code.
    fn reap(&mut self, grace: Duration) -> Option<i32> {
        let mut p = self.proc_.take()?;
        let deadline = Instant::now() + grace;
        let mut closed = try_close_stdin(&self.stdin);
        let status = loop {
            if !closed {
                closed = try_close_stdin(&self.stdin);
            }
            match p.child.try_wait() {
                Ok(Some(s)) => break Some(s),
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
                _ => {
                    #[cfg(windows)]
                    p.job.terminate(KILLED);
                    let _ = p.child.kill();
                    break p.child.wait().ok();
                }
            }
        };
        // The engine is gone; anything still in its job (an ffmpeg holding the stderr pipe) goes now,
        // so the readers below always reach end of file.
        #[cfg(windows)]
        p.job.terminate(KILLED);
        if !closed {
            // The process is gone, so a write that was blocked on it has failed and let go.
            *lock(&self.stdin) = None;
        }
        if let Some(h) = p.out.take() {
            let _ = h.join();
        }
        if let Some(h) = p.err.take() {
            let _ = h.join();
        }
        status.and_then(|s| s.code())
    }

    fn on_death(&mut self) {
        let why = if self.watchdog_killed { "silent for 60 s, killed" } else { "exited" };
        let code = self.reap(STOP_GRACE);
        self.log.line("app", &format!("engine {why} (exit code {code:?})"));
        let _ = self.app.emit("engine-exit", ExitPayload { code });
        let now = Instant::now();
        self.deaths.push_back(now);
        while self.deaths.front().is_some_and(|t| now.duration_since(*t) > DEATH_WINDOW) {
            self.deaths.pop_front();
        }
        let chose_to_stop = matches!(code, Some(0) | Some(2)) && !self.watchdog_killed;
        if chose_to_stop {
            self.log.line("app", "engine stopped by itself (0 = asked to stop, 2 = start-up error): waiting for Restart");
            return;
        }
        if self.deaths.len() >= MAX_DEATHS {
            self.log.line("app", &format!("engine parked after {} deaths in 60 s: waiting for Restart", self.deaths.len()));
            return;
        }
        if let Err(e) = self.spawn() {
            self.log.line("app", &format!("engine restart failed: {e}"));
        }
    }

    fn restart(&mut self) -> Result<(), String> {
        self.log.line("app", "restart requested");
        if self.proc_.is_some() {
            let code = self.reap(STOP_GRACE);
            let _ = self.app.emit("engine-exit", ExitPayload { code });
        }
        self.deaths.clear();
        self.spawn().inspect_err(|e| self.log.line("app", &format!("engine start failed: {e}")))
    }

    fn watchdog(&mut self) {
        let last = Duration::from_millis(self.last_line.load(Ordering::Relaxed));
        let silent = self.epoch.elapsed().saturating_sub(last);
        if silent <= SILENCE_LIMIT || self.watchdog_killed {
            return;
        }
        let Some(p) = self.proc_.as_mut() else { return };
        self.log.line("app", &format!("engine silent for {} s: killing run {}", silent.as_secs(), p.gen));
        self.watchdog_killed = true;
        #[cfg(windows)]
        p.job.terminate(KILLED);
        #[cfg(not(windows))]
        let _ = p.child.kill();
        // The stdout reader now reaches end of file → Msg::Eof → on_death → fresh start.
    }
}

fn pump_stdout(out: impl Read, app: &AppHandle, last: &AtomicU64, epoch: Instant, gen: u64, tx: &Sender<Msg>) {
    let mut r = BufReader::with_capacity(1 << 16, out);
    let mut buf = Vec::with_capacity(1 << 12);
    loop {
        buf.clear();
        match r.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                last.store(epoch.elapsed().as_millis() as u64, Ordering::Relaxed);
                let text = String::from_utf8_lossy(&buf);
                let line = text.trim_end_matches(['\r', '\n']);
                if !line.is_empty() {
                    let _ = app.emit("engine-line", line);
                }
            }
        }
    }
    let _ = tx.send(Msg::Eof(gen));
}

fn pump_stderr(err: impl Read, log: &AppLog) {
    let mut r = BufReader::new(err);
    let mut buf = Vec::with_capacity(1 << 10);
    loop {
        buf.clear();
        match r.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) if engine_info_line(&buf) => {} // already in the engine's own log
            Ok(_) => log.line("engine", &String::from_utf8_lossy(&buf)),
        }
    }
}

/// One protocol line to the engine's stdin (off the main thread: a pipe write can block briefly).
#[tauri::command]
pub async fn engine_send(state: tauri::State<'_, Engine>, line: String) -> Result<(), String> {
    if line.contains('\n') {
        return Err("BAD_LINE: one protocol line, without a newline".into());
    }
    let stdin = state.stdin.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut g = lock(&stdin);
        let w = g.as_mut().ok_or_else(|| "ENGINE_STOPPED".to_string())?;
        let mut buf = Vec::with_capacity(line.len() + 1);
        buf.extend_from_slice(line.as_bytes());
        buf.push(b'\n');
        w.write_all(&buf).and_then(|_| w.flush()).map_err(|e| format!("ENGINE_STOPPED: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stop + start. Resolves after `engine-exit` (old process) and `engine-started` (new one).
#[tauri::command]
pub async fn engine_restart(state: tauri::State<'_, Engine>) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    state.send(Msg::Restart(tx))?;
    tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(STOP_GRACE + Duration::from_secs(25)).map_err(|_| "restart timed out".to_string())?
    })
    .await
    .map_err(|e| e.to_string())?
}
