//! The orchestrator's scenarios: caller rules, the cold and warm launch
//! paths of decision D3, the authorisation state machine end to end, the
//! limits, removal and purge, and the storage bridge through the main window.

use std::time::Duration;

use serde_json::json;

use super::*;
use crate::bridge::WaitOutcome;
use crate::locator::tests::{create, locator_in};
use crate::storage::StorageErrorCode;

const MAIN: &str = "main";

fn id(n: u8) -> String {
    format!("00000000-0000-4000-8000-0000000000{n:02x}")
}

fn install(n: u8) -> InstallId {
    InstallId::parse(&id(n)).unwrap()
}

fn url(n: u8) -> String {
    format!("cognia://artifact-app/{}", id(n))
}

fn session(account: &str, generation: &str) -> Option<AccountSession> {
    Some(AccountSession::new(account, generation).unwrap())
}

fn acct(account: &str) -> AccountId {
    AccountId::parse(account).unwrap()
}

struct Fixture {
    _dir: tempfile::TempDir,
    apps: ArtifactApps,
}

/// Apps with a locator, `acct` unlocked, and entries for installs 1..=n.
fn fixture(entries: u8) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let locator = locator_in(dir.path(), 20);
    for n in 1..=entries {
        locator.create(&create(&id(n), "acct", 1)).unwrap();
    }
    let apps = ArtifactApps::new();
    apps.attach_locator(locator);
    apps.set_account_session(session("acct", "g1"), Instant::now());
    Fixture { _dir: dir, apps }
}

fn approve(n: u8) -> LaunchDecision {
    LaunchDecision::approve(
        &format!("pub-{n}"),
        json!({ "html": "<p>hi</p>", "data": [] }),
    )
    .unwrap()
}

/// Launch install `n` from the main window and approve it; the window label.
fn open(apps: &ArtifactApps, n: u8, now: Instant) -> AppWindowLabel {
    let result = apps.launch(MAIN, install(n), now).unwrap();
    let LaunchOutcome::Authorizing { launch_id } = result.outcome else {
        panic!("expected a question, got {:?}", result.outcome);
    };
    match apps
        .launch_respond(MAIN, &launch_id, approve(n), now)
        .unwrap()
    {
        RespondOutcome::Opening { window } => window.label,
        other => panic!("expected a new window, got {other:?}"),
    }
}

#[test]
fn main_window_commands_refuse_every_other_caller() {
    let fx = fixture(1);
    let now = Instant::now();
    for caller in [
        "",
        "pet",
        "artifact-app-0123456789abcdef0123456789abcdef",
        "main2",
    ] {
        let refused = |result: Result<()>| {
            assert_eq!(
                result.unwrap_err().code(),
                "artifact_app_forbidden_caller",
                "{caller}"
            );
        };
        refused(
            fx.apps
                .entry_create(caller, &create(&id(1), "acct", 2))
                .map(|_| ()),
        );
        refused(
            fx.apps
                .entry_remove(caller, &install(1), &acct("acct"), 3)
                .map(|_| ()),
        );
        refused(fx.apps.entry_status(caller, &install(1)).map(|_| ()));
        refused(fx.apps.window_close(caller, &install(1)).map(|_| ()));
        refused(fx.apps.launch(caller, install(1), now).map(|_| ()));
        refused(
            fx.apps
                .launch_respond(caller, &LaunchId::generate(), approve(1), now)
                .map(|_| ()),
        );
        refused(
            fx.apps
                .host_respond(caller, &HostRequestId::generate(), json!({}))
                .map(|_| ()),
        );
        refused(
            fx.apps
                .entries_purge_account(caller, &acct("acct"))
                .map(|_| ()),
        );
        refused(fx.apps.host_info(caller, now).map(|_| ()));
    }
}

