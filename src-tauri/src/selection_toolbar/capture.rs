//! Candidate lifecycle, source checks, native selection reads and OCR.

use super::*;

/// One attempt at a candidate, from the gesture or chord to the window.
///
/// While one exists a candidate may still appear, so a key press has something
/// to cancel although nothing is on screen. Dropping it ends the attempt, also
/// when that happens because the task that owns it was aborted.
pub(super) struct Capture {
    pub(super) inner: Arc<SelectionToolbarInner>,
    pub(super) generation: u64,
    explicit: bool,
}

impl Capture {
    /// `explicit` when the user asked for it with a chord or the clipboard.
    pub(super) fn begin(inner: &Arc<SelectionToolbarInner>, explicit: bool) -> Self {
        let _publication = inner.candidate.lock();
        inner.capture_account_epoch.store(
            cognia_companion_security::host_identity::account_binding_epoch(),
            Ordering::SeqCst,
        );
        inner.captures.fetch_add(1, Ordering::SeqCst);
        inner
            .explicit_captures
            .fetch_add(usize::from(explicit), Ordering::SeqCst);
        Self {
            inner: inner.clone(),
            generation: inner.capture_generation.fetch_add(1, Ordering::SeqCst) + 1,
            explicit,
        }
    }

    pub(super) fn is_current(&self) -> bool {
        capture_is_current(&self.inner, self.generation)
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.inner.captures.fetch_sub(1, Ordering::SeqCst);
        self.inner
            .explicit_captures
            .fetch_sub(usize::from(self.explicit), Ordering::SeqCst);
    }
}

/// The single funnel both layers publish through.
///
/// Ordering matters and is the point of the whole phase: the preflight runs
/// *before* the selection read, so a disabled app or a password field costs one
/// cheap AX probe instead of a full selection round-trip (and, on macOS, an
/// `osascript` fork).
pub(super) fn spawn_publish<R: Runtime>(
    app: &AppHandle<R>,
    inner: &Arc<SelectionToolbarInner>,
    automation: &AutomationHandle,
    trigger: SelectionTrigger,
    intent: ClickIntent,
    selection_release: Option<(i32, i32)>,
) -> Option<tauri::async_runtime::JoinHandle<()>> {
    // Check mode BEFORE the capture begins so a dormant observer or mouse-up in
    // Manual mode can never increment `capture_generation` and cancel a live
    // manual shortcut capture (#20).
    if *inner.mode.lock() != SelectionToolbarMode::Automatic {
        return None;
    }
    let app = app.clone();
    let automation = automation.clone();
    let capture = Capture::begin(inner, false);
    Some(tauri::async_runtime::spawn(async move {
        let inner = &capture.inner;
        if *inner.mode.lock() != SelectionToolbarMode::Automatic {
            return;
        }
        let candidate = match read_gesture(&app, &capture, &automation, trigger, intent).await {
            // The limit is on the text, however it was read.
            Ok(candidate) if !exceeds_auto_raise_limit(&candidate.text) => candidate,
            Ok(_) | Err(_) => {
                dismiss_matching_capture(
                    &app,
                    inner,
                    DismissReason::Interrupted,
                    Some(capture.generation),
                    None,
                );
                return;
            }
        };
        if shown_candidate(inner).is_some_and(|shown| is_same_selection(&shown, &candidate)) {
            return;
        }
        let _ = show_candidate(&app, &capture, candidate, selection_release, None);
    }))
}

