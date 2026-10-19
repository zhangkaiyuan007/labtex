//! The crate's only `unsafe` code (ARCH §2.2 rule 7). Two parts, both small enough to audit in one
//! sitting:
//!
//! - [`install`]: the `pre_exec` hook that runs in the forked child just before `exec` (§6.10): its own
//!   process group, `PR_SET_PDEATHSIG`, the rlimits, `oom_score_adj = 1000`, and joining the job's
//!   cgroup. It only calls async-signal-safe functions and allocates nothing.
//! - [`sys`]: safe wrappers over the fd-relative syscalls the no-follow file layer (`fsx.rs`, §6.7) is
//!   built on — `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)`, `openat`,
//!   `fstatat(AT_SYMLINK_NOFOLLOW)`, `mkdirat`, `unlinkat`, `renameat`, `linkat` — plus `statvfs` and
//!   `kill`/`killpg`. Each wrapper takes borrowed fds and C strings, so callers cannot pass dangling
//!   pointers; the only obligations are the ones the kernel checks.

use std::io;
use std::os::fd::{AsRawFd, BorrowedFd, RawFd};

/// Resource limits applied in the child before `exec` (§6.10, step 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChildLimits {
    /// `RLIMIT_FSIZE`.
    pub fsize_bytes: u64,
    /// `RLIMIT_CPU` = ceil(timeoutMs / 1000) + 5.
    pub cpu_seconds: u64,
    /// `RLIMIT_AS`, only in `rlimit` limiter mode (= 2 × memoryMb).
    pub address_space_bytes: Option<u64>,
}

/// `RLIMIT_NOFILE` for every sandboxed process.
pub const NOFILE_LIMIT: u64 = 1024;