#[test]
fn shell_commands_need_an_app_window_holding_a_live_lease() {
    let fx = fixture(1);
    let now = Instant::now();
    let request = json!({ "requestId": "r", "method": "storage.get", "params": { "key": "k" } });
    let unleased = AppWindowLabel::generate();
    for caller in [MAIN, unleased.as_str(), "artifact-app-x"] {
        assert_eq!(
            fx.apps.shell_bootstrap(caller).unwrap_err().code(),
            "artifact_app_forbidden_caller"
        );
        assert!(matches!(
            fx.apps.shell_storage(caller, &request, now),
            Err(ArtifactAppError::ForbiddenCaller)
        ));
        assert_eq!(
            fx.apps
                .shell_ready(caller, ReadyStage::Shell)
                .unwrap_err()
                .code(),
            "artifact_app_forbidden_caller"
        );
    }
    // Once the lease ends, its window loses the commands too.
    let label = open(&fx.apps, 1, now);
    fx.apps.shell_bootstrap(label.as_str()).unwrap();
    fx.apps.window_destroyed(label.as_str()).unwrap();
    assert!(fx
        .apps
        .shell_ready(label.as_str(), ReadyStage::Shell)
        .is_err());
}

#[test]
fn a_cold_launch_from_an_entry_waits_for_the_account_and_opens_only_the_app() {
    let dir = tempfile::tempdir().unwrap();
    let locator = locator_in(dir.path(), 20);
    locator.create(&create(&id(1), "acct", 1)).unwrap();
    let apps = ArtifactApps::new();
    let start = Instant::now();

    // D3: `Opened` arrives before `Ready`, before setup, before the locator.
    let captured = apps.capture_urls([url(1)], LaunchSource::Opened, start);
    assert_eq!(captured.queued, [install(1)]);
    assert!(captured.dispatch.is_empty(), "no account is unlocked yet");
    // Setup: attach the locator, read get_current() (the same URL), ready.
    apps.attach_locator(locator);
    let backstop = apps.capture_urls([url(1)], LaunchSource::CurrentUrl, start);
    assert_eq!(backstop.queued, [install(1)], "merged, not queued twice");
    apps.mark_host_ready();
    assert!(apps.launched_from_entry());
    let info = apps.host_info(MAIN, start).unwrap();
    assert!(info.launched_from_entry && !info.account_unlocked);
    assert!(info.launch_requests.is_empty());

    // The person unlocks: the queued launch is asked of the main window.
    let unlocked = apps.set_account_session(session("acct", "g1"), start + Duration::from_secs(3));
    assert_eq!(unlocked.dispatch.len(), 1);
    let question = unlocked.dispatch[0].clone();
    assert_eq!(question.install_id, install(1));
    assert_eq!(
        apps.host_info(MAIN, start).unwrap().launch_requests,
        std::slice::from_ref(&question)
    );

    let RespondOutcome::Opening { window } = apps
        .launch_respond(MAIN, &question.launch_id, approve(1), start)
        .unwrap()
    else {
        panic!("expected a new window");
    };
    assert_eq!(window.stage, crate::leases::LeaseStage::Opening);
    let label = window.label.as_str();
    let bootstrap = apps.shell_bootstrap(label).unwrap();
    assert_eq!(bootstrap.publication_id.as_str(), "pub-1");
    assert_eq!(bootstrap.bootstrap["html"], "<p>hi</p>");
    let shown = apps.shell_ready(label, ReadyStage::Shell).unwrap();
    assert!(shown.transition.show && !shown.transition.runtime_ready);
    let ready = apps.shell_ready(label, ReadyStage::Runtime).unwrap();
    assert!(!ready.transition.show && ready.transition.runtime_ready);

    // The main window was never shown: closing the last app window quits.
    let closed = apps.window_destroyed(label).unwrap();
    assert!(closed.quit_host);
    assert!(apps.window_destroyed(label).is_none());
}

#[test]
fn a_warm_launch_never_quits_the_host_and_is_not_an_entry_boot() {
    let fx = fixture(1);
    fx.apps.mark_host_ready();
    let now = Instant::now();
    let captured = fx.apps.capture_urls([url(1)], LaunchSource::Opened, now);
    assert_eq!(
        captured.dispatch.len(),
        1,
        "an unlocked account is asked at once"
    );
    assert!(!fx.apps.launched_from_entry());
    let RespondOutcome::Opening { window } = fx
        .apps
        .launch_respond(MAIN, &captured.dispatch[0].launch_id, approve(1), now)
        .unwrap()
    else {
        panic!("expected a window");
    };
    assert!(
        !fx.apps
            .window_destroyed(window.label.as_str())
            .unwrap()
            .quit_host
    );
}

