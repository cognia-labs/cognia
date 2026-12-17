//! Selection keyboard handling, shortcut scopes and main-window focus handoff.

use super::*;

/// Key handling, extracted so the monitor loop stays readable.
///
/// Returns `true` when any pending observer settle timer and in-flight read
/// should be cleared synchronously by the monitor loop (e.g. Escape or a bare
/// navigation key outside the toolbar).
pub(super) fn handle_key_down<R: Runtime>(
    app: &AppHandle<R>,
    inner: &Arc<SelectionToolbarInner>,
    vk: u32,
    modifiers: InputModifiers,
    ts_ms: i64,
    settle_armed: bool,
) -> bool {
    let window = app.get_webview_window(SELECTION_TOOLBAR_LABEL);
    let toolbar_focused = toolbar_is_focused(app);
    if is_escape_key(vk) {
        // With the language list open the toolbar holds focus, so give the
        // renderer the first refusal: Escape should close that panel, and only
        // a second Escape (by which point `interactive` is false again) the
        // toolbar.
        if inner.interactive.load(Ordering::SeqCst) {
            if let Some(window) = window.as_ref() {
                let _ = window.emit_to(
                    EventTarget::webview_window(SELECTION_TOOLBAR_LABEL),
                    SELECTION_ESCAPE_EVENT,
                    (),
                );
            }
            return false;
        }
        dismiss(app, inner, DismissReason::Interrupted);
        return true;
    }
    if is_modifier_key(vk) {
        // Holding ⌥⇧ is the start of an action chord, never a sign the user
        // has moved on.
        return false;
    }
    if toolbar_focused {
        // Let arrows / Home / End / type-ahead work inside an open More or
        // language panel without dismissing the toolbar.
        return false;
    }
    if is_selection_navigation_key(vk, modifiers, settle_armed) {
        // Shift+arrow (while building a selection) or Cmd/Ctrl+A while the
        // observer settle is armed: do not cancel the selection being built.
        return false;
    }
    // A bare navigation key (arrow / Home / End / PgUp / PgDn with no Shift
    // and no shortcut modifier) collapses the selection in apps that do not
    // post AX/UIA selection-change notifications — retire any cached candidate
    // immediately so an action chord cannot reuse stale text (#22).
    if is_bare_navigation_key(vk, modifiers) {
        dismiss(app, inner, DismissReason::Interrupted);
        return true;
    }
    // Typing anywhere else means the user has moved on — but only once the
    // action chords have had their say. See `shortcut_claim_ms`: dismissing
    // here on sight could null the candidate before `dispatch_shortcut` reads
    // it if the global shortcut hook fires slightly after the input tap.
    let generation = inner.capture_generation.load(Ordering::SeqCst);
    let inner = inner.clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(SHORTCUT_CLAIM_GRACE_MS)).await;
        if key_press_was_claimed(&inner, ts_ms) {
            return;
        }
        dismiss_matching_capture(
            &app,
            &inner,
            DismissReason::Interrupted,
            Some(generation),
            None,
        );
    });
    false
}

pub(super) fn toolbar_is_focused<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.get_webview_window(SELECTION_TOOLBAR_LABEL)
        .and_then(|window| window.is_focused().ok())
        .unwrap_or(false)
}

/// True when a `FocusChanged` zero-length signal arrives during an admitted
/// main-window handoff (`showMainWindow`). Does not require `main.is_focused()`
/// to have flipped synchronously yet because source-app deactivation fires
/// `FocusChanged` before tao observes `WM_SETFOCUS` / `windowDidBecomeKey` (#11).
pub(super) fn focus_change_belongs_to_main_handoff(
    inner: &SelectionToolbarInner,
    kind: SelectionSignalKind,
) -> bool {
    if kind != SelectionSignalKind::FocusChanged {
        return false;
    }
    let current = inner.candidate.lock();
    let handoff = inner.handoff_candidate_id.lock();
    match (current.as_ref(), handoff.as_deref()) {
        (Some(candidate), Some(handoff_id)) => {
            candidate.id == handoff_id && candidate_has_current_account(candidate)
        }
        _ => false,
    }
}

