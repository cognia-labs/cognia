//! Whether this program may still start child processes.
//!
//! When it ends it stops all of them at the same time. A process that starts
//! after its kind has been stopped would outlive the program, so every start is
//! refused before the first stop.

use std::sync::atomic::{AtomicBool, Ordering};

static ENDED: AtomicBool = AtomicBool::new(false);

/// Refuse every start from now on.
pub fn end() {
    ENDED.store(true, Ordering::SeqCst);
}

/// Ask right before a long-lived child process is started.
pub fn check() -> std::io::Result<()> {
    if ENDED.load(Ordering::SeqCst) {
        return Err(std::io::Error::other("the application is ending"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn nothing_starts_after_the_end() {
        assert!(super::check().is_ok());
        super::end();
        assert!(super::check().is_err());
    }
}