#[test]
fn an_entry_boot_whose_main_window_was_shown_does_not_quit() {
    let fx = fixture(1);
    let now = Instant::now();
    fx.apps.capture_urls([url(1)], LaunchSource::Opened, now);
    fx.apps.mark_host_ready();
    fx.apps.note_main_window_shown();
    let question = fx.apps.host_info(MAIN, now).unwrap().launch_requests[0].clone();
    let RespondOutcome::Opening { window } = fx
        .apps
        .launch_respond(MAIN, &question.launch_id, approve(1), now)
        .unwrap()
    else {
        panic!("expected a window");
    };
    assert!(
        !fx.apps
            .window_destroyed(window.label.as_str())
            .unwrap()
            .quit_host
    );
}

#[test]
fn urls_are_filtered_and_running_installs_are_focused() {
    let fx = fixture(2);
    let now = Instant::now();
    let label = open(&fx.apps, 1, now);
    let report = fx.apps.capture_urls(
        [
            url(1),
            "cognia://auth/callback?code=x".to_string(),
            "cognia://artifact-app/NOT-AN-ID".to_string(),
            url(2),
        ],
        LaunchSource::Opened,
        now,
    );
    assert_eq!(report.focus, std::slice::from_ref(&label));
    assert_eq!(report.queued, [install(2)]);
    assert_eq!(report.ignored, 1);
    assert_eq!(report.malformed, 1);
    let LaunchOutcome::Focused { window } = fx.apps.launch(MAIN, install(1), now).unwrap().outcome
    else {
        panic!("a running install is focused");
    };
    assert_eq!(window.label, label);
}

#[test]
fn locking_ends_leases_and_voids_open_questions() {
    let fx = fixture(2);
    let now = Instant::now();
    let label = open(&fx.apps, 1, now);
    let result = fx.apps.launch(MAIN, install(2), now).unwrap();
    let LaunchOutcome::Authorizing { launch_id: old } = result.outcome else {
        panic!("expected a question");
    };

    let locked = fx.apps.set_account_session(None, now);
    assert_eq!(locked.ended.len(), 1);
    assert_eq!(locked.ended[0].label, label);
    assert!(locked.dispatch.is_empty());
    assert_eq!(
        fx.apps
            .launch_respond(MAIN, &old, approve(2), now)
            .unwrap_err()
            .code(),
        "artifact_app_unknown_launch"
    );
    // The same account unlocks again: a new generation, a new question.
    let unlocked = fx.apps.set_account_session(session("acct", "g2"), now);
    assert_eq!(unlocked.dispatch.len(), 1);
    assert_ne!(unlocked.dispatch[0].launch_id, old);
    assert_eq!(
        fx.apps
            .launch_respond(MAIN, &old, approve(2), now)
            .unwrap_err()
            .code(),
        "artifact_app_unknown_launch"
    );
    fx.apps
        .launch_respond(MAIN, &unlocked.dispatch[0].launch_id, approve(2), now)
        .unwrap();
    // Setting the same session again changes nothing.
    let same = fx.apps.set_account_session(session("acct", "g2"), now);
    assert!(same.ended.is_empty());
}

#[test]
fn a_refusal_ends_the_launch_and_an_answer_counts_once() {
    let fx = fixture(1);
    let now = Instant::now();
    let LaunchOutcome::Authorizing { launch_id } =
        fx.apps.launch(MAIN, install(1), now).unwrap().outcome
    else {
        panic!("expected a question");
    };
    assert_eq!(
        fx.apps
            .launch_respond(
                MAIN,
                &launch_id,
                LaunchDecision::refuse("not_installed").unwrap(),
                now
            )
            .unwrap(),
        RespondOutcome::Ended {
            install_id: install(1)
        }
    );
    assert_eq!(
        fx.apps
            .launch_respond(MAIN, &launch_id, approve(1), now)
            .unwrap_err()
            .code(),
        "artifact_app_unknown_launch"
    );
    assert!(fx
        .apps
        .host_info(MAIN, now)
        .unwrap()
        .launch_requests
        .is_empty());
    assert!(LaunchDecision::refuse("Bad Code").is_err());
    assert!(LaunchDecision::refuse("").is_err());
}

