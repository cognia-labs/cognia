//! Run only on an unlocked Mac. The test never targets a user's application.
#![cfg(target_os = "macos")]

use core_graphics::event::CGEvent;
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use objc2::rc::autoreleasepool;
use objc2_app_kit::NSWorkspace;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::{Duration, Instant};

struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn console() -> (i32, f64, f64) {
    let pid = autoreleasepool(|_| {
        NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .expect("no foreground application")
            .processIdentifier()
    });
    let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState).unwrap();
    let point = CGEvent::new(source).unwrap().location();
    (pid, point.x, point.y)
}

fn compile_fixture(dir: &Path, kind: &str) -> PathBuf {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/smoke/fixtures");
    let contents = dir.join(format!("{kind}.app/Contents"));
    fs::create_dir_all(contents.join("MacOS")).unwrap();
    let binary = contents.join("MacOS/Fixture");
    fs::write(
        contents.join("Info.plist"),
        format!(
            r#"<?xml version="1.0"?><plist version="1.0"><dict>
        <key>CFBundleIdentifier</key><string>org.cognia.background-ax.{kind}</string>
        <key>CFBundleName</key><string>BackgroundSearch</string>
        <key>CFBundleExecutable</key><string>Fixture</string>
        <key>CFBundlePackageType</key><string>APPL</string>
        </dict></plist>"#
        ),
    )
    .unwrap();
    let mut compiler = Command::new("xcrun");
    if matches!(kind, "appkit" | "appkit2") {
        compiler
            .args([
                "clang",
                "-fobjc-arc",
                "-framework",
                "Cocoa",
                "-framework",
                "CoreGraphics",
            ])
            .arg(fixtures.join("desktop-automation-macos.m"));
    } else {
        compiler
            .args(["swiftc", "-parse-as-library"])
            .arg(fixtures.join("desktop-automation-search.swift"));
    }
    assert!(compiler.arg("-o").arg(&binary).status().unwrap().success());
    binary
}

// The AX bindings stay private. Ask Cargo for the exact test artifact instead
// of guessing the hash or picking a stale executable from target/debug/deps.
fn probe_executable() -> PathBuf {
    let mut cargo = Command::new(env!("CARGO"));
    cargo.args([
        "test",
        "--locked",
        "-p",
        "cognia-automation",
        "--lib",
        "--no-run",
        "--message-format=json",
    ]);
    if cfg!(feature = "tauri-host") {
        cargo.args(["--features", "tauri-host"]);
    }
    let output = cargo.output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|row| row["target"]["name"] == "cognia_automation" && row["profile"]["test"] == true)
        .and_then(|row| row["executable"].as_str().map(PathBuf::from))
        .expect("missing AX unit-test artifact")
}

struct Fixture {
    process: Process,
    kind: &'static str,
    state: PathBuf,
    query: String,
}

impl Fixture {
    fn launch(binary: &Path, kind: &'static str, dir: &Path, variant: &str, delay: u32) -> Self {
        let state = dir.join(format!("{kind}.json"));
        let command = if kind == "appkit2" {
            "command2.json"
        } else {
            "command.json"
        };
        let process = Process(
            Command::new(binary)
                .arg(&state)
                .arg(dir.join(command))
                .args([
                    "--background-search",
                    "--variant",
                    variant,
                    "--delay-ms",
                    &delay.to_string(),
                ])
                .spawn()
                .unwrap(),
        );
        Self {
            process,
            kind,
            state,
            query: uuid::Uuid::new_v4().simple().to_string(),
        }
    }

    fn read(&self) -> Option<Value> {
        serde_json::from_slice(&fs::read(&self.state).ok()?).ok()
    }

    fn ready(&self) -> Option<Value> {
        self.read().filter(|s| {
            s["finishedLaunching"] == true && s["windows"][1]["result"] == "No search yet"
        })
    }
}