/// Read what a gesture selected, falling back to the pixels under a drag.
async fn read_gesture<R: Runtime>(
    app: &AppHandle<R>,
    capture: &Capture,
    automation: &AutomationHandle,
    trigger: SelectionTrigger,
    intent: ClickIntent,
) -> Result<ExternalSelectionCandidate, CaptureFailure> {
    let inner = &capture.inner;
    // The observer path has already waited out the settle window, so only
    // the click path needs to let the app commit its selection first.
    if trigger == SelectionTrigger::Click {
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
    let preflight = allowed_preflight(inner, automation).await?;
    let mut snapshot = read_selection(inner, automation).await?;
    if snapshot.is_none() && trigger == SelectionTrigger::Click {
        tokio::time::sleep(Duration::from_millis(120)).await;
        if !capture.is_current() || !source_unchanged(inner, automation, &preflight).await {
            return Err(CaptureFailure::SourceChanged);
        }
        snapshot = read_selection(inner, automation).await?;
    }
    if !capture.is_current() || !source_unchanged(inner, automation, &preflight).await {
        return Err(CaptureFailure::SourceChanged);
    }
    let Some(snapshot) = snapshot else {
        return ocr_fallback(app, capture, intent, &preflight, automation)
            .await
            .ok_or(CaptureFailure::NoText);
    };
    if !snapshot_matches_source(&snapshot, &preflight) {
        return Err(CaptureFailure::SourceChanged);
    }
    Ok(accessibility_candidate(snapshot, preflight))
}

fn accessibility_candidate(
    snapshot: TextSelectionSnapshot,
    preflight: SelectionPreflight,
) -> ExternalSelectionCandidate {
    ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility)
        .with_source_element(
            preflight.source_subrole,
            trim_source_url(preflight.source_url.as_deref()),
            preflight.window_title,
            preflight.editable,
            preflight.pid,
        )
}

/// Read the selected text off the screen when the accessibility API has none.
///
/// Returns `None` — silently — whenever any gate fails. In particular, a
/// missing Screen Recording grant must NOT fall through to a capture: macOS
/// answers that with a picture of the desktop minus every window's contents,
/// so OCR would confidently return the user's wallpaper text and this function
/// would hand it back as "your selection".
async fn ocr_fallback<R: Runtime>(
    app: &AppHandle<R>,
    capture: &Capture,
    intent: ClickIntent,
    preflight: &SelectionPreflight,
    automation: &AutomationHandle,
) -> Option<ExternalSelectionCandidate> {
    let inner = &capture.inner;
    let source_app = preflight.process_name.as_deref()?;
    let expected_pid = preflight.pid?;
    let registry = app.state::<cognia_ocr::NativeOcrRegistry>();
    let available = registry.available_ids().await;
    let backend = available
        .iter()
        .find(|id| **id == "apple-vision")
        .or_else(|| available.first())
        .copied();

    if !ocr_fallback_allowed(
        intent,
        inner.rules.lock().app_block(source_app).is_some(),
        preflight.secure_field,
        crate::automation::platform::shared::screen_capture::screen_capture_permitted(),
        backend.is_some(),
    ) {
        return None;
    }
    let (ClickIntent::Drag { bounds }, Some(backend)) = (intent, backend) else {
        return None;
    };

    if !capture.is_current() || !source_unchanged(inner, automation, preflight).await {
        return None;
    }
    let query_bounds = pad_rect(bounds, OCR_REGION_PAD);
    let capture_owner = inner.clone();
    let generation = capture.generation;
    let (bytes, matched_window) = tokio::task::spawn_blocking(move || {
        if !capture_is_current(&capture_owner, generation)
            || cfg!(target_os = "windows") && credential_window::is_credential_window_focused()
        {
            return None;
        }
        let own_pid = std::process::id();
        let windows_before = list_visible_windows_in(query_bounds, own_pid);
        let (region, matched_before) =
            resolve_unoccluded_ocr_region(bounds, OCR_REGION_PAD, expected_pid, &windows_before)?;
        let bytes = capture_text_region(bounds, region)
            .map_err(|error| log::debug!("selection toolbar: OCR capture failed: {error}"))
            .ok()?;
        let windows_after = list_visible_windows_in(query_bounds, own_pid);
        let (region_after, matched_after) =
            resolve_unoccluded_ocr_region(bounds, OCR_REGION_PAD, expected_pid, &windows_after)?;
        // Reject if the matched window changed OR if a higher z-order window
        // entered the captured region (including the 6px padding ring) mid-shot (#07).
        if matched_before.id != matched_after.id || !rect_contained_in(region, region_after) {
            return None;
        }
        Some((bytes, matched_after))
    })
    .await
    .ok()??;

    if !capture.is_current() || !source_unchanged(inner, automation, preflight).await {
        return None;
    }
    let result = registry
        .dispatch(&cognia_ocr::NativeOcrInvokePayload {
            backend: backend.to_string(),
            bytes,
            mime_type: "image/png".to_string(),
            languages: vec![],
            model_variant: None,
        })
        .await
        .map_err(|error| log::debug!("selection toolbar: OCR failed: {error}"))
        .ok()?;

    if !capture.is_current() || !source_unchanged(inner, automation, preflight).await {
        return None;
    }
    let attributed_app = matched_window.app_name.as_deref().unwrap_or(source_app);
    if inner.rules.lock().app_block(attributed_app).is_some()
        || credential_window::selection_context_is_sensitive(
            Some(attributed_app),
            matched_window
                .title
                .as_deref()
                .or(preflight.window_title.as_deref()),
            preflight.secure_field,
        )
    {
        return None;
    }
    let window_title = matched_window
        .title
        .as_deref()
        .or(preflight.window_title.as_deref());
    // Attach the focused browser URL only when the captured window title
    // agrees with the preflighted focused window; another window of the same
    // browser PID can show an unrelated page.
    let source_url = if matched_window.title.is_some()
        && preflight.window_title.is_some()
        && matched_window.title != preflight.window_title
    {
        None
    } else {
        trim_source_url(preflight.source_url.as_deref())
    };
    let snapshot = build_text_selection(&result.text, attributed_app, window_title, Some(bounds))?;
    Some(
        ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Ocr)
            .with_source_element(None, source_url, None, false, Some(matched_window.pid)),
    )
}

