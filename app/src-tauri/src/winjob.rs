//! A Windows Job Object per engine process: the engine and every ffmpeg it starts end together.
//!
//! JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: when the last handle closes, every process in the job is
//! killed. The handle is ours, so this also happens when the app crashes or is killed from Task
//! Manager: no orphan engine or ffmpeg keeps the GPU or a half-written file. Children inherit the
//! job (procs.py starts them without CREATE_BREAKAWAY_FROM_JOB).

use std::os::windows::io::AsRawHandle;
use std::process::Child;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

pub struct Job(HANDLE);

// SAFETY: a job handle is a kernel handle; Windows allows using and closing it from any thread.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    /// An unnamed job whose processes all die when it closes.
    pub fn new() -> Result<Self, String> {
        // SAFETY: plain Win32 calls; `info` lives across the call and its size is passed with it.
        unsafe {
            let job = Job(CreateJobObjectW(None, PCWSTR::null()).map_err(|e| e.to_string())?);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .map_err(|e| e.to_string())?;
            Ok(job)
        }
    }

    /// Put the just-started engine in the job (before it can start any ffmpeg of its own).
    pub fn assign(&self, child: &Child) -> Result<(), String> {
        // SAFETY: the child's process handle stays valid while `child` is alive.
        unsafe { AssignProcessToJobObject(self.0, HANDLE(child.as_raw_handle())).map_err(|e| e.to_string()) }
    }

    /// Kill every process in the job now (the engine and any ffmpeg it left behind).
    pub fn terminate(&self, exit_code: u32) {
        // SAFETY: valid handle until Drop.
        unsafe {
            let _ = TerminateJobObject(self.0, exit_code);
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: closed exactly once; KILL_ON_JOB_CLOSE ends whatever is still in the job.
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