#[test]
fn an_approval_is_checked_against_the_receipt() {
    let fx = fixture(1);
    let now = Instant::now();
    // No entry was ever created for install 9 (a stale or copied entry).
    let LaunchOutcome::Authorizing { launch_id } =
        fx.apps.launch(MAIN, install(9), now).unwrap().outcome
    else {
        panic!("expected a question");
    };
    assert_eq!(
        fx.apps
            .launch_respond(MAIN, &launch_id, approve(9), now)
            .unwrap_err()
            .code(),
        "artifact_app_entry_unknown"
    );
    assert!(
        fx.apps
            .host_info(MAIN, now)
            .unwrap()
            .launch_requests
            .is_empty(),
        "the launch ended"
    );

    // Another account's entry never opens under this account.
    fx.apps.set_account_session(session("other", "g9"), now);
    let LaunchOutcome::Authorizing { launch_id } =
        fx.apps.launch(MAIN, install(1), now).unwrap().outcome
    else {
        panic!("expected a question");
    };
    assert_eq!(
        fx.apps
            .launch_respond(MAIN, &launch_id, approve(1), now)
            .unwrap_err()
            .code(),
        "artifact_app_entry_other_account"
    );
}

#[test]
fn at_most_four_app_windows() {
    let fx = fixture(5);
    let now = Instant::now();
    for n in 1..=4 {
        open(&fx.apps, n, now);
    }
    let LaunchOutcome::Authorizing { launch_id } =
        fx.apps.launch(MAIN, install(5), now).unwrap().outcome
    else {
        panic!("expected a question");
    };
    assert_eq!(
        fx.apps
            .launch_respond(MAIN, &launch_id, approve(5), now)
            .unwrap_err()
            .code(),
        "artifact_app_window_limit"
    );
    assert_eq!(fx.apps.host_info(MAIN, now).unwrap().windows.len(), 4);
}

#[test]
fn the_launch_queue_turns_away_a_seventeenth_install() {
    let apps = ArtifactApps::new();
    let now = Instant::now();
    let urls: Vec<String> = (0..17).map(url).collect();
    let report = apps.capture_urls(&urls, LaunchSource::Opened, now);
    assert_eq!(report.queued.len(), 16);
    assert_eq!(report.refused.len(), 1);
    assert_eq!(report.refused[0].code, "artifact_app_launch_queue_full");
    // Two minutes later the queue has room again.
    let later = apps.capture_urls(
        [url(16)],
        LaunchSource::Opened,
        now + Duration::from_secs(120),
    );
    assert_eq!(later.queued, [install(16)]);
}

#[test]
fn removal_is_unlaunchable_at_once_and_for_good() {
    let fx = fixture(2);
    let now = Instant::now();
    let label = open(&fx.apps, 1, now);
    fx.apps.launch(MAIN, install(2), now).unwrap();

    let removed = fx
        .apps
        .entry_remove(MAIN, &install(1), &acct("acct"), 2)
        .unwrap();
    assert_eq!(removed.closed.unwrap().label, label);
    assert!(removed.removed >= 1);
    let status = fx.apps.entry_status(MAIN, &install(1)).unwrap();
    assert_eq!(
        (status.known, status.present, status.launchable),
        (true, false, false)
    );
    assert_eq!(status.state, "removed");
    let report = fx.apps.capture_urls([url(1)], LaunchSource::Opened, now);
    assert_eq!(report.refused[0].code, "artifact_app_install_revoked");
    assert_eq!(
        fx.apps.launch(MAIN, install(1), now).unwrap_err().code(),
        "artifact_app_install_revoked"
    );
    assert_eq!(
        fx.apps
            .entry_create(MAIN, &create(&id(1), "acct", 3))
            .unwrap_err()
            .code(),
        "artifact_app_install_revoked"
    );

    // Removing a queued install drops its launch; a late approval is refused.
    let question = fx.apps.host_info(MAIN, now).unwrap().launch_requests[0].clone();
    assert_eq!(question.install_id, install(2));
    let removed = fx
        .apps
        .entry_remove(MAIN, &install(2), &acct("acct"), 2)
        .unwrap();
    assert!(removed.dequeued);
    assert!(fx
        .apps
        .launch_respond(MAIN, &question.launch_id, approve(2), now)
        .is_err());
}

