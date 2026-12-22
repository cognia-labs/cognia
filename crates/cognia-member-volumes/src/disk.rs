//! The system tools a volume needs. Every argument is a constant, a path under
//! the service's own directory or a name made from a [`VolumeId`].

use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

/// `Err` carries the tool's own words, for the log.
pub type DiskResult<T> = Result<T, String>;

pub trait Disk: Send + Sync {
    fn free_mib(&self, dir: &Path) -> DiskResult<u64>;
    /// Reserve the whole image now, so a volume that fills up later can never
    /// take space the Host counted as free.
    fn allocate(&self, image: &Path, size_mib: u64) -> DiskResult<()>;
    fn format(&self, image: &Path, key: &[u8]) -> DiskResult<()>;
    /// Destroy every key slot in the LUKS header.
    fn erase(&self, image: &Path) -> DiskResult<()>;
    fn mapped(&self, name: &str) -> DiskResult<bool>;
    fn map(&self, image: &Path, name: &str, key: &[u8]) -> DiskResult<()>;
    fn unmap(&self, name: &str) -> DiskResult<()>;
    fn make_filesystem(&self, name: &str, owner_uid: u32) -> DiskResult<()>;
    /// Replay the journal and repair what is safe to repair.
    fn check_filesystem(&self, name: &str) -> DiskResult<()>;
    fn mounted(&self, dir: &Path) -> DiskResult<bool>;
    fn mount(&self, name: &str, dir: &Path) -> DiskResult<()>;
    fn unmount(&self, dir: &Path) -> DiskResult<()>;
}

/// cryptsetup, util-linux and e2fsprogs.
pub struct SystemDisk;

fn device(name: &str) -> String {
    format!("/dev/mapper/{name}")
}

fn command(program: &str) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("LC_ALL", "C");
    // Inside a container no udev answers, and device-mapper would wait for it.
    if let Some(value) = std::env::var_os("DM_DISABLE_UDEV") {
        command.env("DM_DISABLE_UDEV", value);
    }
    command
}

/// Run to the end and return the exit code with stderr. `input` goes in through
/// a pipe, so a key is never an argument or a file.
fn run(mut command: Command, input: Option<&[u8]>) -> DiskResult<(i32, String)> {
    let program = command.get_program().to_string_lossy().into_owned();
    let mut child = command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot run {program}: {e}"))?;
    if let Some(input) = input {
        let mut stdin = child.stdin.take().expect("a piped stdin");
        // A tool that refuses its arguments exits without reading; its own
        // message below says more than the broken pipe would.
        let _ = stdin.write_all(input);
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("{program}: {e}"))?;
    let code = output
        .status
        .code()
        .ok_or_else(|| format!("{program} was killed"))?;
    Ok((
        code,
        String::from_utf8_lossy(&output.stderr).trim().to_string(),
    ))
}

fn succeed(command: Command, input: Option<&[u8]>) -> DiskResult<()> {
    let program = command.get_program().to_string_lossy().into_owned();
    match run(command, input)? {
        (0, _) => Ok(()),
        (code, message) => Err(format!("{program} exited with {code}: {message}")),
    }
}

