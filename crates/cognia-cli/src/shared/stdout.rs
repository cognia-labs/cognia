//! The one place this binary writes to its standard streams.
//!
//! `main.rs` shadows `println!`, `print!` and `eprintln!` with macros that land
//! here. The std macros panic when the reader has gone, so `cognia host
//! commands | head -1` used to end in a panic report and exit code 101.

use std::fmt;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};

static QUIET: AtomicBool = AtomicBool::new(false);

/// Record the global `--quiet`. `main()` calls this once, before any output.
pub(crate) fn set_quiet(quiet: bool) {
    QUIET.store(quiet, Ordering::Relaxed);
}

/// Whether `--quiet` asked for no human-readable report.
///
/// Machine formats (JSON, NDJSON, raw) and the text a command exists to print
/// (`completions`, `open --print`, `host skills read`) are written regardless.
pub(crate) fn quiet() -> bool {
    QUIET.load(Ordering::Relaxed)
}

#[cfg_attr(test, allow(dead_code))]
pub(crate) fn write(text: fmt::Arguments<'_>) {
    if let Err(error) = io::stdout().lock().write_fmt(text) {
        stop(&error);
    }
}

#[cfg_attr(test, allow(dead_code))]
pub(crate) fn write_line(text: fmt::Arguments<'_>) {
    let mut stdout = io::stdout().lock();
    if let Err(error) = stdout
        .write_fmt(text)
        .and_then(|()| stdout.write_all(b"\n"))
    {
        stop(&error);
    }
}

/// Diagnostics have nowhere else to go, so a closed stderr is ignored.
#[cfg_attr(test, allow(dead_code))]
pub(crate) fn write_error_line(text: fmt::Arguments<'_>) {
    let mut stderr = io::stderr().lock();
    let _ = stderr
        .write_fmt(text)
        .and_then(|()| stderr.write_all(b"\n"));
}

#[cfg_attr(test, allow(dead_code))]
fn stop(error: &io::Error) -> ! {
    let code = exit_code(error);
    if code != 0 {
        write_error_line(format_args!("cognia: cannot write to stdout: {error}"));
    }
    std::process::exit(code);
}

/// A reader that closed the pipe got what it wanted. Any other failure (a full
/// disk behind a redirect) lost output the caller is counting on.
fn exit_code(error: &io::Error) -> i32 {
    if error.kind() == io::ErrorKind::BrokenPipe {
        0
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_closed_pipe_ends_the_command_successfully() {
        assert_eq!(exit_code(&io::ErrorKind::BrokenPipe.into()), 0);
        for kind in [
            io::ErrorKind::StorageFull,
            io::ErrorKind::PermissionDenied,
            io::ErrorKind::Other,
        ] {
            assert_eq!(exit_code(&kind.into()), 1, "{kind:?}");
        }
    }
}