#[test]
fn entry_management_needs_the_unlocked_account() {
    let fx = fixture(0);
    let now = Instant::now();
    assert_eq!(
        fx.apps
            .entry_create(MAIN, &create(&id(1), "other", 1))
            .unwrap_err()
            .code(),
        "artifact_app_account_mismatch"
    );
    let report = fx
        .apps
        .entry_create(MAIN, &create(&id(1), "acct", 1))
        .unwrap();
    assert_eq!(report.install_id, install(1));
    assert!(report.name.ends_with(".app"));
    assert!(!report.unchanged);
    assert!(
        fx.apps
            .entry_create(MAIN, &create(&id(1), "acct", 1))
            .unwrap()
            .unchanged
    );
    let status = fx.apps.entry_status(MAIN, &install(1)).unwrap();
    assert_eq!(
        (
            status.known,
            status.present,
            status.launchable,
            status.state,
            status.generation
        ),
        (true, true, true, "installed", Some(1))
    );
    fx.apps.set_account_session(None, now);
    assert_eq!(
        fx.apps
            .entry_create(MAIN, &create(&id(1), "acct", 2))
            .unwrap_err()
            .code(),
        "artifact_app_account_locked"
    );
    assert_eq!(
        fx.apps
            .entry_remove(MAIN, &install(1), &acct("acct"), 2)
            .unwrap_err()
            .code(),
        "artifact_app_account_locked"
    );
}

#[test]
fn without_entries_status_and_removal_answer_as_if_nothing_exists() {
    let apps = ArtifactApps::new();
    let now = Instant::now();
    apps.set_account_session(session("acct", "g"), now);
    // Before setup attached anything, entry work is refused, not guessed.
    assert_eq!(
        apps.entry_status(MAIN, &install(1)).unwrap_err().code(),
        "artifact_app_unavailable"
    );
    apps.mark_entries_unavailable("no entries on this platform");
    let status = apps.entry_status(MAIN, &install(1)).unwrap();
    assert_eq!((status.known, status.state), (false, "unsupported"));
    assert_eq!(
        apps.entry_remove(MAIN, &install(1), &acct("acct"), 1)
            .unwrap(),
        RemoveOutcome::default()
    );
    // Install 1 was just removed (revoked); a fresh one finds no entries here.
    assert_eq!(
        apps.entry_create(MAIN, &create(&id(2), "acct", 1))
            .unwrap_err()
            .code(),
        "artifact_app_unavailable"
    );
    let info = apps.host_info(MAIN, now).unwrap();
    assert!(!info.entries_supported);
    assert_eq!(info.unavailable_reason, Some("no entries on this platform"));
    assert_eq!(
        apps.entries_purge_account(MAIN, &acct("acct")).unwrap(),
        PurgeOutcome::default()
    );
}

#[tokio::test]
async fn storage_requests_go_through_the_main_window_with_the_lease_scope() {
    let fx = fixture(1);
    let now = Instant::now();
    let label = open(&fx.apps, 1, now);
    fx.apps.shell_bootstrap(label.as_str()).unwrap();
    let raw = json!({
        "requestId": "w1", "method": "storage.set",
        "params": { "key": "todos", "value": ["milk"] },
        "installId": "forged", "accountId": "forged"
    });
    let StorageStep::Dispatch {
        host_request,
        waiter,
    } = fx.apps.shell_storage(label.as_str(), &raw, now).unwrap()
    else {
        panic!("expected a relay");
    };
    assert_eq!(host_request.install_id, install(1));
    assert_eq!(host_request.publication_id.as_str(), "pub-1");
    assert_eq!(
        host_request.request,
        json!({ "requestId": "w1", "method": "storage.set", "params": { "key": "todos", "value": ["milk"] } })
    );
    // A repeat while it is open joins instead of relaying twice.
    let StorageStep::Wait(joined) = fx.apps.shell_storage(label.as_str(), &raw, now).unwrap()
    else {
        panic!("expected to join");
    };
    let answer = json!({ "requestId": "w1", "ok": true, "result": null });
    assert_eq!(
        fx.apps
            .host_respond(MAIN, &host_request.host_request_id, answer.clone())
            .unwrap(),
        Completion::Delivered
    );
    assert_eq!(
        waiter.wait().await,
        WaitOutcome::Answered(
            StorageResponse::parse_for(answer.clone(), &parse_request(&raw).unwrap()).unwrap()
        )
    );
    assert!(matches!(joined.wait().await, WaitOutcome::Answered(_)));
    assert_eq!(
        fx.apps
            .host_respond(MAIN, &host_request.host_request_id, answer)
            .unwrap_err()
            .code(),
        "artifact_app_unknown_host_request"
    );
    // Settled ids are answered from the ledger.
    assert!(matches!(
        fx.apps.shell_storage(label.as_str(), &raw, now).unwrap(),
        StorageStep::Answered(_)
    ));
}