impl Disk for SystemDisk {
    #[cfg(unix)]
    fn free_mib(&self, dir: &Path) -> DiskResult<u64> {
        use std::os::unix::ffi::OsStrExt;
        let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
        let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
        // SAFETY: `path` is NUL-terminated and `stats` is written before use.
        let stats = unsafe {
            if libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) != 0 {
                return Err(format!("statvfs: {}", std::io::Error::last_os_error()));
            }
            stats.assume_init()
        };
        #[allow(clippy::unnecessary_cast)] // the field widths differ per platform
        let bytes = (stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64);
        Ok(bytes / (1024 * 1024))
    }

    #[cfg(not(unix))]
    fn free_mib(&self, _dir: &Path) -> DiskResult<u64> {
        Err("member volumes need Linux".into())
    }

    fn allocate(&self, image: &Path, size_mib: u64) -> DiskResult<()> {
        let mut fallocate = command("fallocate");
        fallocate
            .arg("--length")
            .arg(format!("{size_mib}MiB"))
            .arg(image);
        succeed(fallocate, None)
    }

    fn format(&self, image: &Path, key: &[u8]) -> DiskResult<()> {
        let mut format = command("cryptsetup");
        // The key is 512 random bits, so a slow key derivation adds nothing but
        // the memory it needs at every open.
        format
            .args(["luksFormat", "--batch-mode", "--type", "luks2"])
            .args(["--pbkdf", "pbkdf2", "--pbkdf-force-iterations", "1000"])
            .args(["--key-file", "-"])
            .arg(image);
        succeed(format, Some(key))
    }

    fn erase(&self, image: &Path) -> DiskResult<()> {
        let mut erase = command("cryptsetup");
        erase.args(["erase", "--batch-mode"]).arg(image);
        succeed(erase, None)
    }

    fn mapped(&self, name: &str) -> DiskResult<bool> {
        let mut status = command("cryptsetup");
        status.args(["status", name]);
        match run(status, None)? {
            (0, _) => Ok(true),
            (4, _) => Ok(false),
            (code, message) => Err(format!("cryptsetup status exited with {code}: {message}")),
        }
    }

    fn map(&self, image: &Path, name: &str, key: &[u8]) -> DiskResult<()> {
        let mut open = command("cryptsetup");
        open.args(["open", "--type", "luks2", "--key-file", "-"])
            .arg(image)
            .arg(name);
        succeed(open, Some(key))
    }

    fn unmap(&self, name: &str) -> DiskResult<()> {
        let mut close = command("cryptsetup");
        close.args(["close", name]);
        succeed(close, None)
    }

    fn make_filesystem(&self, name: &str, owner_uid: u32) -> DiskResult<()> {
        let mut mkfs = command("mkfs.ext4");
        mkfs.args(["-q", "-m", "0", "-E"])
            .arg(format!("root_owner={owner_uid}:{owner_uid}"))
            .arg(device(name));
        succeed(mkfs, None)
    }

    fn check_filesystem(&self, name: &str) -> DiskResult<()> {
        let mut fsck = command("e2fsck");
        fsck.arg("-p").arg(device(name));
        // 1 and 2 mean "repaired".
        match run(fsck, None)? {
            (0..=3, _) => Ok(()),
            (code, message) => Err(format!("e2fsck exited with {code}: {message}")),
        }
    }

    fn mounted(&self, dir: &Path) -> DiskResult<bool> {
        let mounts = std::fs::read_to_string("/proc/self/mountinfo")
            .map_err(|e| format!("/proc/self/mountinfo: {e}"))?;
        Ok(lists_mount(&mounts, dir))
    }

    fn mount(&self, name: &str, dir: &Path) -> DiskResult<()> {
        let mut mount = command("mount");
        mount
            .args(["-t", "ext4", "-o", "nosuid,nodev,noatime"])
            .arg(device(name))
            .arg(dir);
        succeed(mount, None)
    }

    fn unmount(&self, dir: &Path) -> DiskResult<()> {
        let mut unmount = command("umount");
        unmount.arg(dir);
        succeed(unmount, None)
    }
}

/// Whether `mountinfo` has a mount at exactly `dir` (its fifth field).
fn lists_mount(mountinfo: &str, dir: &Path) -> bool {
    mountinfo.lines().any(|line| {
        line.split(' ')
            .nth(4)
            .is_some_and(|at| Path::new(at) == dir)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mount_is_found_by_its_exact_path() {
        let info = "36 35 98:0 / /v/mounts/aa rw,nosuid shared:1 - ext4 /dev/mapper/x rw\n\
                    37 35 98:0 /v/mounts/bb /elsewhere rw - ext4 /dev/sda rw\n";
        assert!(lists_mount(info, Path::new("/v/mounts/aa")));
        for other in ["/v/mounts/a", "/v/mounts/bb", "/v/mounts"] {
            assert!(!lists_mount(info, Path::new(other)), "{other}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_failing_tool_is_reported_in_its_own_words() {
        let mut sh = command("sh");
        sh.args(["-c", "cat >/dev/null; echo refused >&2; exit 5"]);
        let error = succeed(sh, Some(b"key")).unwrap_err();
        assert_eq!(error, "sh exited with 5: refused");
        assert!(succeed(command("cognia-no-such-tool"), None)
            .unwrap_err()
            .contains("cannot run"));
        assert!(SystemDisk.free_mib(Path::new("/")).unwrap() > 0);
    }
}