pub(super) fn capture_is_current(inner: &SelectionToolbarInner, generation: u64) -> bool {
    inner.capture_generation.load(Ordering::SeqCst) == generation
        && inner.capture_account_epoch.load(Ordering::SeqCst)
            == cognia_companion_security::host_identity::account_binding_epoch()
        && *inner.mode.lock() != SelectionToolbarMode::Off
}

/// The candidate on offer, if it still belongs to this account.
pub(super) fn shown_candidate(inner: &SelectionToolbarInner) -> Option<ExternalSelectionCandidate> {
    inner
        .candidate
        .lock()
        .as_ref()
        .filter(|candidate| candidate_has_current_account(candidate))
        .cloned()
}

/// Ask who has the focus, and refuse a source that may not be read.
async fn allowed_preflight(
    inner: &SelectionToolbarInner,
    automation: &AutomationHandle,
) -> Result<SelectionPreflight, CaptureFailure> {
    let preflight = automation
        .selection_preflight()
        .await
        .map_err(|error| CaptureFailure::from(&error))?;
    check_source(inner, &preflight)?;
    Ok(preflight)
}

fn check_source(
    inner: &SelectionToolbarInner,
    preflight: &SelectionPreflight,
) -> Result<(), CaptureFailure> {
    let rules = inner.rules.lock();
    if let Some(source) = rules.describe(preflight) {
        *inner.last_source.lock() = Some(source);
    }
    rules.refusal(preflight).map_or(Ok(()), Err)
}

async fn source_unchanged(
    inner: &SelectionToolbarInner,
    automation: &AutomationHandle,
    before: &SelectionPreflight,
) -> bool {
    allowed_preflight(inner, automation)
        .await
        .is_ok_and(|now| now == *before)
}

async fn read_selection(
    inner: &SelectionToolbarInner,
    automation: &AutomationHandle,
) -> Result<Option<TextSelectionSnapshot>, CaptureFailure> {
    let error = match automation.read_text_selection().await {
        Ok(snapshot) => return Ok(snapshot),
        Err(error) => error,
    };
    // The backend refuses a credential control that got the focus after the
    // preflight. Looking again says which refusal it was.
    Err(allowed_preflight(inner, automation)
        .await
        .err()
        .unwrap_or_else(|| CaptureFailure::from(&error)))
}

/// Read what is selected right now, for a chord.
async fn read_current_selection(
    inner: &SelectionToolbarInner,
    automation: &AutomationHandle,
) -> Result<ExternalSelectionCandidate, CaptureFailure> {
    let preflight = allowed_preflight(inner, automation).await?;
    let snapshot = read_selection(inner, automation)
        .await?
        .ok_or(CaptureFailure::NoText)?;
    if !snapshot_matches_source(&snapshot, &preflight)
        || !source_unchanged(inner, automation, &preflight).await
    {
        return Err(CaptureFailure::SourceChanged);
    }
    Ok(accessibility_candidate(snapshot, preflight))
}

