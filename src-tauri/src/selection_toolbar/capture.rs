//! Candidate lifecycle, source checks, native selection reads and OCR.

use super::*;

/// The single funnel both layers publish through.
///
/// Ordering matters and is the point of the whole phase: the preflight runs
/// *before* the selection read, so a disabled app or a password field costs one
/// cheap AX probe instead of a full selection round-trip (and, on macOS, an
/// `osascript` fork).
pub(super) fn spawn_publish<R: Runtime>(
    app: &AppHandle<R>,
    inner: &Arc<SelectionToolbarInner>,
    automation: &crate::automation::worker::AutomationHandle,
    trigger: SelectionTrigger,
    intent: ClickIntent,
    selection_release: Option<(i32, i32)>,
) -> Option<tauri::async_runtime::JoinHandle<()>> {
    // Check mode BEFORE `begin_capture` so a dormant observer or mouse-up in
    // Manual mode can never increment `capture_generation` and cancel a live
    // manual shortcut capture (#20).
    if *inner.mode.lock() != SelectionToolbarMode::Automatic {
        return None;
    }
    let app = app.clone();
    let inner = inner.clone();
    let automation = automation.clone();
    let generation = begin_capture(&inner);
    Some(tauri::async_runtime::spawn(async move {
        if *inner.mode.lock() != SelectionToolbarMode::Automatic {
            return;
        }
        // The observer path has already waited out the settle window, so only
        // the click path needs to let the app commit its selection first.
        if trigger == SelectionTrigger::Click {
            tokio::time::sleep(Duration::from_millis(60)).await;
        }

        let Some(preflight) = allowed_preflight(&inner, &automation).await else {
            dismiss_matching_capture(
                &app,
                &inner,
                DismissReason::Interrupted,
                Some(generation),
                None,
            );
            return;
        };
        let Ok(mut snapshot) = read_accessibility_selection(&automation).await else {
            dismiss_matching_capture(
                &app,
                &inner,
                DismissReason::Interrupted,
                Some(generation),
                None,
            );
            return;
        };
        if snapshot.is_none() && trigger == SelectionTrigger::Click {
            tokio::time::sleep(Duration::from_millis(120)).await;
            if !capture_is_current(&inner, generation)
                || allowed_preflight(&inner, &automation).await.as_ref() != Some(&preflight)
            {
                return;
            }
            let Ok(retry) = read_accessibility_selection(&automation).await else {
                dismiss_matching_capture(
                    &app,
                    &inner,
                    DismissReason::Interrupted,
                    Some(generation),
                    None,
                );
                return;
            };
            snapshot = retry;
        }
        if !capture_is_current(&inner, generation)
            || allowed_preflight(&inner, &automation).await.as_ref() != Some(&preflight)
        {
            return;
        }
        let Some(snapshot) = snapshot else {
            if let Some(candidate) =
                ocr_fallback(&app, &inner, intent, &preflight, &automation, generation).await
            {
                let _ =
                    show_candidate(&app, &inner, candidate, selection_release, generation, None);
            } else {
                dismiss_matching_capture(
                    &app,
                    &inner,
                    DismissReason::Interrupted,
                    Some(generation),
                    None,
                );
            }
            return;
        };
        if !snapshot_matches_source(&snapshot, &preflight)
            || snapshot.text.chars().count() as i64 > SELECTION_MAX_AUTO_RAISE_CHARS
        {
            dismiss_matching_capture(
                &app,
                &inner,
                DismissReason::Interrupted,
                Some(generation),
                None,
            );
            return;
        }
        let source_url = trim_source_url(preflight.source_url.as_deref());
        if inner.candidate.lock().as_ref().is_some_and(|current| {
            current.source_pid == preflight.pid
                && current.source_url == source_url
                && current.source_subrole == preflight.source_subrole
                && is_same_selection(current, &snapshot)
        }) {
            return;
        }
        let candidate =
            ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility)
                .with_source_element(
                    preflight.source_subrole,
                    source_url,
                    preflight.window_title,
                    preflight.editable,
                    preflight.pid,
                );
        let _ = show_candidate(&app, &inner, candidate, selection_release, generation, None);
    }))
}

