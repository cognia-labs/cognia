//! ADR-0067 Phase 5 — embed the Common-Controls v6 manifest into this crate's
//! test binary on Windows.
//!
//! `cognia-automation` depends on `tauri`, which transitively pulls `muda` /
//! `rfd`; those statically import `TaskDialogIndirect`, which only resolves
//! against comctl32 **v6**. Without a v6 manifest the test executable dies at
//! startup with `STATUS_ENTRYPOINT_NOT_FOUND` (0xC0000139) — the same failure
//! `src-tauri/build.rs` fixes for the app.
//!
//! The unscoped `rustc-link-arg` applies to this package's supported targets —
//! including the inline `#[cfg(test)]` unit-test binary (this crate has no
//! separate `[[test]]` target). Build-script link args do NOT propagate to
//! dependents, and as an rlib this crate is never linked directly, so the final
//! app binary still gets its (single) manifest from `src-tauri/build.rs` — no
//! duplicate-manifest CVT1100 / LNK1123. See tauri-apps/tauri #13419 and #13948.
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos")
        && std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("aarch64")
    {
        // Preview is opt-in. Cargo treats a missing watched file as dirty
        // on every build. Watch the tracked directory until staging creates
        // the digest, then only its contents and removal matter.
        let directory = std::path::Path::new("../../src-tauri/resources/agent-desktop");
        let digest = directory.join("agent-desktop.sha256");
        let input = if digest.exists() { &digest } else { directory };
        println!("cargo:rerun-if-changed={}", input.display());
        if let Ok(value) = std::fs::read_to_string(digest) {
            let value = value.trim();
            if value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                println!("cargo:rustc-env=COGNIA_AGENT_DESKTOP_SHA256={value}");
            }
        }
    }
    println!("cargo:rerun-if-changed=native/macos/screen_capture.m");

    println!("cargo:rerun-if-changed=native/macos/virtual_display.m");
    println!("cargo:rerun-if-changed=native/macos/window_consent.m");

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("native/macos/screen_capture.m")
            .file("native/macos/virtual_display.m")
            .file("native/macos/window_consent.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .flag("-Werror")
            .compile("cognia_screen_capture_kit");
        println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rustc-link-lib=framework=CoreImage");
        println!("cargo:rustc-link-lib=framework=CoreMedia");
        println!("cargo:rustc-link-lib=framework=CoreVideo");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
        println!("cargo:rustc-link-lib=framework=ImageIO");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        println!("cargo:rustc-link-lib=framework=IOKit");
    }

    #[cfg(windows)]
    {
        let manifest = std::env::current_dir()
            .expect("cannot resolve build script cwd")
            .join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    }
}