/// Run a chord against what is selected right now.
///
/// The candidate on offer can be older than the selection: an application that
/// posts no notifications changes its selection without Cognia hearing of it.
/// With `reuse_shown`, an unchanged selection keeps its candidate, and with it
/// the translation target and any result the user already has open.
pub(super) async fn activate_selection<R: Runtime>(
    app: &AppHandle<R>,
    id: String,
    reuse_shown: bool,
) {
    let inner = {
        let state = app.state::<SelectionToolbarState>();
        if !state.is_running() {
            return;
        }
        state.inner.clone()
    };
    let automation = app.state::<AutomationState>().handle.clone();
    let capture = Capture::begin(&inner, true);
    let candidate = match read_current_selection(&inner, &automation).await {
        Ok(candidate) => candidate,
        Err(reason) => {
            fail_activation(app, &capture, ActivationSource::Selection, reason);
            return;
        }
    };
    if !capture.is_current() {
        return;
    }
    let unchanged = reuse_shown
        .then(|| shown_candidate(&inner))
        .flatten()
        .filter(|shown| is_same_selection(shown, &candidate));
    if let Some(shown) = unchanged {
        emit_shortcut(app, &id, &shown);
        return;
    }
    if let Err(error) = show_candidate(app, &capture, candidate, None, Some(id)) {
        log::warn!("selection toolbar: showing the selection failed: {error}");
    }
}

/// End an activation the user asked for and tell them why it shows nothing.
fn fail_activation<R: Runtime>(
    app: &AppHandle<R>,
    capture: &Capture,
    source: ActivationSource,
    reason: CaptureFailure,
) {
    let ended = end_activation(capture, reason, |dismissed| {
        dismiss_matching_capture(
            app,
            &capture.inner,
            dismissed,
            Some(capture.generation),
            None,
        );
    });
    if !ended {
        return;
    }
    let _ = app.emit_to(
        EventTarget::webview_window("main"),
        SELECTION_CAPTURE_FAILED_EVENT,
        CaptureFailedPayload { source, reason },
    );
}

/// The part of a failed activation that does not need the window.
///
/// Whatever was on offer goes too. It is not what the user just pointed at, and
/// leaving it there would hand the next chord the wrong text. An activation that
/// a newer one replaced stays silent: the newer one speaks for both.
fn end_activation(
    capture: &Capture,
    reason: CaptureFailure,
    dismiss: impl FnOnce(DismissReason),
) -> bool {
    if !capture.is_current() {
        return false;
    }
    dismiss(DismissReason::Interrupted);
    *capture.inner.last_failure.lock() = Some(SelectionFailure::Capture {
        reason,
        at: now_ms(),
    });
    true
}

/// Offer the clipboard text as a candidate.
pub(super) async fn capture_clipboard_candidate<R: Runtime>(
    app: &AppHandle<R>,
    shortcut: Option<String>,
) -> Result<Option<ExternalSelectionCandidate>, String> {
    let inner = {
        let state = app.state::<SelectionToolbarState>();
        if !state.is_running() {
            return Err("the selection toolbar is not running".into());
        }
        state.inner.clone()
    };
    let automation = app.state::<AutomationState>().handle.clone();
    let capture = Capture::begin(&inner, true);
    let candidate = match read_clipboard(app, &inner, &automation).await {
        Ok(candidate) => candidate,
        Err(reason) => {
            fail_activation(app, &capture, ActivationSource::Clipboard, reason);
            return Ok(None);
        }
    };
    if !capture.is_current() {
        return Ok(None);
    }
    show_candidate(app, &capture, candidate.clone(), None, shortcut)?;
    Ok(Some(candidate))
}

