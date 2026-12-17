//! Opt-in smoke of the local AppKit approval UI. No automation command,
//! synthetic input or user's window is involved in this test.
#![cfg(target_os = "macos")]

use std::{
    fs,
    path::Path,
    process::Command,
    time::{Duration, Instant},
};

#[test]
#[ignore = "shows a test approval on an unlocked, idle macOS console"]
fn nonactivating_consent_is_explicit_and_cancellable() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dir = tempfile::tempdir().unwrap();
    let contents = dir.path().join("WindowConsentTest.app/Contents");
    fs::create_dir_all(contents.join("MacOS")).unwrap();
    fs::write(
        contents.join("Info.plist"),
        r#"<?xml version="1.0"?><plist version="1.0"><dict>
        <key>CFBundleIdentifier</key><string>org.cognia.background-ax.consent-test</string>
        <key>CFBundleName</key><string>ConsentTest</string>
        <key>CFBundleExecutable</key><string>Fixture</string>
        <key>CFBundlePackageType</key><string>APPL</string>
        <key>LSUIElement</key><true/>
        </dict></plist>"#,
    )
    .unwrap();
    let binary = contents.join("MacOS/Fixture");
    assert!(Command::new("xcrun")
        .args([
            "clang",
            "-fobjc-arc",
            "-fblocks",
            "-Werror",
            "-framework",
            "AppKit"
        ])
        .arg(root.join("native/macos/window_consent.m"))
        .arg(root.join("../../scripts/smoke/fixtures/desktop-window-consent.m"))
        .arg("-o")
        .arg(&binary)
        .status()
        .unwrap()
        .success());
    let mut child = Command::new(binary).arg("--consent-smoke").spawn().unwrap();
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            assert!(status.success(), "AppKit consent checks failed: {status}");
            break;
        }
        if start.elapsed() > Duration::from_secs(10) {
            let _ = child.kill();
            let _ = child.wait();
            panic!("AppKit consent test timed out");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