/// Read the selected text off the screen when the accessibility API has none.
///
/// Returns `None` — silently — whenever any gate fails. In particular, a
/// missing Screen Recording grant must NOT fall through to a capture: macOS
/// answers that with a picture of the desktop minus every window's contents,
/// so OCR would confidently return the user's wallpaper text and this function
/// would hand it back as "your selection".
pub(super) async fn ocr_fallback<R: Runtime>(
    app: &AppHandle<R>,
    inner: &Arc<SelectionToolbarInner>,
    intent: ClickIntent,
    preflight: &SelectionPreflight,
    automation: &crate::automation::worker::AutomationHandle,
    generation: u64,
) -> Option<ExternalSelectionCandidate> {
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
        app_is_disabled(inner, source_app),
        preflight.secure_field,
        crate::automation::platform::shared::screen_capture::screen_capture_permitted(),
        backend.is_some(),
    ) {
        return None;
    }
    let (ClickIntent::Drag { bounds }, Some(backend)) = (intent, backend) else {
        return None;
    };

    if !capture_is_current(inner, generation)
        || allowed_preflight(inner, automation).await.as_ref() != Some(preflight)
    {
        return None;
    }
    let query_bounds = pad_rect(bounds, OCR_REGION_PAD);
    let capture_owner = inner.clone();
    let (shot, matched_window) = tokio::task::spawn_blocking(move || {
        if !capture_is_current(&capture_owner, generation)
            || cfg!(target_os = "windows") && credential_window::is_credential_window_focused()
        {
            return None;
        }
        let own_pid = std::process::id();
        let windows_before = list_visible_windows_in(query_bounds, own_pid);
        let (region, matched_before) =
            resolve_unoccluded_ocr_region(bounds, OCR_REGION_PAD, expected_pid, &windows_before)?;
        let shot = crate::automation::platform::shared::screenshot::capture_global_region(
            region,
            crate::automation::types::ImageFormat::Png,
        )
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
        Some((shot, matched_after))
    })
    .await
    .ok()??;

    if !capture_is_current(inner, generation)
        || allowed_preflight(inner, automation).await.as_ref() != Some(preflight)
    {
        return None;
    }
    // `Screenshot.bytes` is base64; the OCR payload wants raw bytes.
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&shot.bytes)
        .map_err(|error| log::debug!("selection toolbar: OCR payload decode failed: {error}"))
        .ok()?;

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

    if !capture_is_current(inner, generation)
        || allowed_preflight(inner, automation).await.as_ref() != Some(preflight)
    {
        return None;
    }
    let attributed_app = matched_window.app_name.as_deref().unwrap_or(source_app);
    if app_is_disabled(inner, attributed_app)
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

pub(super) fn begin_capture(inner: &SelectionToolbarInner) -> u64 {
    let _publication = inner.candidate.lock();
    inner.capture_account_epoch.store(
        cognia_companion_security::host_identity::account_binding_epoch(),
        Ordering::SeqCst,
    );
    inner.capture_generation.fetch_add(1, Ordering::SeqCst) + 1
}

pub(super) fn capture_is_current(inner: &SelectionToolbarInner, generation: u64) -> bool {
    inner.capture_generation.load(Ordering::SeqCst) == generation
        && inner.capture_account_epoch.load(Ordering::SeqCst)
            == cognia_companion_security::host_identity::account_binding_epoch()
        && *inner.mode.lock() != SelectionToolbarMode::Off
}

pub(super) async fn allowed_preflight(
    inner: &SelectionToolbarInner,
    automation: &crate::automation::worker::AutomationHandle,
) -> Option<SelectionPreflight> {
    let preflight = automation.selection_preflight().await.ok()?;
    preflight_allowed(inner, &preflight).then_some(preflight)
}

pub(super) fn preflight_allowed(
    inner: &SelectionToolbarInner,
    preflight: &SelectionPreflight,
) -> bool {
    preflight.trusted
        && preflight.pid.is_some()
        && !credential_window::selection_context_is_sensitive(
            preflight.process_name.as_deref(),
            preflight.window_title.as_deref(),
            preflight.secure_field,
        )
        && preflight
            .process_name
            .as_deref()
            .is_some_and(|name| !app_is_disabled(inner, name))
        && !preflight
            .source_url
            .as_deref()
            .is_some_and(|url| hostname_is_disabled(url, &inner.disabled_sites.lock()))
}

pub(super) async fn capture_live_candidate<R: Runtime>(
    app: &AppHandle<R>,
    shortcut: Option<String>,
) -> Result<Option<ExternalSelectionCandidate>, String> {
    let state = app.state::<SelectionToolbarState>();
    if !state.is_running() {
        return Ok(None);
    }
    let generation = begin_capture(&state.inner);
    let automation = app.state::<AutomationState>();
    let Some(preflight) = allowed_preflight(&state.inner, &automation.handle).await else {
        return Ok(None);
    };
    let Ok(Some(snapshot)) = read_accessibility_selection(&automation.handle).await else {
        return Ok(None);
    };
    if !snapshot_matches_source(&snapshot, &preflight)
        || allowed_preflight(&state.inner, &automation.handle)
            .await
            .as_ref()
            != Some(&preflight)
    {
        return Ok(None);
    }
    let candidate =
        ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility)
            .with_source_element(
                preflight.source_subrole,
                trim_source_url(preflight.source_url.as_deref()),
                preflight.window_title,
                preflight.editable,
                preflight.pid,
            );
    show_candidate(
        app,
        &state.inner,
        candidate.clone(),
        None,
        generation,
        shortcut,
    )?;
    Ok(Some(candidate))
}