async fn read_clipboard<R: Runtime>(
    app: &AppHandle<R>,
    inner: &SelectionToolbarInner,
    automation: &AutomationHandle,
) -> Result<ExternalSelectionCandidate, CaptureFailure> {
    // The text does not come from the application in front, but the user is
    // working in it, and "never offer anything here" covers this too.
    let preflight = allowed_preflight(inner, automation).await?;
    let text = app
        .clipboard()
        .read_text()
        .map_err(|error| clipboard_failure(&error.to_string()))?;
    let cursor = automation.observed_cursor_position().await.ok();
    if !source_unchanged(inner, automation, &preflight).await {
        return Err(CaptureFailure::SourceChanged);
    }
    let anchor = cursor.map(|cursor| Rect {
        x: cursor.x,
        y: cursor.y,
        width: 1,
        height: 1,
    });
    clipboard_candidate(&text, anchor, preflight).ok_or(CaptureFailure::NoText)
}

/// The clipboard plugin reports only a message. An empty clipboard and one that
/// holds no text share this wording (`arboard::Error::ContentNotAvailable`);
/// everything else means that the clipboard could not be opened.
fn clipboard_failure(message: &str) -> CaptureFailure {
    if message.contains("not available in the requested format") {
        CaptureFailure::NoText
    } else {
        CaptureFailure::Unreadable
    }
}

/// Nobody can say where clipboard text was copied from. The application in
/// front is only where the user asked, so it is kept for the exclusion check
/// and never reported as the source.
fn clipboard_candidate(
    text: &str,
    anchor: Option<Rect>,
    invoked_from: SelectionPreflight,
) -> Option<ExternalSelectionCandidate> {
    let snapshot = build_text_selection(text, "Clipboard", None, anchor)?;
    let mut candidate =
        ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Clipboard);
    candidate.source_pid = invoked_from.pid;
    candidate.invoked_from = Some(InvokedFrom {
        app: invoked_from.process_name,
        url: invoked_from.source_url,
    });
    Some(candidate)
}

/// Whether an exclusion added since the capture covers this candidate.
pub(super) fn source_is_excluded(
    rules: &SourceRules,
    candidate: &ExternalSelectionCandidate,
) -> bool {
    let (app, url) = match &candidate.invoked_from {
        Some(from) => (from.app.as_deref(), from.url.as_deref()),
        None => (
            Some(candidate.source_app.as_str()),
            candidate.source_url.as_deref(),
        ),
    };
    app.is_some_and(|app| rules.app_block(app).is_some())
        || url.is_some_and(|url| rules.site_is_disabled(url))
}