#[test]
fn malformed_storage_requests_are_answered_or_refused_without_a_relay() {
    let fx = fixture(1);
    let now = Instant::now();
    let label = open(&fx.apps, 1, now);
    let StorageStep::Answered(response) = fx
        .apps
        .shell_storage(
            label.as_str(),
            &json!({ "requestId": "r", "method": "storage.clear", "params": { "key": "k" } }),
            now,
        )
        .unwrap()
    else {
        panic!("a request with an id is answered");
    };
    assert_eq!(
        response.error_code(),
        Some(StorageErrorCode::InvalidRequest)
    );
    assert_eq!(
        fx.apps
            .shell_storage(label.as_str(), &json!({ "method": "storage.get" }), now)
            .err()
            .map(|error| error.code()),
        Some("artifact_app_invalid_request")
    );
}

#[tokio::test]
async fn a_lock_answers_waiting_storage_requests_scope_revoked() {
    let fx = fixture(1);
    let now = Instant::now();
    let label = open(&fx.apps, 1, now);
    let raw = json!({ "requestId": "g", "method": "storage.get", "params": { "key": "k" } });
    let StorageStep::Dispatch {
        host_request,
        waiter,
    } = fx.apps.shell_storage(label.as_str(), &raw, now).unwrap()
    else {
        panic!("expected a relay");
    };
    fx.apps.set_account_session(None, now);
    assert_eq!(
        waiter.wait().await.response().error_code(),
        Some(StorageErrorCode::ScopeRevoked)
    );
    // The answer arrives after the lease ended: no lease, refused.
    assert!(fx
        .apps
        .host_respond(
            MAIN,
            &host_request.host_request_id,
            json!({ "requestId": "g", "ok": true, "result": { "exists": false, "value": null } })
        )
        .is_err());
}

#[tokio::test(start_paused = true)]
async fn a_storage_wait_times_out_and_the_expiry_is_recorded() {
    let fx = fixture(1);
    let now = Instant::now();
    let label = open(&fx.apps, 1, now);
    let raw = json!({ "requestId": "s", "method": "storage.delete", "params": { "key": "k" } });
    let StorageStep::Dispatch {
        host_request,
        waiter,
    } = fx.apps.shell_storage(label.as_str(), &raw, now).unwrap()
    else {
        panic!("expected a relay");
    };
    let outcome = waiter.wait().await;
    let WaitOutcome::TimedOut {
        request_id,
        host_request_id,
    } = &outcome
    else {
        panic!("expected a timeout, got {outcome:?}");
    };
    assert_eq!(
        outcome.response().error_code(),
        Some(StorageErrorCode::Timeout)
    );
    fx.apps
        .shell_storage_expired(label.as_str(), request_id, host_request_id);
    // A late answer is kept; the retry reads it without a second relay.
    assert_eq!(
        fx.apps
            .host_respond(
                MAIN,
                &host_request.host_request_id,
                json!({ "requestId": "s", "ok": true, "result": null })
            )
            .unwrap(),
        Completion::Recorded
    );
    let StorageStep::Answered(response) = fx
        .apps
        .shell_storage(label.as_str(), &raw, now + Duration::from_secs(6))
        .unwrap()
    else {
        panic!("expected the recorded answer");
    };
    assert_eq!(response.error_code(), None);
}

#[test]
fn purging_an_account_closes_its_windows_and_removes_its_entries() {
    let fx = fixture(2);
    let now = Instant::now();
    let label = open(&fx.apps, 1, now);
    let outcome = fx.apps.entries_purge_account(MAIN, &acct("acct")).unwrap();
    assert_eq!(outcome.closed.len(), 1);
    assert_eq!(outcome.closed[0].label, label);
    let mut removed = outcome.removed.clone();
    removed.sort();
    assert_eq!(removed, [id(1), id(2)]);
    assert!(outcome.failed.is_empty());
    assert_eq!(
        fx.apps.launch(MAIN, install(2), now).unwrap_err().code(),
        "artifact_app_install_revoked"
    );
}

