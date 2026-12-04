use std::{
    io, mem,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
};
use windows_sys::Win32::System::{
    JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    },
    Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
};

pub fn for_worker(pid: u32) -> io::Result<OwnedHandle> {
    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(job);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(), JobObjectExtendedLimitInformation, ptr::from_ref(&limits).cast(),
            mem::size_of_val(&limits) as u32,
        ) == 0 {
            return Err(io::Error::last_os_error());
        }

        // The virtualenv launcher can be a wrapper. Attach the Python PID from its handshake.
        let worker = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
        if worker.is_null() {
            return Err(io::Error::last_os_error());
        }
        let worker = OwnedHandle::from_raw_handle(worker);
        if AssignProcessToJobObject(job.as_raw_handle(), worker.as_raw_handle()) == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

#[cfg(test)]
mod tests {
    use super::for_worker;
    use std::{
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };

    #[test]
    fn closing_the_job_terminates_the_worker() {
        let mut worker = Command::new("ping.exe")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .spawn().unwrap();
        let job = for_worker(worker.id()).unwrap();
        assert!(worker.try_wait().unwrap().is_none());
        drop(job);
        let deadline = Instant::now() + Duration::from_secs(3);
        while worker.try_wait().unwrap().is_none() {
            if Instant::now() >= deadline {
                let _ = worker.kill();
                panic!("worker is still running after closing its job");
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}