/// Installs the `pre_exec` hook on `cmd` (§6.10):
///
/// 1. `setpgid(0, 0)` — the child leads its own process group, so a timeout can `killpg` all of it;
/// 2. `prctl(PR_SET_PDEATHSIG, SIGKILL)` — the child dies with the worker; if the worker already
///    exited between `fork` and this point, the child refuses to start;
/// 3. `setrlimit`: `RLIMIT_FSIZE`, `RLIMIT_NOFILE = 1024`, `RLIMIT_CORE = 0`, `RLIMIT_CPU`, and
///    `RLIMIT_AS` in rlimit mode;
/// 4. writes `1000` to `/proc/self/oom_score_adj` (best effort: the OOM killer then picks a compile
///    before core);
/// 5. in cgroup mode writes `0` to the job cgroup's `cgroup.procs`, moving the child into it.
///
/// `cgroup_procs` must stay open until `spawn()` has returned; the hook writes to its raw fd number.
pub fn install(
    cmd: &mut tokio::process::Command,
    limits: ChildLimits,
    cgroup_procs: Option<BorrowedFd<'_>>,
) {
    let cgroup_fd: Option<RawFd> = cgroup_procs.map(|fd| fd.as_raw_fd());
    let parent = std::process::id() as libc::pid_t;
    let hook = move || -> io::Result<()> {
        // SAFETY: everything below runs in the child between fork and exec. It only calls
        // async-signal-safe libc functions with stack values or 'static C strings, and builds
        // `io::Error`s from raw errno values, which does not allocate.
        unsafe {
            if libc::setpgid(0, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL as libc::c_ulong) != 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::getppid() != parent {
                // The worker died before PDEATHSIG was armed: do not start an orphaned compile.
                return Err(io::Error::from_raw_os_error(libc::ESRCH));
            }
            set_rlimit(libc::RLIMIT_FSIZE, limits.fsize_bytes)?;
            set_rlimit(libc::RLIMIT_NOFILE, NOFILE_LIMIT)?;
            set_rlimit(libc::RLIMIT_CORE, 0)?;
            set_rlimit(libc::RLIMIT_CPU, limits.cpu_seconds)?;
            if let Some(bytes) = limits.address_space_bytes {
                set_rlimit(libc::RLIMIT_AS, bytes)?;
            }
            let oom = libc::open(
                c"/proc/self/oom_score_adj".as_ptr(),
                libc::O_WRONLY | libc::O_CLOEXEC,
            );
            if oom >= 0 {
                libc::write(oom, b"1000".as_ptr().cast(), 4);
                libc::close(oom);
            }
            if let Some(fd) = cgroup_fd
                && libc::write(fd, b"0".as_ptr().cast(), 1) != 1
            {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    };
    // SAFETY: the hook above is async-signal-safe (see the comment inside it).
    unsafe {
        cmd.pre_exec(hook);
    }
}

/// `setrlimit(resource, {value, value})`. Only lowers limits, which an unprivileged process may do.
///
/// # Safety
/// Must only be called where `setrlimit` may be called; it is async-signal-safe.
unsafe fn set_rlimit(resource: libc::__rlimit_resource_t, value: u64) -> io::Result<()> {
    let lim = libc::rlimit {
        rlim_cur: value as libc::rlim_t,
        rlim_max: value as libc::rlim_t,
    };
    // SAFETY: `lim` is a valid rlimit on the stack.
    if unsafe { libc::setrlimit(resource, &lim) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Safe wrappers over the raw syscalls used outside `pre_exec`.
pub mod sys {
    use std::ffi::CStr;
    use std::io;
    use std::mem::MaybeUninit;
    use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    /// The parts of `struct stat` the worker looks at.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct Stat {
        pub mode: u32,
        pub nlink: u64,
        pub size: u64,
        pub mtime_ns: i128,
        pub ino: u64,
    }

    impl Stat {
        // The libc field types differ between architectures (st_nlink is u32 on aarch64).
        #[allow(clippy::unnecessary_cast)]
        fn from_raw(st: &libc::stat) -> Stat {
            Stat {
                mode: st.st_mode,
                nlink: st.st_nlink as u64,
                size: st.st_size.max(0) as u64,
                mtime_ns: i128::from(st.st_mtime) * 1_000_000_000 + i128::from(st.st_mtime_nsec),
                ino: st.st_ino,
            }
        }

        pub fn is_dir(&self) -> bool {
            self.mode & libc::S_IFMT == libc::S_IFDIR
        }

        pub fn is_file(&self) -> bool {
            self.mode & libc::S_IFMT == libc::S_IFREG
        }

        pub fn is_symlink(&self) -> bool {
            self.mode & libc::S_IFMT == libc::S_IFLNK
        }
    }

    fn cvt(ret: libc::c_int) -> io::Result<libc::c_int> {
        if ret < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(ret)
        }
    }

    fn owned(fd: libc::c_int) -> io::Result<OwnedFd> {
        // SAFETY: `fd` was just returned by the kernel as a new descriptor that nothing else owns.
        cvt(fd).map(|fd| unsafe { OwnedFd::from_raw_fd(fd) })
    }

    /// `openat2(dir, path, {flags, 0, RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS})`.
    /// Fails with `ENOSYS` on kernels older than 5.6, `ELOOP` when a component is a symlink and `EXDEV`
    /// when the path would leave `dir`. `O_CREAT` is not allowed here (mode is 0).
    pub fn openat2_beneath(
        dir: BorrowedFd<'_>,
        path: &CStr,
        flags: libc::c_int,
    ) -> io::Result<OwnedFd> {
        // `open_how` is #[non_exhaustive] in libc, so it is built from zeroes.
        // SAFETY: an all-zero open_how is valid (flags 0, mode 0, resolve 0).
        let mut how: libc::open_how = unsafe { MaybeUninit::zeroed().assume_init() };
        how.flags = flags as u64;
        how.resolve =
            libc::RESOLVE_BENEATH | libc::RESOLVE_NO_SYMLINKS | libc::RESOLVE_NO_MAGICLINKS;
        // SAFETY: valid fd, NUL-terminated path and a properly sized open_how.
        let ret = unsafe {
            libc::syscall(
                libc::SYS_openat2,
                dir.as_raw_fd(),
                path.as_ptr(),
                &how as *const libc::open_how,
                std::mem::size_of::<libc::open_how>(),
            )
        };
        owned(ret as libc::c_int)
    }

    /// `openat(dir, name, flags, mode)`.
    pub fn openat(
        dir: BorrowedFd<'_>,
        name: &CStr,
        flags: libc::c_int,
        mode: libc::mode_t,
    ) -> io::Result<OwnedFd> {
        // SAFETY: valid fd and NUL-terminated name.
        owned(unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags, mode as libc::c_uint) })
    }

    /// `fstatat(dir, name, AT_SYMLINK_NOFOLLOW)`: a symlink is reported as itself.
    pub fn fstatat_nofollow(dir: BorrowedFd<'_>, name: &CStr) -> io::Result<Stat> {
        let mut st = MaybeUninit::<libc::stat>::uninit();
        // SAFETY: valid fd, NUL-terminated name and a buffer the size of struct stat.
        cvt(unsafe {
            libc::fstatat(
                dir.as_raw_fd(),
                name.as_ptr(),
                st.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        })?;
        // SAFETY: fstatat succeeded, so the buffer is initialised.
        Ok(Stat::from_raw(unsafe { st.assume_init_ref() }))
    }

    /// `fstat(fd)`.
    pub fn fstat(fd: BorrowedFd<'_>) -> io::Result<Stat> {
        let mut st = MaybeUninit::<libc::stat>::uninit();
        // SAFETY: valid fd and a buffer the size of struct stat.
        cvt(unsafe { libc::fstat(fd.as_raw_fd(), st.as_mut_ptr()) })?;
        // SAFETY: fstat succeeded.
        Ok(Stat::from_raw(unsafe { st.assume_init_ref() }))
    }

    pub fn mkdirat(dir: BorrowedFd<'_>, name: &CStr, mode: libc::mode_t) -> io::Result<()> {
        // SAFETY: valid fd and NUL-terminated name.
        cvt(unsafe { libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), mode) }).map(drop)
    }

    /// `unlinkat(dir, name, remove_dir ? AT_REMOVEDIR : 0)`. Never follows a symlink: the link itself
    /// is removed.
    pub fn unlinkat(dir: BorrowedFd<'_>, name: &CStr, remove_dir: bool) -> io::Result<()> {
        let flags = if remove_dir { libc::AT_REMOVEDIR } else { 0 };
        // SAFETY: valid fd and NUL-terminated name.
        cvt(unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), flags) }).map(drop)
    }

    pub fn renameat(
        from_dir: BorrowedFd<'_>,
        from: &CStr,
        to_dir: BorrowedFd<'_>,
        to: &CStr,
    ) -> io::Result<()> {
        // SAFETY: valid fds and NUL-terminated names.
        cvt(unsafe {
            libc::renameat(
                from_dir.as_raw_fd(),
                from.as_ptr(),
                to_dir.as_raw_fd(),
                to.as_ptr(),
            )
        })
        .map(drop)
    }

    /// `linkat(from_dir, from, to_dir, to, 0)`: without `AT_SYMLINK_FOLLOW`, a symlink is linked as
    /// itself rather than its target.
    pub fn linkat(
        from_dir: BorrowedFd<'_>,
        from: &CStr,
        to_dir: BorrowedFd<'_>,
        to: &CStr,
    ) -> io::Result<()> {
        // SAFETY: valid fds and NUL-terminated names.
        cvt(unsafe {
            libc::linkat(
                from_dir.as_raw_fd(),
                from.as_ptr(),
                to_dir.as_raw_fd(),
                to.as_ptr(),
                0,
            )
        })
        .map(drop)
    }

    /// Total and available bytes of the file system holding `path`.
    // f_frsize, f_blocks and f_bavail are 32-bit on 32-bit targets.
    #[allow(clippy::unnecessary_cast)]
    pub fn statvfs(path: &Path) -> io::Result<(u64, u64)> {
        let c = std::ffi::CString::new(path.as_os_str().as_bytes())
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        let mut st = MaybeUninit::<libc::statvfs>::uninit();
        // SAFETY: NUL-terminated path and a buffer the size of struct statvfs.
        cvt(unsafe { libc::statvfs(c.as_ptr(), st.as_mut_ptr()) })?;
        // SAFETY: statvfs succeeded.
        let st = unsafe { st.assume_init_ref() };
        let frsize = st.f_frsize as u64;
        Ok((st.f_blocks as u64 * frsize, st.f_bavail as u64 * frsize))
    }

    /// `kill(pid, sig)`.
    pub fn kill(pid: i32, sig: i32) -> io::Result<()> {
        // SAFETY: kill has no memory-safety preconditions.
        cvt(unsafe { libc::kill(pid, sig) }).map(drop)
    }

    /// `killpg(pgid, sig)`.
    pub fn killpg(pgid: i32, sig: i32) -> io::Result<()> {
        // SAFETY: killpg has no memory-safety preconditions.
        cvt(unsafe { libc::killpg(pgid, sig) }).map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::os::fd::AsFd;
    use std::path::Path;

    #[test]
    fn openat2_refuses_symlinks_and_escapes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/f"), b"x").unwrap();
        std::os::unix::fs::symlink("/etc", dir.path().join("link")).unwrap();
        let root = std::fs::File::open(dir.path()).unwrap();
        let flags = libc::O_RDONLY | libc::O_CLOEXEC;
        let ok = sys::openat2_beneath(root.as_fd(), &CString::new("sub/f").unwrap(), flags);
        match ok {
            Err(e) if e.raw_os_error() == Some(libc::ENOSYS) => return, // kernel < 5.6
            r => assert!(r.is_ok()),
        }
        let link = sys::openat2_beneath(root.as_fd(), &CString::new("link/passwd").unwrap(), flags);
        assert_eq!(link.unwrap_err().raw_os_error(), Some(libc::ELOOP));
        let up = sys::openat2_beneath(root.as_fd(), &CString::new("../x").unwrap(), flags);
        assert_eq!(up.unwrap_err().raw_os_error(), Some(libc::EXDEV));
    }

    #[test]
    fn fstatat_reports_symlinks_as_themselves() {
        let dir = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink("/etc/passwd", dir.path().join("l")).unwrap();
        let root = std::fs::File::open(dir.path()).unwrap();
        let st = sys::fstatat_nofollow(root.as_fd(), c"l").unwrap();
        assert!(st.is_symlink());
        assert!(!st.is_file());
    }

    #[test]
    fn statvfs_reports_space() {
        let (total, avail) = sys::statvfs(Path::new("/")).unwrap();
        assert!(total > 0 && avail <= total);
    }
}