/// Whether a fresh read found the selection that is already on offer.
///
/// Belt to the interlock's braces: the observer and the click path can both
/// legitimately fire for one user gesture, and re-publishing would restart the
/// enter animation and the idle countdown for no reason.
pub(super) fn is_same_selection(
    shown: &ExternalSelectionCandidate,
    fresh: &ExternalSelectionCandidate,
) -> bool {
    shown.origin == fresh.origin
        && shown.text == fresh.text
        && shown.source_app == fresh.source_app
        && shown.source_title == fresh.source_title
        && shown.source_url == fresh.source_url
        && shown.source_subrole == fresh.source_subrole
        && shown.source_pid == fresh.source_pid
        && shown.anchor_rect == fresh.anchor_rect
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::selection::source::SourceBlock;

    #[test]
    fn superseded_capture_cannot_publish() {
        let inner = Arc::new(SelectionToolbarInner::default());
        *inner.mode.lock() = SelectionToolbarMode::Automatic;
        let first = Capture::begin(&inner, false);
        assert!(first.is_current());
        let second = Capture::begin(&inner, true);
        assert!(!first.is_current());
        assert!(second.is_current());
        let in_flight = || {
            (
                inner.captures.load(Ordering::SeqCst),
                inner.explicit_captures.load(Ordering::SeqCst),
            )
        };
        assert_eq!(in_flight(), (2, 1));
        drop(first);
        *inner.mode.lock() = SelectionToolbarMode::Off;
        assert!(!second.is_current());
        drop(second);
        assert_eq!(in_flight(), (0, 0));
    }

    // The old text stayed on offer, so the next chord could run on it (ST04).
    #[test]
    fn an_activation_that_finds_nothing_takes_the_old_candidate_with_it() {
        let offered = |text: &str| {
            let snapshot = build_text_selection(text, "Notes", None, None).unwrap();
            ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility)
        };
        let inner = Arc::new(SelectionToolbarInner::default());
        *inner.mode.lock() = SelectionToolbarMode::Automatic;
        let fail = |capture: &Capture, reason| {
            end_activation(capture, reason, |_| {
                let mut current = inner.candidate.lock();
                window::retire_candidate(&inner, &mut current, Some(capture.generation), None);
            })
        };
        let last_reason = || match *inner.last_failure.lock() {
            Some(SelectionFailure::Capture { reason, .. }) => Some(reason),
            _ => None,
        };

        for reason in [
            CaptureFailure::NoText,
            CaptureFailure::Unreadable,
            CaptureFailure::SourceChanged,
        ] {
            *inner.candidate.lock() = Some(offered("old text"));
            *inner.pending_shortcut.lock() = Some("selection.copy".into());
            assert!(fail(&Capture::begin(&inner, true), reason));
            assert!(inner.candidate.lock().is_none());
            assert!(inner.pending_shortcut.lock().is_none());
            assert_eq!(last_reason(), Some(reason));
        }

        // A newer activation owns what is on offer now, and speaks for both.
        let replaced = Capture::begin(&inner, true);
        let _newer = Capture::begin(&inner, true);
        *inner.candidate.lock() = Some(offered("new text"));
        assert!(!fail(&replaced, CaptureFailure::Blocked));
        assert!(inner.candidate.lock().is_some());
        assert_eq!(last_reason(), Some(CaptureFailure::SourceChanged));
    }

    #[test]
    fn a_checked_source_is_kept_for_the_status_page() {
        let inner = SelectionToolbarInner::default();
        *inner.rules.lock() = SourceRules::new([], ["private.example".into()]);
        let mut source = SelectionPreflight {
            pid: Some(u32::MAX),
            process_name: Some("Browser".into()),
            trusted: true,
            ..SelectionPreflight::default()
        };
        assert_eq!(check_source(&inner, &source), Ok(()));
        source.source_url = Some("https://private.example/doc".into());
        assert_eq!(check_source(&inner, &source), Err(CaptureFailure::Blocked));
        let blocked = inner.last_source.lock().clone();
        assert_eq!(
            blocked.as_ref().and_then(|source| source.blocked_by),
            Some(SourceBlock::Site)
        );
        // Looking at the status page in Cognia must not replace the answer.
        source.pid = Some(std::process::id());
        assert_eq!(check_source(&inner, &source), Err(CaptureFailure::Blocked));
        assert_eq!(*inner.last_source.lock(), blocked);
    }

    #[test]
    fn clipboard_text_never_claims_the_application_in_front_as_its_source() {
        let browser = SelectionPreflight {
            pid: Some(42),
            process_name: Some("Browser".into()),
            window_title: Some("Quarterly numbers".into()),
            source_url: Some("https://private.example/doc?q=1".into()),
            source_subrole: Some("AXTextArea".into()),
            editable: true,
            trusted: true,
            ..SelectionPreflight::default()
        };
        let candidate = clipboard_candidate("copied", None, browser.clone()).unwrap();
        let wire = serde_json::to_value(&candidate).unwrap();
        assert_eq!(wire["sourceApp"], "Clipboard");
        assert_eq!(wire["origin"], "clipboard");
        for absent in ["sourceTitle", "sourceUrl", "sourceSubrole", "invokedFrom"] {
            assert!(wire.get(absent).is_none(), "{absent}");
        }
        assert_eq!(wire["editable"], false);
        assert!(!wire.to_string().contains("private.example"));

        // The exclusions still see where the user asked.
        assert!(!source_is_excluded(&SourceRules::default(), &candidate));
        let by_app = SourceRules::new(["Browser".into()], []);
        assert!(source_is_excluded(&by_app, &candidate));
        let by_site = SourceRules::new([], ["private.example".into()]);
        assert!(source_is_excluded(&by_site, &candidate));
        assert!(clipboard_candidate(" \n", None, browser).is_none());
    }

    #[test]
    fn an_empty_clipboard_is_not_reported_as_a_broken_one() {
        assert_eq!(
            clipboard_failure(
                "The clipboard contents were not available in the requested format or the \
                 clipboard is empty."
            ),
            CaptureFailure::NoText
        );
        assert_eq!(
            clipboard_failure(
                "The native clipboard is not accessible due to being held by another party."
            ),
            CaptureFailure::Unreadable
        );
    }
}
