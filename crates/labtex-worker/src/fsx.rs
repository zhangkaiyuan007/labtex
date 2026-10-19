//! File operations that never follow symbolic links, for directories a sandboxed TeX process can write
//! to (ARCH §6.7): a project's `src/` (bound at `/work`) and a dump's `fmtbuild/<uuid>/`.
//!
//! A TeX job can leave symlinks behind (`output.pdf -> /etc/passwd`, `chapters -> /tmp`). If the worker
//! followed them outside the sandbox it would read its own secret or write into other projects and the
//! shared format cache. So every path below a [`Dir`] is resolved with
//! `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)`; on kernels without
//! `openat2` (< 5.6) it falls back to opening one component at a time with
//! `openat(O_NOFOLLOW | O_DIRECTORY)`. Entries are classified with `fstatat(AT_SYMLINK_NOFOLLOW)`,
//! removed with `unlinkat` and replaced with `renameat`, none of which follow a final symlink.
//! Untrusted files are opened `O_NONBLOCK`, so a FIFO planted under an artifact's name cannot hang
//! the worker.
//!
//! Relative paths use `/` and must not contain empty, `.` or `..` components; callers validate
//! project paths first (`paths.rs`), and this module refuses the rest with `InvalidInput`.

use std::ffi::{CString, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::sandbox::preexec::sys::{self, Stat};
use crate::util::random_hex;

/// Set once `openat2` returned `ENOSYS`; tests also set it to exercise the fallback.
static NO_OPENAT2: AtomicBool = AtomicBool::new(false);

/// Forces (or stops forcing) the component-by-component fallback used on kernels without `openat2`.
/// Both paths give the same answers, so flipping this while other code runs is harmless.
pub fn force_openat_fallback(on: bool) {
    NO_OPENAT2.store(on, Ordering::Relaxed);
}

/// What a path below a [`Dir`] currently is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    File,
    Dir,
    Symlink,
    Other,
}

impl Kind {
    fn of(st: &Stat) -> Kind {
        if st.is_file() {
            Kind::File
        } else if st.is_dir() {
            Kind::Dir
        } else if st.is_symlink() {
            Kind::Symlink
        } else {
            Kind::Other
        }
    }
}

/// One directory entry.
#[derive(Debug, Clone)]
pub struct Entry {
    pub name: OsString,
    pub kind: Kind,
}

/// The result of opening a path for reading.
#[derive(Debug)]
pub enum Probe {
    Missing,
    /// A regular file, opened read-only.
    File(File, Stat),
    /// Something else: a symlink, directory, FIFO, … (or a path through a symlinked directory).
    Other(Kind),
}

/// A regular file found by [`Dir::walk_files`].
#[derive(Debug, Clone)]
pub struct WalkedFile {
    /// Relative to the walked directory, `/`-separated.
    pub rel: String,
    pub stat: Stat,
}

/// An open directory; all paths given to its methods are resolved beneath it without following
/// symlinks.
#[derive(Debug)]
pub struct Dir {
    fd: OwnedFd,
}

const DIR_FLAGS: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC;
const READ_FLAGS: libc::c_int =
    libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_CLOEXEC;

fn invalid(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, what.to_owned())
}

fn cstr(s: &str) -> io::Result<CString> {
    CString::new(s).map_err(|_| invalid("path contains NUL"))
}

/// Splits `rel` into checked components.
fn components(rel: &str) -> io::Result<Vec<&str>> {
    if rel.is_empty() {
        return Err(invalid("empty path"));
    }
    let parts: Vec<&str> = rel.split('/').collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == ".." || p.contains('\0'))
    {
        return Err(invalid("path has an empty, '.' or '..' component"));
    }
    Ok(parts)
}

/// `("a/b", "c")` for `"a/b/c"`, `("", "c")` for `"c"`.
fn split_parent(rel: &str) -> io::Result<(&str, &str)> {
    components(rel)?;
    Ok(match rel.rfind('/') {
        Some(i) => (&rel[..i], &rel[i + 1..]),
        None => ("", rel),
    })
}