fn exercise(probe: &Path, binary: &Path, kind: &'static str, variant: &str, delay: u32) {
    let run = tempfile::tempdir().unwrap();
    let other =
        matches!(variant, "multi" | "multi-chat").then(|| compile_fixture(run.path(), "appkit2"));
    // Do not confuse an already-moving pointer with fixture input.
    let idle_start = Instant::now();
    let baseline = loop {
        let first = console();
        std::thread::sleep(Duration::from_millis(700));
        if first == console() {
            break first;
        }
        assert!(
            idle_start.elapsed() < Duration::from_secs(30),
            "console is busy"
        );
    };
    let mut fixtures = vec![Fixture::launch(binary, kind, run.path(), variant, delay)];
    if let Some(binary) = other {
        fixtures.push(Fixture::launch(
            &binary,
            "appkit2",
            run.path(),
            variant,
            delay,
        ));
        assert_ne!(fixtures[0].process.0.id(), fixtures[1].process.0.id());
        assert_ne!(fixtures[0].query, fixtures[1].query);
    }
    let start = Instant::now();
    let mut samples = 0;
    let mut movement = 0;
    let mut check = |fixtures: &mut [Fixture]| {
        assert!(start.elapsed() < Duration::from_secs(12), "fixture timeout");
        for fixture in fixtures {
            assert!(
                fixture.process.0.try_wait().unwrap().is_none(),
                "fixture exited"
            );
        }
        let current = console();
        assert_eq!(
            current.0, baseline.0,
            "foreground changed during {kind} {variant}"
        );
        if current != baseline {
            movement += 1;
        }
        samples += 1;
        std::thread::sleep(Duration::from_millis(8));
    };
    let before = loop {
        check(&mut fixtures);
        if let Some(initial) = fixtures
            .iter()
            .map(Fixture::ready)
            .collect::<Option<Vec<_>>>()
        {
            break initial;
        }
    };
    let mut command = Command::new(probe);
    command
        .args(["--ignored", "--nocapture", "macos_background_ax_spike"])
        .env("COGNIA_AX_FIXTURE_VARIANT", variant);
    let mut bundles = Vec::new();
    for (i, (fixture, snapshot)) in fixtures.iter().zip(&before).enumerate() {
        let pid = fixture.process.0.id();
        assert_eq!(snapshot["pid"], pid);
        assert_ne!(baseline.0 as u32, pid);
        assert_eq!(snapshot["windows"][1]["clicks"], 0);
        let suffix = if i == 0 { "" } else { "2" };
        bundles.push(format!("org.cognia.background-ax.{}", fixture.kind));
        command
            .env(format!("COGNIA_AX_FIXTURE_PID{suffix}"), pid.to_string())
            .env(format!("COGNIA_AX_FIXTURE_KIND{suffix}"), fixture.kind)
            .env(format!("COGNIA_AX_FIXTURE_QUERY{suffix}"), &fixture.query)
            .env(format!("COGNIA_AX_FIXTURE_STATE{suffix}"), &fixture.state);
    }
    let mut test = Process(
        command
            .env("COGNIA_BACKGROUND_WINDOW_APPS", bundles.join(","))
            .spawn()
            .unwrap(),
    );
    let status = loop {
        check(&mut fixtures);
        if let Some(status) = test.0.try_wait().unwrap() {
            break status;
        }
    };
    // Allow an unexpected second action or a delayed activation to surface.
    for _ in 0..15 {
        check(&mut fixtures);
    }
    for (fixture, before) in fixtures.iter().zip(&before) {
        let after = fixture.read().unwrap();
        let kind = fixture.kind;
        let query = fixture.query.as_str();
        let b = &after["windows"][1];
        println!(
            "{kind} {variant} delay={delay} ms samples={samples} movement={movement} callbacks={} clicks={} sequence={} activations={} keyChanges={}",
            b["changes"], b["clicks"], b["sequence"], after["activations"], after["keyChanges"]
        );
        assert_eq!(after["windows"][0], before["windows"][0], "A changed");
        assert_eq!(after["activations"], 0);
        assert_eq!(after["keyChanges"], 0);
        if variant != "reopen" {
            assert_eq!(b["nativeWindowId"], before["windows"][1]["nativeWindowId"]);
        }
        if kind == "swiftui"
            || matches!(
                variant,
                "readonly" | "disabled" | "secure" | "reopen" | "overlap"
            )
        {
            assert_eq!(b["clicks"], 0);
            assert_eq!(b["sequence"], 0);
            assert_eq!(b["changes"], 0);
            continue;
        }
        assert_eq!(b["changes"], 1);
        assert_eq!(b["submitted"], query);
        assert_eq!(b["query"], query);
        assert_eq!(b["clicks"], 1);

        assert_eq!(b["sequence"], 1);
        assert_eq!(b["result"], format!("Results for {query}"));
    }
    assert!(status.success(), "AX probe failed");
    assert_eq!(movement, 0, "pointer moved during trial");
}

fn trial(kind: &'static str, variant: &str, delay: u32) {
    let dir = tempfile::tempdir().unwrap();
    static PROBE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    let probe = PROBE.get_or_init(probe_executable);
    let appkit = compile_fixture(dir.path(), "appkit");
    let status = Command::new(&appkit)
        .arg("--session-status")
        .output()
        .unwrap();
    let session: Value = serde_json::from_slice(&status.stdout).unwrap();
    assert_eq!(session["locked"], false);
    assert_eq!(session["onConsole"], true);
    let binary = if kind == "appkit" {
        appkit
    } else {
        compile_fixture(dir.path(), kind)
    };
    exercise(probe, &binary, kind, variant, delay);
}

macro_rules! fixture_case {
    ($name:ident,$kind:literal,$variant:literal,$delay:literal) => {
        #[test]
        #[ignore = "requires macOS Accessibility and an unlocked idle console, run serially"]
        fn $name() {
            trial($kind, $variant, $delay)
        }
    };
}
fixture_case!(background_search, "appkit", "normal", 0);
fixture_case!(worker_search, "appkit", "worker", 500);
fixture_case!(chat_search, "appkit", "chat", 500);
fixture_case!(multi_app_inspector, "appkit", "multi", 120);
fixture_case!(multi_app_chat, "appkit", "multi-chat", 120);
fixture_case!(swiftui_read_only, "swiftui", "worker", 0);
fixture_case!(secure_field, "appkit", "secure", 0);
fixture_case!(disabled_button, "appkit", "disabled", 0);
fixture_case!(readonly_field, "appkit", "readonly", 0);
fixture_case!(ambiguous_windows, "appkit", "overlap", 0);
fixture_case!(replaced_window, "appkit", "reopen", 0);
fixture_case!(renamed_window, "appkit", "rename", 0);