pub(super) fn set_main_handoff_state(
    inner: &SelectionToolbarInner,
    candidate_id: &str,
    active: bool,
) -> Result<(), String> {
    let current = inner.candidate.lock();
    if active {
        require_current_candidate(current.as_ref(), candidate_id)?;
        if !current.as_ref().is_some_and(candidate_has_current_account) {
            return Err("selection candidate account is no longer current".into());
        }
        *inner.handoff_candidate_id.lock() = Some(candidate_id.to_string());
    } else {
        let mut handoff = inner.handoff_candidate_id.lock();
        if handoff.as_deref() == Some(candidate_id) {
            *handoff = None;
        }
    }
    Ok(())
}

/// Open the selection shortcut scope for as long as the toolbar runs.
///
/// Ownership lives in `ShortcutRegistry` now, not here. It keeps the reserved
/// (user-rebound) chords separate from the active registrations, so activation
/// honours an override instead of clobbering it, and `deactivate_selection_scope`
/// releases only what activation actually registered.
pub(super) fn bind_action_shortcuts<R: Runtime>(app: &AppHandle<R>) {
    let registry = app.state::<Arc<crate::shortcuts::ShortcutRegistry>>();
    registry.activate_selection_scope(app, SELECTION_SHORTCUT_DEFAULTS);
}

/// Close the selection shortcut scope.
///
/// Releasing every chord in the defaults table unconditionally would be
/// destructive rather than merely untidy: `ShortcutRegistry::unbind` drops the
/// id to chord mapping and unregisters it with the OS, so turning the toolbar
/// off would delete a chord the user had re-bound for themselves. The registry
/// releases only the ids activation registered, and keeps the reservation.
pub(super) fn unbind_action_shortcuts<R: Runtime>(app: &AppHandle<R>) {
    let registry = app.state::<Arc<crate::shortcuts::ShortcutRegistry>>();
    registry.deactivate_selection_scope(app);
}

/// Record that an action chord fired at `at_ms`, so the raw key press that
/// produced it stands down instead of dismissing.
pub(super) fn claim_key_press(inner: &SelectionToolbarInner, at_ms: i64) {
    inner.shortcut_claim_ms.store(at_ms, Ordering::SeqCst);
}

/// Whether a key press seen at `pressed_ms` has since been claimed by a chord.
///
/// The input tap is listen-only and reports no modifier state, so the `3` of
/// `⌥⇧3` is indistinguishable from a `3` typed into another app. The press
/// therefore waits `SHORTCUT_CLAIM_GRACE_MS` and asks this before dismissing.
pub(super) fn key_press_was_claimed(inner: &SelectionToolbarInner, pressed_ms: i64) -> bool {
    inner.shortcut_claim_ms.load(Ordering::SeqCst) >= pressed_ms
}

/// Forward a global chord to the toolbar renderer as if the matching button
/// had been clicked. A no-op when nothing is on offer — the chords stay
/// registered for as long as the feature runs, so most presses land here.
///
/// Deliberately a *notification* rather than a second execution path: the
/// renderer owns the translation target the user picked, the pending/✓/⚠
/// state machine, and the exit animation. Running the action from Rust would
/// fork all three and drift from the click path.
pub fn dispatch_shortcut<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if id == "selection.showToolbar" {
        let state = app.state::<SelectionToolbarState>();
        claim_key_press(&state.inner, now_ms());
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = capture_live_candidate(&app, None).await;
        });
        return;
    }
    let is_configured_action = id.starts_with("selection.action:");
    if !is_configured_action
        && !SELECTION_ACTION_SHORTCUTS
            .iter()
            .any(|(known, _)| *known == id)
    {
        return;
    }
    let state = app.state::<SelectionToolbarState>();
    // Claim before anything can bail: the raw key press that produced this
    // chord is already sitting in its grace window, and it must stand down even
    // if the candidate went away in between.
    claim_key_press(&state.inner, now_ms());
    // The OS callback can run on AppKit. Never wait there for the candidate
    // mutex: a geometry command can hold it while awaiting an AppKit query.
    // Claim the key synchronously above, then do all candidate work off-thread.
    let inner = state.inner.clone();
    let app = app.clone();
    let id = id.to_string();
    tauri::async_runtime::spawn(async move {
        let current = inner
            .candidate
            .lock()
            .as_ref()
            .filter(|candidate| candidate_has_current_account(candidate))
            .cloned();
        if let Some(candidate) = current {
            emit_shortcut(&app, &id, &candidate);
            return;
        }
        // Action chords are also manual activation. This is what makes a
        // 4,001+ character selection actionable without auto-raising a capsule.
        let _ = capture_live_candidate(&app, Some(id)).await;
    });
}