/// Errors that mean "there is no usable directory or file at this path": it does not exist, or a
/// component is a symlink (`ELOOP`), not a directory, or escapes (`EXDEV`).
fn is_unusable(e: &io::Error) -> bool {
    matches!(
        e.raw_os_error(),
        Some(libc::ENOENT | libc::ELOOP | libc::ENOTDIR | libc::EXDEV)
    )
}

impl Dir {
    /// Opens a directory the worker trusts (its own configuration paths). Symlinks in this path are
    /// followed: it does not come from a project.
    pub fn open(path: &Path) -> io::Result<Dir> {
        let f = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC)
            .open(path)?;
        Ok(Dir { fd: f.into() })
    }

    /// `mkdir -p path` (trusted) and opens it.
    pub fn create(path: &Path) -> io::Result<Dir> {
        fs::create_dir_all(path)?;
        Dir::open(path)
    }

    pub fn as_fd(&self) -> BorrowedFd<'_> {
        self.fd.as_fd()
    }

    pub fn try_clone(&self) -> io::Result<Dir> {
        Ok(Dir {
            fd: self.fd.try_clone()?,
        })
    }

    /// Opens `rel` beneath this directory with `flags`, refusing symlinks in every component.
    fn open_beneath(&self, rel: &str, flags: libc::c_int) -> io::Result<OwnedFd> {
        let parts = components(rel)?;
        if !NO_OPENAT2.load(Ordering::Relaxed) {
            match sys::openat2_beneath(self.as_fd(), &cstr(rel)?, flags | libc::O_NOFOLLOW) {
                Err(e) if e.raw_os_error() == Some(libc::ENOSYS) => {
                    NO_OPENAT2.store(true, Ordering::Relaxed);
                }
                r => return r,
            }
        }
        // Fallback: one component at a time, each opened O_NOFOLLOW | O_DIRECTORY.
        let (last, dirs) = parts.split_last().expect("components() is never empty");
        let mut cur: Option<OwnedFd> = None;
        for part in dirs {
            let at = cur.as_ref().map_or(self.as_fd(), |f| f.as_fd());
            let next = sys::openat(at, &cstr(part)?, DIR_FLAGS | libc::O_NOFOLLOW, 0)?;
            cur = Some(next);
        }
        let at = cur.as_ref().map_or(self.as_fd(), |f| f.as_fd());
        sys::openat(at, &cstr(last)?, flags | libc::O_NOFOLLOW, 0)
    }

    /// Opens the directory `rel` (no symlinks anywhere in it). `""` returns a duplicate of `self`.
    pub fn open_dir(&self, rel: &str) -> io::Result<Dir> {
        if rel.is_empty() {
            return self.try_clone();
        }
        Ok(Dir {
            fd: self.open_beneath(rel, DIR_FLAGS)?,
        })
    }

    /// Like [`open_dir`](Self::open_dir), but a missing or symlinked path is `None`.
    pub fn try_open_dir(&self, rel: &str) -> io::Result<Option<Dir>> {
        match self.open_dir(rel) {
            Ok(d) => Ok(Some(d)),
            Err(e) if is_unusable(&e) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// `lstat` of `rel`: a final symlink is reported as a symlink; `None` when the path does not
    /// exist or runs through a symlinked or non-directory component.
    pub fn stat(&self, rel: &str) -> io::Result<Option<Stat>> {
        let (parent, name) = split_parent(rel)?;
        let Some(dir) = self.try_open_dir(parent)? else {
            return Ok(None);
        };
        match sys::fstatat_nofollow(dir.as_fd(), &cstr(name)?) {
            Ok(st) => Ok(Some(st)),
            Err(e) if is_unusable(&e) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Opens `rel` for reading if, and only if, it is a regular file reached without symlinks.
    pub fn probe(&self, rel: &str) -> io::Result<Probe> {
        let Some(st) = self.stat(rel)? else {
            return Ok(Probe::Missing);
        };
        if !st.is_file() {
            return Ok(Probe::Other(Kind::of(&st)));
        }
        let fd = match self.open_beneath(rel, READ_FLAGS) {
            Ok(fd) => fd,
            Err(e) if is_unusable(&e) => return Ok(Probe::Missing),
            Err(e) => return Err(e),
        };
        // Re-check on the descriptor: the entry may have been swapped since the fstatat.
        let st = sys::fstat(fd.as_fd())?;
        if !st.is_file() {
            return Ok(Probe::Other(Kind::of(&st)));
        }
        Ok(Probe::File(File::from(fd), st))
    }

    /// Reads a whole regular file (`None` if it is missing or not a regular file), at most `max` bytes.
    pub fn read_regular(&self, rel: &str, max: u64) -> io::Result<Option<Vec<u8>>> {
        match self.probe(rel)? {
            Probe::File(f, _) => {
                let mut buf = Vec::new();
                f.take(max).read_to_end(&mut buf)?;
                Ok(Some(buf))
            }
            _ => Ok(None),
        }
    }

    /// Makes sure `rel` is a real directory, creating missing components and replacing anything that
    /// is in the way (a symlink, a file) with a fresh directory. Returns it opened.
    pub fn ensure_dir(&self, rel: &str) -> io::Result<Dir> {
        if rel.is_empty() {
            return self.try_clone();
        }
        let mut cur = self.try_clone()?;
        for part in components(rel)? {
            let name = cstr(part)?;
            match sys::fstatat_nofollow(cur.as_fd(), &name) {
                Ok(st) if st.is_dir() => {}
                Ok(st) => {
                    // A symlink, file or FIFO where a directory belongs (§6.7: unlink, then rebuild).
                    debug_assert!(!st.is_dir());
                    sys::unlinkat(cur.as_fd(), &name, false)?;
                    sys::mkdirat(cur.as_fd(), &name, 0o777)?;
                }
                Err(e) if e.raw_os_error() == Some(libc::ENOENT) => {
                    match sys::mkdirat(cur.as_fd(), &name, 0o777) {
                        Err(e) if e.raw_os_error() != Some(libc::EEXIST) => return Err(e),
                        _ => {}
                    }
                }
                Err(e) => return Err(e),
            }
            let fd = sys::openat(cur.as_fd(), &name, DIR_FLAGS | libc::O_NOFOLLOW, 0)?;
            cur = Dir { fd };
        }
        Ok(cur)
    }

    /// Writes `rel` atomically from `reader`: a temporary file in the same directory, then `renameat`
    /// over the old entry. Parent directories are created or repaired with
    /// [`ensure_dir`](Self::ensure_dir); a directory sitting at `rel` itself is removed first.
    /// Returns the new file's stat.
    pub fn write_file(&self, rel: &str, reader: &mut dyn Read) -> io::Result<Stat> {
        let (parent, name) = split_parent(rel)?;
        let dir = self.ensure_dir(parent)?;
        let tmp_name = format!(".labtex-tmp-{}", random_hex(8));
        let tmp = cstr(&tmp_name)?;
        let fd = sys::openat(
            dir.as_fd(),
            &tmp,
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o666,
        )?;
        let result = (|| {
            let mut f = File::from(fd);
            io::copy(reader, &mut f)?;
            f.flush()?;
            let st = sys::fstat(f.as_fd())?;
            if let Ok(old) = sys::fstatat_nofollow(dir.as_fd(), &cstr(name)?)
                && old.is_dir()
            {
                dir.remove_all(name)?;
            }
            sys::renameat(dir.as_fd(), &tmp, dir.as_fd(), &cstr(name)?)?;
            Ok(st)
        })();
        if result.is_err() {
            let _ = sys::unlinkat(dir.as_fd(), &tmp, false);
        }
        result
    }

    /// Writes `bytes` to `rel` atomically (see [`write_file`](Self::write_file)).
    pub fn write_bytes(&self, rel: &str, bytes: &[u8]) -> io::Result<Stat> {
        self.write_file(rel, &mut &bytes[..])
    }

    /// Removes the non-directory entry `rel` (a file, or a symlink itself). `Ok(false)` if there was
    /// nothing to remove or the path runs through a symlink.
    pub fn remove_file(&self, rel: &str) -> io::Result<bool> {
        let (parent, name) = split_parent(rel)?;
        let Some(dir) = self.try_open_dir(parent)? else {
            return Ok(false);
        };
        match sys::unlinkat(dir.as_fd(), &cstr(name)?, false) {
            Ok(()) => Ok(true),
            Err(e) if is_unusable(&e) => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Removes `rel` whatever it is; directories are emptied recursively without following symlinks.
    pub fn remove_all(&self, rel: &str) -> io::Result<()> {
        let (parent, name) = split_parent(rel)?;
        let Some(dir) = self.try_open_dir(parent)? else {
            return Ok(());
        };
        let cname = cstr(name)?;
        let st = match sys::fstatat_nofollow(dir.as_fd(), &cname) {
            Ok(st) => st,
            Err(e) if e.raw_os_error() == Some(libc::ENOENT) => return Ok(()),
            Err(e) => return Err(e),
        };
        if st.is_dir() {
            let child = Dir {
                fd: sys::openat(dir.as_fd(), &cname, DIR_FLAGS | libc::O_NOFOLLOW, 0)?,
            };
            child.clear()?;
            sys::unlinkat(dir.as_fd(), &cname, true)
        } else {
            sys::unlinkat(dir.as_fd(), &cname, false)
        }
    }

    /// Removes everything inside this directory.
    pub fn clear(&self) -> io::Result<()> {
        for e in self.entries()? {
            if let Some(name) = e.name.to_str() {
                self.remove_all(name)?;
            } else {
                // Not UTF-8: remove through the raw name.
                let cname = CString::new(e.name.as_bytes()).map_err(|_| invalid("NUL"))?;
                if e.kind == Kind::Dir {
                    let child = Dir {
                        fd: sys::openat(self.as_fd(), &cname, DIR_FLAGS | libc::O_NOFOLLOW, 0)?,
                    };
                    child.clear()?;
                    sys::unlinkat(self.as_fd(), &cname, true)?;
                } else {
                    sys::unlinkat(self.as_fd(), &cname, false)?;
                }
            }
        }
        Ok(())
    }

    /// After `rel` was removed: removes its parent directories while they are empty, deepest first,
    /// never removing this directory itself.
    pub fn remove_empty_parents(&self, rel: &str) {
        let mut cur = rel;
        while let Some(i) = cur.rfind('/') {
            cur = &cur[..i];
            let Ok((parent, name)) = split_parent(cur) else {
                return;
            };
            let Ok(Some(dir)) = self.try_open_dir(parent) else {
                return;
            };
            let Ok(cname) = cstr(name) else { return };
            if sys::unlinkat(dir.as_fd(), &cname, true).is_err() {
                return; // not empty (or not a directory): stop here
            }
        }
    }

    /// The entries of this directory (without `.` and `..`), classified without following symlinks.
    pub fn entries(&self) -> io::Result<Vec<Entry>> {
        // /proc/self/fd/N names exactly this open directory; read_dir opens a fresh description, so the
        // listing does not disturb (or depend on) the offset of `self.fd`.
        let path = format!("/proc/self/fd/{}", self.fd.as_raw_fd());
        let mut out = Vec::new();
        for e in fs::read_dir(path)? {
            let e = e?;
            let name = e.file_name();
            let kind = match e.file_type() {
                Ok(t) if t.is_file() => Kind::File,
                Ok(t) if t.is_dir() => Kind::Dir,
                Ok(t) if t.is_symlink() => Kind::Symlink,
                Ok(_) => Kind::Other,
                Err(_) => {
                    let cname = CString::new(name.as_bytes()).map_err(|_| invalid("NUL"))?;
                    match sys::fstatat_nofollow(self.as_fd(), &cname) {
                        Ok(st) => Kind::of(&st),
                        Err(_) => continue,
                    }
                }
            };
            out.push(Entry { name, kind });
        }
        Ok(out)
    }

    /// Regular files up to `max_depth` levels down (1 = this directory only), skipping symlinks and
    /// directories for which `skip_dir(name)` is true. Names that are not UTF-8 are skipped.
    pub fn walk_files(
        &self,
        max_depth: usize,
        skip_dir: &dyn Fn(&str) -> bool,
    ) -> io::Result<Vec<WalkedFile>> {
        let mut out = Vec::new();
        self.walk_into("", max_depth, skip_dir, &mut out)?;
        Ok(out)
    }

    fn walk_into(
        &self,
        prefix: &str,
        depth_left: usize,
        skip_dir: &dyn Fn(&str) -> bool,
        out: &mut Vec<WalkedFile>,
    ) -> io::Result<()> {
        if depth_left == 0 {
            return Ok(());
        }
        for e in self.entries()? {
            let Some(name) = e.name.to_str() else {
                continue;
            };
            let rel = if prefix.is_empty() {
                name.to_owned()
            } else {
                format!("{prefix}/{name}")
            };
            match e.kind {
                Kind::File => {
                    if let Ok(st) = sys::fstatat_nofollow(self.as_fd(), &cstr(name)?)
                        && st.is_file()
                    {
                        out.push(WalkedFile { rel, stat: st });
                    }
                }
                Kind::Dir if !skip_dir(name) && depth_left > 1 => {
                    if let Some(sub) = self.try_open_dir(name)? {
                        sub.walk_into(&rel, depth_left - 1, skip_dir, out)?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Hard-links the regular file `rel` to `dst_rel` under `dst` (parents created there). Returns
    /// `Ok(false)` without linking when `rel` is not a regular file reached without symlinks.
    pub fn link_regular(&self, rel: &str, dst: &Dir, dst_rel: &str) -> io::Result<bool> {
        let (parent, name) = split_parent(rel)?;
        let Some(src_dir) = self.try_open_dir(parent)? else {
            return Ok(false);
        };
        let cname = cstr(name)?;
        match sys::fstatat_nofollow(src_dir.as_fd(), &cname) {
            Ok(st) if st.is_file() => {}
            Ok(_) => return Ok(false),
            Err(e) if is_unusable(&e) => return Ok(false),
            Err(e) => return Err(e),
        }
        let (dparent, dname) = split_parent(dst_rel)?;
        let ddir = dst.ensure_dir(dparent)?;
        match sys::linkat(src_dir.as_fd(), &cname, ddir.as_fd(), &cstr(dname)?) {
            Ok(()) => Ok(true),
            // Different file systems: fall back to a copy.
            Err(e) if e.raw_os_error() == Some(libc::EXDEV) => match self.probe(rel)? {
                Probe::File(mut f, _) => {
                    dst.write_file(dst_rel, &mut f)?;
                    Ok(true)
                }
                _ => Ok(false),
            },
            Err(e) => Err(e),
        }
    }
}

/// Removes a whole tree given by a trusted path (its parent is worker-owned). Symlinks inside are
/// removed, not followed (std's `remove_dir_all` uses `openat`/`unlinkat` with `O_NOFOLLOW`).
pub fn remove_tree(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        r => r,
    }
}

/// Total size in bytes of the regular files below `dir` (symlinks not followed).
pub fn tree_size(dir: &Dir) -> io::Result<u64> {
    Ok(dir
        .walk_files(usize::MAX, &|_| false)?
        .iter()
        .map(|f| f.stat.size)
        .sum())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn with_both<F: Fn()>(f: F) {
        f();
        force_openat_fallback(true);
        f();
        force_openat_fallback(false);
    }

    #[test]
    fn probe_refuses_symlinks_and_fifos() {
        with_both(|| {
            let t = tempfile::tempdir().unwrap();
            fs::write(t.path().join("ok"), b"hello").unwrap();
            symlink("/etc/passwd", t.path().join("link")).unwrap();
            fs::create_dir(t.path().join("d")).unwrap();
            symlink("/etc", t.path().join("dlink")).unwrap();
            let status = std::process::Command::new("mkfifo")
                .arg(t.path().join("fifo"))
                .status()
                .unwrap();
            assert!(status.success());
            let d = Dir::open(t.path()).unwrap();
            assert!(matches!(d.probe("ok").unwrap(), Probe::File(_, st) if st.size == 5));
            assert!(matches!(
                d.probe("link").unwrap(),
                Probe::Other(Kind::Symlink)
            ));
            assert!(matches!(d.probe("d").unwrap(), Probe::Other(Kind::Dir)));
            assert!(matches!(
                d.probe("fifo").unwrap(),
                Probe::Other(Kind::Other)
            ));
            assert!(matches!(d.probe("dlink/passwd").unwrap(), Probe::Missing));
            assert!(matches!(d.probe("missing").unwrap(), Probe::Missing));
            assert!(d.probe("../x").is_err());
        });
    }

    #[test]
    fn write_file_replaces_symlinked_parents_with_directories() {
        with_both(|| {
            let t = tempfile::tempdir().unwrap();
            let outside = tempfile::tempdir().unwrap();
            symlink(outside.path(), t.path().join("chapters")).unwrap();
            let d = Dir::open(t.path()).unwrap();
            d.write_bytes("chapters/intro.tex", b"intro").unwrap();
            assert!(
                fs::symlink_metadata(t.path().join("chapters"))
                    .unwrap()
                    .is_dir()
            );
            assert_eq!(
                fs::read(t.path().join("chapters/intro.tex")).unwrap(),
                b"intro"
            );
            assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
        });
    }

    #[test]
    fn write_file_replaces_a_symlink_at_the_target_itself() {
        let t = tempfile::tempdir().unwrap();
        let victim = t.path().join("victim");
        fs::write(&victim, b"keep").unwrap();
        fs::create_dir(t.path().join("w")).unwrap();
        symlink(&victim, t.path().join("w/main.tex")).unwrap();
        let d = Dir::open(&t.path().join("w")).unwrap();
        d.write_bytes("main.tex", b"new").unwrap();
        assert_eq!(fs::read(&victim).unwrap(), b"keep");
        assert_eq!(fs::read(t.path().join("w/main.tex")).unwrap(), b"new");
    }

    #[test]
    fn remove_all_does_not_follow_symlinks() {
        let t = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("precious"), b"x").unwrap();
        fs::create_dir_all(t.path().join("a/b")).unwrap();
        symlink(outside.path(), t.path().join("a/b/link")).unwrap();
        let d = Dir::open(t.path()).unwrap();
        d.remove_all("a").unwrap();
        assert!(!t.path().join("a").exists());
        assert!(outside.path().join("precious").exists());
    }

    #[test]
    fn remove_empty_parents_stops_at_non_empty_and_root() {
        let t = tempfile::tempdir().unwrap();
        fs::create_dir_all(t.path().join("a/b/c")).unwrap();
        fs::write(t.path().join("a/keep"), b"").unwrap();
        fs::write(t.path().join("a/b/c/f"), b"").unwrap();
        let d = Dir::open(t.path()).unwrap();
        assert!(d.remove_file("a/b/c/f").unwrap());
        d.remove_empty_parents("a/b/c/f");
        assert!(!t.path().join("a/b").exists());
        assert!(t.path().join("a/keep").exists());
    }

    #[test]
    fn walk_files_skips_symlinked_dirs_and_respects_depth() {
        let t = tempfile::tempdir().unwrap();
        fs::create_dir_all(t.path().join("a/b/c")).unwrap();
        fs::write(t.path().join("top.aux"), b"1").unwrap();
        fs::write(t.path().join("a/x.aux"), b"1").unwrap();
        fs::write(t.path().join("a/b/y.aux"), b"1").unwrap();
        fs::write(t.path().join("a/b/c/z.aux"), b"1").unwrap();
        fs::create_dir(t.path().join("out.memo.dir")).unwrap();
        fs::write(t.path().join("out.memo.dir/e.pdf"), b"1").unwrap();
        symlink("/etc", t.path().join("etc")).unwrap();
        let d = Dir::open(t.path()).unwrap();
        let mut names: Vec<String> = d
            .walk_files(3, &|n| n.ends_with(".memo.dir"))
            .unwrap()
            .into_iter()
            .map(|f| f.rel)
            .collect();
        names.sort();
        assert_eq!(names, ["a/b/y.aux", "a/x.aux", "top.aux"]);
    }

    #[test]
    fn link_regular_refuses_symlinks() {
        let t = tempfile::tempdir().unwrap();
        let dst = tempfile::tempdir().unwrap();
        fs::write(t.path().join("f.tex"), b"x").unwrap();
        symlink("/etc/passwd", t.path().join("l.tex")).unwrap();
        let s = Dir::open(t.path()).unwrap();
        let d = Dir::open(dst.path()).unwrap();
        assert!(s.link_regular("f.tex", &d, "sub/f.tex").unwrap());
        assert!(!s.link_regular("l.tex", &d, "l.tex").unwrap());
        assert_eq!(fs::read(dst.path().join("sub/f.tex")).unwrap(), b"x");
        assert!(!dst.path().join("l.tex").exists());
    }
}