pub(super) async fn capture_clipboard_candidate<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<ExternalSelectionCandidate>, String> {
    let state = app.state::<SelectionToolbarState>();
    if !state.is_running() {
        return Ok(None);
    }
    let generation = begin_capture(&state.inner);
    let automation = app.state::<AutomationState>();
    let Some(preflight) = allowed_preflight(&state.inner, &automation.handle).await else {
        return Ok(None);
    };
    let text = app
        .clipboard()
        .read_text()
        .map_err(|error| error.to_string())?;
    let cursor = automation
        .handle
        .cursor_position()
        .await
        .unwrap_or(Point { x: 0, y: 0 });
    if allowed_preflight(&state.inner, &automation.handle)
        .await
        .as_ref()
        != Some(&preflight)
    {
        return Ok(None);
    }
    let Some(snapshot) = build_text_selection(
        &text,
        preflight.process_name.as_deref().unwrap_or("Clipboard"),
        preflight.window_title.as_deref(),
        Some(Rect {
            x: cursor.x,
            y: cursor.y,
            width: 1,
            height: 1,
        }),
    ) else {
        return Ok(None);
    };
    let candidate = ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Clipboard)
        .with_source_element(
            preflight.source_subrole,
            trim_source_url(preflight.source_url.as_deref()),
            preflight.window_title,
            false,
            preflight.pid,
        );
    show_candidate(app, &state.inner, candidate.clone(), None, generation, None)?;
    Ok(Some(candidate))
}

pub(super) async fn read_accessibility_selection(
    automation: &crate::automation::worker::AutomationHandle,
) -> Result<Option<TextSelectionSnapshot>, ()> {
    automation.read_text_selection().await.map_err(|_| ())
}

pub(super) fn app_is_disabled(inner: &SelectionToolbarInner, source_app: &str) -> bool {
    let normalized = source_app.to_lowercase();
    is_default_blocked_app(&normalized) || inner.disabled_apps.lock().contains(&normalized)
}

pub(super) fn is_default_blocked_app(normalized_app: &str) -> bool {
    DEFAULT_BLOCKED_APPS
        .iter()
        .any(|blocked| normalized_app.contains(blocked))
}

/// Whether a freshly-read snapshot is the selection already on screen.
///
/// Belt to the interlock's braces: the observer and the click path can both
/// legitimately fire for one user gesture, and re-publishing would restart the
/// enter animation and the idle countdown for no reason.
pub(super) fn is_same_selection(
    current: &ExternalSelectionCandidate,
    snapshot: &TextSelectionSnapshot,
) -> bool {
    current.text == snapshot.text
        && current.source_app == snapshot.source_app
        && current.source_title == snapshot.source_title
        && current.anchor_rect == snapshot.anchor_rect
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_sensitive_apps_are_blocked_without_user_configuration() {
        assert!(is_default_blocked_app("1password 8"));
        assert!(is_default_blocked_app("cognia"));
        assert!(is_default_blocked_app("bitwarden.exe"));
        assert!(!is_default_blocked_app("textedit"));
    }

    #[test]
    fn superseded_capture_cannot_publish() {
        let inner = SelectionToolbarInner::default();
        *inner.mode.lock() = SelectionToolbarMode::Automatic;
        let first = begin_capture(&inner);
        assert!(capture_is_current(&inner, first));
        let second = begin_capture(&inner);
        assert!(!capture_is_current(&inner, first));
        assert!(capture_is_current(&inner, second));
        *inner.mode.lock() = SelectionToolbarMode::Off;
        assert!(!capture_is_current(&inner, second));
    }

    #[test]
    fn credential_and_excluded_sites_fail_preflight() {
        let inner = SelectionToolbarInner::default();
        *inner.disabled_sites.lock() = vec!["private.example".into()];
        let mut source = SelectionPreflight {
            pid: Some(42),
            process_name: Some("Browser".into()),
            trusted: true,
            ..SelectionPreflight::default()
        };
        assert!(preflight_allowed(&inner, &source));
        source.secure_field = true;
        assert!(!preflight_allowed(&inner, &source));
        source.secure_field = false;
        source.source_url = Some("https://private.example/doc".into());
        assert!(!preflight_allowed(&inner, &source));
    }
}