pub(super) fn emit_shortcut<R: Runtime>(
    app: &AppHandle<R>,
    id: &str,
    candidate: &ExternalSelectionCandidate,
) {
    let state = app.state::<SelectionToolbarState>();
    let _ = queue_selection_control(
        app,
        &state.inner,
        "native",
        SELECTION_SHORTCUT_EVENT,
        serde_json::json!({ "shortcutId": id, "candidateId": candidate.id }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_shortcut_defaults_are_unique_and_cover_every_action() {
        // SELECTION_SHORTCUT_DEFAULTS is the table `activate_selection_scope`
        // actually binds, so it is the one whose collisions matter. A duplicate
        // chord here means one id silently loses its shortcut at activation.
        let ids: HashSet<&str> = SELECTION_SHORTCUT_DEFAULTS
            .iter()
            .map(|(id, _)| *id)
            .collect();
        let chords: HashSet<&str> = SELECTION_SHORTCUT_DEFAULTS
            .iter()
            .map(|(_, chord)| *chord)
            .collect();
        assert_eq!(ids.len(), SELECTION_SHORTCUT_DEFAULTS.len());
        assert_eq!(chords.len(), SELECTION_SHORTCUT_DEFAULTS.len());

        // Every action chord `dispatch_shortcut` recognises must be bindable,
        // which is what keeps the two tables from drifting apart.
        for (id, chord) in SELECTION_ACTION_SHORTCUTS {
            assert!(
                SELECTION_SHORTCUT_DEFAULTS.contains(&(*id, *chord)),
                "action shortcut {id}={chord} is not in the bound defaults table"
            );
        }
        // The clipboard chord is scoped now rather than an unconditional
        // builtin, so it belongs to this table and to no action.
        assert!(ids.contains("selection.captureClipboard"));
        assert!(!SELECTION_ACTION_SHORTCUTS
            .iter()
            .any(|(id, _)| *id == "selection.captureClipboard"));
    }

    #[test]
    fn main_handoff_preserves_candidate_across_focus_transfer_to_main_only() {
        let inner = SelectionToolbarInner::default();
        let snapshot = build_text_selection("hello", "Notes", None, None).unwrap();
        let mut candidate =
            ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility);
        candidate.account_epoch = cognia_companion_security::host_identity::account_binding_epoch();
        let id = candidate.id.clone();
        *inner.candidate.lock() = Some(candidate);

        assert!(!focus_change_belongs_to_main_handoff(
            &inner,
            SelectionSignalKind::FocusChanged
        ));
        set_main_handoff_state(&inner, &id, true).expect("admit handoff");
        assert!(focus_change_belongs_to_main_handoff(
            &inner,
            SelectionSignalKind::FocusChanged
        ));
        // Clearing selection in the source app (`SelectionChanged`) still dismisses (#11).
        assert!(!focus_change_belongs_to_main_handoff(
            &inner,
            SelectionSignalKind::SelectionChanged
        ));
        set_main_handoff_state(&inner, &id, false).expect("clear handoff");
        assert!(!focus_change_belongs_to_main_handoff(
            &inner,
            SelectionSignalKind::FocusChanged
        ));
    }

    #[test]
    fn a_shortcut_claim_stands_down_the_key_press_that_produced_it() {
        // Both halves of the real decision: `dispatch_shortcut` calls
        // `claim_key_press`, and the tap's grace-window task calls
        // `key_press_was_claimed` before dismissing.
        let inner = SelectionToolbarInner::default();
        let key_ts = 1_000_i64;

        // Nothing has claimed it: the grace window expires and the toolbar goes
        // away, which is what typing elsewhere should do.
        assert!(!key_press_was_claimed(&inner, key_ts));

        // The `3` of ⌥⇧3 reaches the tap and `dispatch_shortcut` fires for the
        // same press. Without this the chord cancelled itself.
        claim_key_press(&inner, key_ts);
        assert!(key_press_was_claimed(&inner, key_ts));

        // A chord that fired slightly after the tap saw the key still owns it —
        // the two arrive in either order.
        let inner = SelectionToolbarInner::default();
        claim_key_press(&inner, key_ts + 2);
        assert!(key_press_was_claimed(&inner, key_ts));

        // But a stale claim never suppresses the *next* press, or one chord
        // would mute every keystroke that followed it.
        assert!(!key_press_was_claimed(&inner, key_ts + 3));
    }
}