#[test]
fn a_sweep_ends_stalled_handshakes_and_expired_launches() {
    let fx = fixture(2);
    let start = Instant::now();
    // Approved, but its shell never bootstraps.
    let stalled = open(&fx.apps, 1, start);
    // Asked of the main window, never answered.
    fx.apps.capture_urls([url(2)], LaunchSource::Opened, start);
    assert!(fx
        .apps
        .sweep(start + Duration::from_secs(9))
        .stalled
        .is_empty());
    let report = fx.apps.sweep(start + Duration::from_secs(10));
    assert_eq!(report.stalled.len(), 1);
    assert_eq!(report.stalled[0].label, stalled);
    assert!(report.expired_launches.is_empty());
    assert!(
        fx.apps.shell_bootstrap(stalled.as_str()).is_err(),
        "its lease is gone"
    );
    assert!(fx
        .apps
        .sweep(start + Duration::from_secs(119))
        .expired_launches
        .is_empty());
    assert_eq!(
        fx.apps
            .sweep(start + Duration::from_secs(120))
            .expired_launches,
        [install(2)]
    );
}

#[test]
fn closing_from_the_main_window_ends_the_lease_and_drops_a_queued_launch() {
    let fx = fixture(2);
    let now = Instant::now();
    let label = open(&fx.apps, 1, now);
    let closed = fx.apps.window_close(MAIN, &install(1)).unwrap();
    assert_eq!(closed.closed.unwrap().label, label);
    assert!(!closed.dequeued);
    fx.apps.launch(MAIN, install(2), now).unwrap();
    let closed = fx.apps.window_close(MAIN, &install(2)).unwrap();
    assert!(closed.closed.is_none() && closed.dequeued);
    assert_eq!(
        fx.apps.window_close(MAIN, &install(2)).unwrap(),
        CloseOutcome::default()
    );
}

#[test]
fn shutdown_ends_everything() {
    let fx = fixture(2);
    let now = Instant::now();
    open(&fx.apps, 1, now);
    fx.apps.launch(MAIN, install(2), now).unwrap();
    assert_eq!(fx.apps.shutdown().len(), 1);
    let info = fx.apps.host_info(MAIN, now).unwrap();
    assert!(info.windows.is_empty() && info.launch_requests.is_empty());
}

#[test]
fn a_waiting_launch_is_reported_as_waiting() {
    let apps = ArtifactApps::new();
    let now = Instant::now();
    assert_eq!(
        apps.launch(MAIN, install(1), now).unwrap().outcome,
        LaunchOutcome::Waiting
    );
    apps.set_account_session(session("acct", "g"), now);
    let result = apps.launch(MAIN, install(1), now).unwrap();
    assert!(matches!(result.outcome, LaunchOutcome::Authorizing { .. }));
    assert!(
        result.dispatch.is_empty(),
        "already asked when the account unlocked"
    );
}

#[test]
fn approvals_validate_their_payload() {
    assert!(LaunchDecision::approve("pub 1", json!({})).is_err());
    let big = "x".repeat(crate::limits::BOOTSTRAP_MAX_BYTES);
    assert_eq!(
        LaunchDecision::approve("pub", json!({ "html": big }))
            .unwrap_err()
            .code(),
        "artifact_app_invalid_request"
    );
}

#[test]
fn host_info_reports_the_limits() {
    let fx = fixture(0);
    let info = fx.apps.host_info(MAIN, Instant::now()).unwrap();
    assert!(info.entries_supported && info.account_unlocked);
    assert_eq!(
        serde_json::to_value(&info.limits).unwrap(),
        json!({
            "maxAppWindows": 4,
            "maxInstallsPerAccount": 20,
            "launchQueueCapacity": 16,
            "launchQueueTtlMs": 120000,
            "launchHandshakeMs": 10000,
            "bridgeDeadlineMs": 5000,
            "bridgeMaxInFlight": 8
        })
    );
}
