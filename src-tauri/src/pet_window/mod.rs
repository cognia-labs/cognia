//! Desktop pet ("桌宠") overlay window lifecycle.
//!
//! The pet lives in a dedicated webview window labelled `"pet"`: transparent,
//! frameless, always-on-top, skip-taskbar. It loads the `/pet-overlay` route
//! and survives the main window's close-to-tray (it is a sibling window, not a
//! child). The renderer drives it through the commands below, and so does the
//! tray: its pet toggle runs the renderer's `pet.toggle-window` command, which
//! knows the saved geometry and switches the pet on (ADR-0058 D9). The only
//! native tray path into this module is `recover_pet_click_through`, the
//! recovery for a window stuck ignoring the cursor. The open/close helpers are
//! private on purpose, so no Rust caller can grow a second opener that skips
//! the renderer's saved size and position.
//!
//! Position is owned by PetSettings (the renderer), NOT by
//! `tauri-plugin-window-state` — `lib.rs` denylists `"pet"` so the plugin
//! never fights the saved overlay coordinates.
//!
//! Every coordinate crossing the IPC boundary — window position, work area,
//! cursor, the saved spot — is in desktop units
//! (`desktop_space`: points on macOS, physical pixels elsewhere). `place_sprite`
//! uses AppKit on macOS and the selection toolbar's `place_window` elsewhere.
//! On macOS, tao scales displays individually, the window by its current
//! display and the cursor by the primary display. Mixing these coordinate
//! spaces meant that a pet dragged, thrown or reopened across a
//! Retina laptop and a 1x external display jumped to the wrong spot or the
//! wrong screen.
//!
//! Live window manipulation can't be unit-tested here: it needs a
//! `tauri::test::mock_app()` runtime which fails on this project's Windows
//! toolchain (see `plugin_api/window_ops.rs:46` for the same convention).
//! Only the pure position math and the DTO serde shape are unit-tested; the
//! window ops are smoke-tested via `pnpm tauri dev`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, Webview};

use crate::automation::platform::shared::desktop_space::{self, DesktopMonitor};
use crate::automation::types::Rect as DesktopRect;
use crate::selection_toolbar::desktop_monitors;
#[cfg(target_os = "macos")]
use macos_panel::place_sprite;

pub mod card;
mod card_placement;
mod fullscreen;
mod macos_panel;
mod reclaim;

pub(crate) use reclaim::{
    destroy_overlay_panel, open_or_queue, reclaim_hidden_panel, schedule_panel_reclaim,
};
mod surfaces;
// The crate-internal window enumeration the fleet island borrows for its
// macOS-only full-screen detection. See `fleet/island_space.rs`.
#[cfg(target_os = "macos")]
pub(crate) use surfaces::enumerate_scaled_candidates;

// Shared overlay seam: the fleet island window reuses the exact NSPanel
// reclassing the pet windows pioneered (non-activating, all-Spaces,
// floating level). Alias rather than move — pet call sites stay untouched.
pub(crate) use macos_panel::{
    begin_panel_open as begin_overlay_panel_open,
    cancel_panel_reveal as cancel_overlay_panel_reveal,
    cancel_panel_reveal_if_generation as cancel_overlay_panel_reveal_if_generation,
    // The AWAITED conversion. `apply_overlay_panel_behavior` only enqueues, and
    // `run_on_appkit_thread`'s docblock spells out why a caller has to wait:
    // a reveal can otherwise overtake the conversion and briefly show an
    // ordinary — activating — NSWindow.
    configure_pet_panel as configure_overlay_panel,
    current_panel_generation as current_overlay_panel_generation,
    detach_pet_panel as detach_overlay_panel,
    panel_generation_is_current as overlay_panel_generation_is_current,
    panel_is_destroying as overlay_panel_is_destroying,
    panel_open_intent_is_set as overlay_panel_open_intent_is_set,
    reveal_pet_panel as reveal_overlay_panel,
    set_panel_key as set_overlay_panel_key,
    try_begin_panel_build as try_begin_overlay_panel_build,
    PetPanelRole as OverlayPanelRole,
};
// Tests outside this module that drive the per-role panel statics (the fleet
// island's) must serialize on the same lock as `macos_panel`'s own tests.
#[cfg(test)]
pub(crate) use macos_panel::lock_panel_state_for_test as lock_overlay_panel_state_for_test;

/// Margin (in desktop units) kept between the overlay and the work-area edges
/// when falling back to the bottom-right corner.
const EDGE_MARGIN: f64 = 24.0;

/// How long an open waits for a concurrent build / re-show / destroy of the
/// same label before giving up (200 x 10 ms).
const LIFECYCLE_WAIT_STEPS: u32 = 200;

/// Whether the current sprite webview has revealed itself after its first
/// painted frame (or been force-revealed by the safety net).
///
/// A re-open that lands while a freshly built window is still waiting for its
/// first paint must not reveal it: on Windows a `transparent(true)` window
/// shown before its WebView commits a frame composites as an opaque black
/// rectangle. Reset on every new build and on destroy.
static SPRITE_FIRST_PAINT_DONE: AtomicBool = AtomicBool::new(false);

/// Whether the current sprite webview's renderer has already invoked
/// `reveal_pet_window` at least once, even if that reveal was cancelled by a
/// hide that landed before first paint (F53). On a subsequent re-open the
/// webview will not re-run its mount-only reveal effect, so knowing it already
/// reached first paint lets the re-open reveal it directly instead of leaving
/// it permanently hidden.
static SPRITE_REVEAL_REQUESTED: AtomicBool = AtomicBool::new(false);

// A gesture belongs to one placement. Reset, resize and reopen replace it.
static POSITION_GENERATION: tokio::sync::Mutex<u32> = tokio::sync::Mutex::const_new(0);

fn begin_position_change(
    current: &mut u32,
    expected: Option<u32>,
    reset: bool,
) -> Result<(), String> {
    if reset {
        *current = current.wrapping_add(1);
    } else if expected != Some(*current) {
        return Err("pet: position changed during the gesture".into());
    }
    Ok(())
}

fn sprite_can_reveal_on_reopen(first_paint_done: bool, reveal_requested: bool) -> bool {
    first_paint_done || reveal_requested
}

/// The pet window's outer frame in desktop units.
fn window_frame<R: Runtime>(window: &tauri::WebviewWindow<R>) -> Result<DesktopRect, String> {
    let position = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    Ok(desktop_space::window_frame(
        (position.x, position.y),
        (size.width, size.height),
        scale,
        desktop_space::DESKTOP_UNITS_ARE_POINTS,
    ))
}

/// Work area `(x, y, width, height)` in desktop units plus desktop units per
/// logical px, of the display holding `rect`'s centre (or the nearest one);
/// the primary display when `rect` is `None`. A sane default when no display
/// is reported at all (headless, shutdown).
fn work_area_for(
    rect: Option<DesktopRect>,
    monitors: &[DesktopMonitor],
) -> ((f64, f64, f64, f64), f64) {
    let monitor = match rect {
        Some(rect) => desktop_space::monitor_for(rect, monitors),
        None => monitors.first(),
    };
    monitor.map_or(((0.0, 0.0, 1920.0, 1080.0), 1.0), |monitor| {
        let work = monitor.work;
        (
            (
                f64::from(work.x),
                f64::from(work.y),
                f64::from(work.width),
                f64::from(work.height),
            ),
            monitor.content_scale,
        )
    })
}

fn rounded(point: (f64, f64)) -> (i32, i32) {
    (point.0.round() as i32, point.1.round() as i32)
}

#[cfg(not(target_os = "macos"))]
fn place_sprite<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    x: i32,
    y: i32,
    size: Option<(f64, f64)>,
) -> Result<(), String> {
    if let Some((width, height)) = size {
        // A fixed-size window pins min == max on Windows and Linux.
        window.set_resizable(true).map_err(|e| e.to_string())?;
        let resized = window.set_size(tauri::LogicalSize::new(width, height));
        window.set_resizable(false).map_err(|e| e.to_string())?;
        resized.map_err(|e| e.to_string())?;
    }
    crate::selection_toolbar::place_window(window, x, y)
}

// Tao refreshes the GTK frame cache on configure_event, after set_position
// returns. Never persist the pre-move frame if the compositor declines a move.
#[cfg(any(target_os = "linux", test))]
async fn await_configured_frame(
    mut read: impl FnMut() -> Result<DesktopRect, String>,
    position: (i32, i32),
    size: Option<(i32, i32)>,
) -> Result<DesktopRect, String> {
    for _ in 0..25 {
        let frame = read()?;
        if (frame.x, frame.y) == position
            && size.is_none_or(|dimensions| dimensions == (frame.width, frame.height))
        {
            return Ok(frame);
        }
        tokio::time::sleep(std::time::Duration::from_millis(8)).await;
    }
    Err("pet: the compositor did not confirm the window placement".into())
}

#[cfg(target_os = "linux")]
async fn configured_sprite_frame<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    x: i32,
    y: i32,
    size: Option<(f64, f64)>,
) -> Result<DesktopRect, String> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    // GTK coordinates are integer logical pixels. Match Tao's rounding.
    let origin = tauri::PhysicalPosition::new(x, y)
        .to_logical::<i32>(scale)
        .to_physical::<i32>(scale);
    await_configured_frame(
        || window_frame(window),
        (origin.x, origin.y),
        size.map(|logical| rounded(desktop_overlay_size(logical, scale))),
    )
    .await
}

/// New top-left that keeps a window's bottom-center fixed across a resize, so
/// the pet's feet stay where they stood when its size changes. Physical px.
fn resize_anchored_bottom_center(
    position: (f64, f64),
    old_size: (f64, f64),
    new_size: (f64, f64),
) -> (f64, f64) {
    (
        position.0 + (old_size.0 - new_size.0) / 2.0,
        position.1 + old_size.1 - new_size.1,
    )
}

/// Identity of the monitor a window sits on, for change detection.
type MonitorKey = (i32, i32, u32, u32, u64);

fn monitor_key(monitor: &tauri::Monitor) -> MonitorKey {
    let p = monitor.position();
    let s = monitor.size();
    (
        p.x,
        p.y,
        s.width,
        s.height,
        monitor.scale_factor().to_bits(),
    )
}

/// The coordinate space of a saved pet position. Mirrors the TS
/// `PetPositionSpace` (`PetDesktopOverlaySettings.position.space`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PetPositionSpace {
    /// Desktop units (`desktop_space`).
    Desktop,
}

/// Options the renderer passes when opening / re-showing the pet window.
/// Mirrors the TS wrapper in `lib/tauri/pet-window.ts`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PetWindowOpts {
    pub width: f64,
    pub height: f64,
    /// Transparent headroom above the bottom-anchored pet, in logical px.
    /// Older callers omit it and retain whole-window bounds.
    #[serde(default)]
    pub top_inset: f64,
    /// Saved top-left X, if the user has dragged before.
    #[serde(default)]
    pub x: Option<f64>,
    /// Saved top-left Y, if the user has dragged before.
    #[serde(default)]
    pub y: Option<f64>,
    /// The space `x` / `y` are in. A position without it is not in desktop
    /// units and is ignored.
    #[serde(default)]
    pub position_space: Option<PetPositionSpace>,
    /// When true the window ignores cursor events (click-through mode).
    #[serde(default)]
    pub click_through: bool,
    /// Stay on screen over full-screen apps (`desktopPet.showOverFullscreen`).
    /// Off by default: a full-screen app hides the figure (`fullscreen.rs`).
    #[serde(default)]
    pub show_over_fullscreen: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PetWindowHome {
    width: f64,
    height: f64,
    top_inset: f64,
}

impl PetWindowHome {
    fn position(&self, monitors: &[DesktopMonitor]) -> Result<(i32, i32), String> {
        if !(self.width.is_finite()
            && self.height.is_finite()
            && self.width > 0.0
            && self.height > 0.0)
        {
            return Err("pet: invalid home window size".into());
        }
        Ok(resolve_sprite_position(
            None,
            (self.width, self.height),
            monitors,
            self.top_inset,
        ))
    }
}

/// Resolve the initial top-left position of the overlay.
///
/// `work_area` is `(x, y, width, height)` of the primary monitor's usable area
/// (taskbar excluded). `win` is `(width, height)` of the overlay. A saved
/// position is clamped so the window stays fully visible inside the work area;
/// when no position is saved (or it can't fit), we fall back to the
/// bottom-right corner minus `EDGE_MARGIN`.
///
/// Pure so it can be unit-tested without a live window.
fn resolve_initial_position(
    saved: Option<(f64, f64)>,
    work_area: (f64, f64, f64, f64),
    win: (f64, f64),
) -> (f64, f64) {
    let (area_x, area_y, area_w, area_h) = work_area;
    let (win_w, win_h) = win;

    // Maximum top-left that still keeps the window fully on-screen. Clamp the
    // lower bound to the area origin so an oversized window pins to top-left
    // rather than producing a negative max.
    let max_x = (area_x + area_w - win_w).max(area_x);
    let max_y = (area_y + area_h - win_h).max(area_y);

    match saved {
        Some((x, y)) => (x.clamp(area_x, max_x), y.clamp(area_y, max_y)),
        None => {
            // Bottom-right corner with a margin, never past the work-area top-left.
            let x = (area_x + area_w - win_w - EDGE_MARGIN).max(area_x);
            let y = (area_y + area_h - win_h - EDGE_MARGIN).max(area_y);
            (x, y)
        }
    }
}

/// Scale a logical overlay size into desktop units. The window's `inner_size`
/// stays logical, but the placement math runs in desktop units (monitor
/// geometry and persisted drag coords), so the size used for clamping must be
/// too: times the display's scale where desktop units are pixels, unchanged
/// where they are points. Pure so the scaled case is unit-tested without a
/// live window.
fn desktop_overlay_size(logical: (f64, f64), content_scale: f64) -> (f64, f64) {
    (logical.0 * content_scale, logical.1 * content_scale)
}

/// The sprite's top-left in desktop units: `saved` clamped into the work area
/// of the display holding the window, or the primary display's bottom-right
/// corner when nothing is saved. The display is picked by the window's centre
/// at its logical size (exact where desktop units are points; within one
/// display's scale of it elsewhere), so a pet dragged to a secondary monitor
/// reopens there.
///
/// Uses the work area — NOT the full display bounds — so the corner fallback
/// and the clamp never tuck the pet under the taskbar or dock.
fn resolve_sprite_position(
    saved: Option<(f64, f64)>,
    logical: (f64, f64),
    monitors: &[DesktopMonitor],
    top_inset: f64,
) -> (i32, i32) {
    let inset = content_top_inset(top_inset, logical.1);
    let (area, scale) = sprite_work_area(saved, logical, monitors, inset);
    rounded(resolve_content_position(
        saved,
        area,
        desktop_overlay_size(logical, scale),
        inset * scale,
    ))
}

fn sprite_work_area(
    saved: Option<(f64, f64)>,
    logical: (f64, f64),
    monitors: &[DesktopMonitor],
    inset: f64,
) -> ((f64, f64, f64, f64), f64) {
    // Saved coordinates are desktop units; the content size/inset are logical.
    // Test each display using its own scale before choosing the content's host.
    let probe = |scale: f64| {
        saved.map(|(x, y)| {
            content_frame(
                DesktopRect {
                    x: x.round() as i32,
                    y: y.round() as i32,
                    width: (logical.0 * scale).round() as i32,
                    height: (logical.1 * scale).round() as i32,
                },
                inset * scale,
            )
        })
    };
    let monitor = saved.and_then(|_| {
        monitors.iter().find(|monitor| {
            desktop_space::plausible_anchor(
                probe(monitor.content_scale).unwrap(),
                std::slice::from_ref(*monitor),
            )
        })
    });
    let fallback_scale = monitors.first().map_or(1.0, |m| m.content_scale);
    match monitor {
        Some(monitor) => work_area_for(None, std::slice::from_ref(monitor)),
        None => work_area_for(probe(fallback_scale), monitors),
    }
}

fn content_top_inset(inset: f64, height: f64) -> f64 {
    if inset.is_finite() && inset >= 0.0 && inset < height {
        inset
    } else {
        0.0
    }
}

fn content_frame(frame: DesktopRect, top_inset: f64) -> DesktopRect {
    let inset = content_top_inset(top_inset, f64::from(frame.height)).round() as i32;
    DesktopRect {
        y: frame.y.saturating_add(inset),
        height: frame.height - inset,
        ..frame
    }
}

/// Constrain the pet's content, allowing its transparent headroom off-screen.
fn resolve_content_position(
    saved: Option<(f64, f64)>,
    area: (f64, f64, f64, f64),
    size: (f64, f64),
    top_inset: f64,
) -> (f64, f64) {
    let inset = content_top_inset(top_inset, size.1);
    let (x, y) = resolve_initial_position(
        saved.map(|(x, y)| (x, y + inset)),
        area,
        (size.0, size.1 - inset),
    );
    (x, y - inset)
}

/// Observed native state for `pet://state-changed`. Tray recovery sends
/// `pet://click-through-recovery` even when no window exists.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetStateChanged {
    pub open: bool,
    pub click_through: Option<bool>,
}

/// Broadcast a native pet-window state change to every webview.
fn emit_pet_state<R: Runtime>(app: &AppHandle<R>, open: bool, click_through: Option<bool>) {
    let _ = app.emit(
        "pet://state-changed",
        PetStateChanged {
            open,
            click_through,
        },
    );
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CursorEventConfirmation {
    Confirmed,
    Unconfirmed,
}

fn apply_click_through<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    ignore: bool,
) -> Result<CursorEventConfirmation, String> {
    #[cfg(target_os = "macos")]
    let observed = Some(macos_panel::set_sprite_click_through(window, ignore)?);
    #[cfg(not(target_os = "macos"))]
    window
        .set_ignore_cursor_events(ignore)
        .map_err(|error| error.to_string())?;
    #[cfg(target_os = "windows")]
    let observed = {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongW, GWL_EXSTYLE, WS_EX_TRANSPARENT,
        };
        let hwnd = window.hwnd().map_err(|error| error.to_string())?;
        // SAFETY: this is a read of the extended style of our live tool window.
        let style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) };
        (style != 0).then_some(style as u32 & WS_EX_TRANSPARENT.0 != 0)
    };
    // GTK queues input-region changes and Tao exposes no applied-state getter.
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let observed: Option<bool> = None;
    match observed {
        Some(value) if value == ignore => Ok(CursorEventConfirmation::Confirmed),
        Some(_) => Err("pet: the window did not apply the requested mouse handling".into()),
        None => Ok(CursorEventConfirmation::Unconfirmed),
    }
}

fn opening_click_through(
    ignore: bool,
    result: Result<CursorEventConfirmation, String>,
    allow_solid_fallback: bool,
) -> Result<Option<bool>, String> {
    match result {
        Ok(CursorEventConfirmation::Confirmed) => Ok(Some(ignore)),
        Ok(CursorEventConfirmation::Unconfirmed) => Ok(None),
        Err(error) if allow_solid_fallback => {
            log::warn!("pet: continuing without click-through: {error}");
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

fn configure_click_through<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    ignore: bool,
) -> Result<Option<bool>, String> {
    opening_click_through(
        ignore,
        apply_click_through(window, ignore),
        cfg!(target_os = "linux"),
    )
}

/// Core "open or re-show" logic behind the `open_pet_window` command (the tray
/// reaches it through the renderer's `pet.toggle-window` command, which knows
/// the saved geometry). Idempotent: if the window already exists it is
/// ordered in front without activating Cognia, and its click-through state is
/// re-applied.
fn open_pet_window_claimed<R: Runtime>(
    app: &AppHandle<R>,
    opts: PetWindowOpts,
) -> Result<(), String> {
    // Read by the panel conversion below (macOS collection behavior) and by
    // the Windows full-screen watcher.
    macos_panel::set_sprite_over_fullscreen_state(opts.show_over_fullscreen);
    let saved = opts
        .x
        .zip(opts.y)
        .filter(|_| opts.position_space == Some(PetPositionSpace::Desktop));
    let (x, y) = resolve_sprite_position(
        saved,
        (opts.width, opts.height),
        &desktop_monitors(app),
        opts.top_inset,
    );
    if let Some(window) = app.get_webview_window("pet") {
        macos_panel::reapply_panel_placement_policy(&window, macos_panel::PetPanelRole::Sprite)?;
        place_sprite(&window, x, y, Some((opts.width, opts.height)))?;
        let click_through = configure_click_through(&window, opts.click_through)?;
        let generation = macos_panel::begin_panel_open(macos_panel::PetPanelRole::Sprite);
        if !sprite_can_reveal_on_reopen(
            SPRITE_FIRST_PAINT_DONE.load(Ordering::SeqCst),
            SPRITE_REVEAL_REQUESTED.load(Ordering::SeqCst),
        ) {
            // Still waiting for its very first frame: re-arm the reveal safety
            // net for the fresh generation (an earlier hide cancelled the old
            // generation's net) and wake any suspended loops (F53).
            arm_pet_reveal_fallback(app, generation);
            let _ = app.emit("pet://resume", serde_json::Value::Null);
            if macos_panel::panel_generation_is_current(
                macos_panel::PetPanelRole::Sprite,
                generation,
            ) {
                emit_pet_state(app, true, click_through);
            }
            return Ok(());
        }
        if let Err(error) = macos_panel::reveal_pet_panel(
            &window,
            macos_panel::PetPanelRole::Sprite,
            false,
            generation,
        ) {
            macos_panel::cancel_panel_reveal(macos_panel::PetPanelRole::Sprite);
            return Err(error);
        }
        if !macos_panel::panel_generation_is_current(macos_panel::PetPanelRole::Sprite, generation)
        {
            return Ok(());
        }
        SPRITE_FIRST_PAINT_DONE.store(true, Ordering::SeqCst);
        // The renderer paused its animation loops on `pet://suspend`; wake it.
        let _ = app.emit("pet://resume", serde_json::Value::Null);
        emit_pet_state(app, true, click_through);
        return Ok(());
    }

    let generation = macos_panel::begin_panel_open(macos_panel::PetPanelRole::Sprite);

    // The monitor work area and any persisted drag position are desktop
    // units, but `inner_size` (and `opts.width/height`) are LOGICAL. Resolve
    // placement entirely in desktop units — converting the logical overlay size
    // by the display's scale — then apply it with `place_sprite`, never the
    // builder's `.position()` (logical everywhere, so on a Windows display at
    // 150% it would land at 1/1.5 of the target).
    let window =
        tauri::WebviewWindowBuilder::new(app, "pet", tauri::WebviewUrl::App("pet-overlay".into()))
            .on_page_load(move |webview, payload| {
                if should_arm_pet_reveal(
                    webview.label(),
                    payload.event() == tauri::webview::PageLoadEvent::Finished,
                ) {
                    arm_pet_reveal_fallback(webview.app_handle(), generation);
                }
            })
            // Transparency comes ONLY from `transparent(true)` (Windows: DWM +
            // WebView2 composition; macOS: needs the `macos-private-api` feature,
            // enabled via `macOSPrivateApi`). Never call `.background_color(...)`
            // here: on Windows the window layer IGNORES the alpha channel (Tauri
            // v2 `WindowConfig.backgroundColor` docs), so any color — even one
            // with alpha 0 — forces an OPAQUE window and defeats transparency.
            // The page paints itself transparent via `data-pet-overlay` CSS.
            .transparent(true)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            // The sprite never takes focus: not when it is created, not when
            // it is revealed (tao shows a never-focused window with
            // SW_SHOWNOACTIVATE), and — via `WS_EX_NOACTIVATE` below — not when
            // it is clicked or dragged, so petting it never pulls the keyboard
            // away from whatever the user is typing in.
            .focused(false)
            .visible(false)
            .inner_size(opts.width, opts.height)
            .build()
            .map_err(|error| {
                macos_panel::cancel_panel_reveal(macos_panel::PetPanelRole::Sprite);
                error.to_string()
            })?;
    SPRITE_FIRST_PAINT_DONE.store(false, Ordering::SeqCst);
    SPRITE_REVEAL_REQUESTED.store(false, Ordering::SeqCst);

    // Configure the freshly built (still hidden) window. Any failure here
    // closes the window before propagating: a half-configured hidden window
    // must never survive, or the next `open` call blindly re-shows it with a
    // wrong position / click-through / panel state.
    let configure = || -> Result<Option<bool>, String> {
        // The app-wide menu bar (`menu.rs` `app.set_menu`) attaches to every newly
        // created window on Windows/Linux — including this frameless transparent
        // overlay, where it painted a File/Edit menubar strip while the pet was
        // focused or dragged. Detach it from this window only, before the first
        // reveal. No-op on macOS (the menu there is app-global, never per-window).
        let _ = window.remove_menu();

        // Windows: non-activating + tool window (no taskbar button, no
        // Alt-Tab entry). `skip_taskbar` alone only deletes the taskbar tab.
        #[cfg(target_os = "windows")]
        crate::window_utils::apply_windows_no_activate(&window)?;

        // macOS: reclass to a non-activating NSPanel so the pet floats over every
        // Space + full-screen apps and never steals the foreground app's focus.
        // No-op on Windows/Linux (the builder flags already suffice there). Runs
        // while the window is still hidden — converting a hidden window is fine.
        //
        // MUST run on the main thread: `to_panel` issues raw AppKit calls
        // (`-[NSPanel setFloatingPanel:]`) that trap (EXC_BREAKPOINT) off-main.
        // The helper waits for that AppKit task, so this open cannot report
        // success while the hidden window is still an ordinary NSWindow.
        macos_panel::configure_pet_panel(&window, macos_panel::PetPanelRole::Sprite)?;
        let click_through = configure_click_through(&window, opts.click_through)?;
        // AppKit's original NSWindow would clamp a negative top before the
        // sprite's transparent-headroom override is installed.
        place_sprite(&window, x, y, None)?;
        Ok(click_through)
    };
    let click_through = configure().inspect_err(|_| {
        macos_panel::cancel_panel_reveal(macos_panel::PetPanelRole::Sprite);
        let _ = macos_panel::detach_pet_panel(&window);
        let _ = window.close();
    })?;
    if !macos_panel::panel_generation_is_current(macos_panel::PetPanelRole::Sprite, generation) {
        // A close/destroy landed while the hidden webview was being built.
        // Destroy owns the intent, but it may have observed no Tauri label yet;
        // the stale builder must therefore clean up the window it just inserted.
        let _ = macos_panel::detach_pet_panel(&window);
        let _ = window.close();
        return Ok(());
    }

    // Native window events:
    //  - DPI changes, and a move that lands the window on another monitor
    //    (a drag, a throw, a wander, a display unplugged), nudge the renderer
    //    to re-read its work area immediately. The wander loop otherwise only
    //    re-reads on a landing, so a pet dragged to a second screen kept
    //    walking against the first screen's bounds.
    //  - A native close (Alt+F4 on Windows, a window manager's close on
    //    Linux) becomes the same hide the renderer's toggle performs. Letting
    //    it through destroyed the webview behind every owner's back: no
    //    `pet://state-changed` and a saved "open" intent that the next launch
    //    re-opened. Destroy raises its flag before it closes, so its own close
    //    still goes through.
    {
        let app_handle = app.clone();
        let last_monitor: Arc<Mutex<Option<MonitorKey>>> = Arc::new(Mutex::new(
            window
                .current_monitor()
                .ok()
                .flatten()
                .as_ref()
                .map(monitor_key),
        ));
        window.on_window_event(move |event| match event {
            tauri::WindowEvent::ScaleFactorChanged { .. } => {
                let _ = app_handle.emit("pet://work-area-changed", serde_json::Value::Null);
            }
            tauri::WindowEvent::Moved(_) => {
                // The card rides beside the figure while it is dragged or thrown.
                card::follow_figure(&app_handle);
                let Some(window) = app_handle.get_webview_window("pet") else {
                    return;
                };
                let key = window
                    .current_monitor()
                    .ok()
                    .flatten()
                    .as_ref()
                    .map(monitor_key);
                let changed = {
                    let mut last = last_monitor.lock().unwrap_or_else(|p| p.into_inner());
                    let changed = *last != key;
                    *last = key;
                    changed
                };
                if changed {
                    let _ = app_handle.emit("pet://work-area-changed", serde_json::Value::Null);
                }
            }
            tauri::WindowEvent::CloseRequested { api, .. }
                if !macos_panel::panel_is_destroying(macos_panel::PetPanelRole::Sprite) =>
            {
                api.prevent_close();
                if let Err(error) = close_pet_window_inner(&app_handle) {
                    log::warn!("pet: native close could not hide the window: {error}");
                }
            }
            _ => {}
        });
    }

    // Intentionally do NOT `show()` here. On Windows a `transparent(true)` window
    // shown before its WebView has committed a first paint renders an opaque
    // (black) rectangle until something forces a recomposite — the "invisible
    // until I click it" bug. The window is created `visible(false)`; the pet
    // overlay renderer reveals it after its first painted frame (see
    // `PetOverlayView`), exactly like the main window's `WindowShowInitializer`.
    // The re-show branch above reveals through the native panel owner because an
    // existing window has already painted, so it can never flash.

    if !macos_panel::panel_generation_is_current(macos_panel::PetPanelRole::Sprite, generation) {
        // A close/destroy landed after configuration while wiring listeners;
        // clean up the stale window and do not broadcast `open: true` (F53).
        let _ = macos_panel::detach_pet_panel(&window);
        let _ = window.close();
        return Ok(());
    }

    emit_pet_state(app, true, click_through);
    Ok(())
}

fn should_arm_pet_reveal(label: &str, document_finished: bool) -> bool {
    label == "pet" && document_finished
}

// Cold dev compilation is navigation time, not a missing renderer acknowledgement.
// Match the main window: start the paint grace only after document load finishes.
fn arm_pet_reveal_fallback<R: Runtime>(app: &AppHandle<R>, generation: u64) {
    // Safety net (mirrors the main window's net in `lib.rs`). The frontend
    // reveal (`lib/tauri/overlay-reveal.ts`) is best-effort and
    // error-swallowing — if it throws (JS crash, hung hydrate), the pet would
    // stay invisible forever with no way back except a manual re-toggle. Force
    // it visible after a grace period so a reveal failure can never strand an
    // alive-but-invisible pet.
    // Guarded twice: the generation token cancels the net when a close (or a
    // newer open) intervened during the grace period — `!is_visible` alone
    // can't distinguish "reveal never ran" from "user just hid it" — and the
    // reveal uses `orderFrontRegardless` (never `set_focus`) so a late
    // force-show can't yank focus from whatever the user is typing in.
    {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(8)).await;
            if !macos_panel::panel_generation_is_current(
                macos_panel::PetPanelRole::Sprite,
                generation,
            ) {
                return;
            }
            if let Some(window) = handle.get_webview_window("pet") {
                if !window.is_visible().unwrap_or(true) {
                    log::warn!(
                        "pet window still hidden 8s after document load; force-showing (renderer never signaled first paint)"
                    );
                    if macos_panel::reveal_pet_panel(
                        &window,
                        macos_panel::PetPanelRole::Sprite,
                        false,
                        generation,
                    )
                    .is_ok()
                    {
                        SPRITE_FIRST_PAINT_DONE.store(true, Ordering::SeqCst);
                    }
                }
            }
        });
    }
}

/// Claim the sprite lifecycle and open. When a builder, re-show or
/// asynchronous destroy currently owns the label, wait for it to become idle
/// (never two same-label builders) and report a timeout as an error.
///
/// The wait is awaited, not spawned: a queued open used to return `Ok` at
/// once, so the renderer persisted `desktopPet.enabled` for a window that
/// might never appear, and the next launch retried it forever.
async fn open_pet_window_inner<R: Runtime>(
    app: &AppHandle<R>,
    opts: PetWindowOpts,
) -> Result<(), String> {
    for _ in 0..LIFECYCLE_WAIT_STEPS {
        if let Some(_build_guard) =
            macos_panel::try_begin_panel_build(macos_panel::PetPanelRole::Sprite)
        {
            let mut generation = POSITION_GENERATION.lock().await;
            open_pet_window_claimed(app, opts)?;
            *generation = generation.wrapping_add(1);
            fullscreen::ensure_watcher(app);
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    Err("pet: timed out waiting for the window lifecycle to become idle".to_string())
}

/// Core "hide for toggle" logic behind the `close_pet_window` command.
/// Resets click-through to false first so a hidden window can never strand the
/// pointer; reopening is cheap so we hide rather than destroy.
fn close_pet_window_inner<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    // Invalidate any pending force-show safety net from a recent open — a
    // close inside the grace period must win over the net.
    macos_panel::cancel_panel_reveal(macos_panel::PetPanelRole::Sprite);
    // The person put the figure away: a full-screen hide no longer applies.
    fullscreen::reset();
    let click_through = if let Some(window) = app.get_webview_window("pet") {
        let click_through = configure_click_through(&window, false)?;
        window.hide().map_err(|e| e.to_string())?;
        click_through
    } else {
        None
    };
    // A hidden webview keeps burning CPU on its animation timers (Live2D
    // ticker / rAF walk loop) — tell the renderer to pause them.
    let _ = app.emit("pet://suspend", serde_json::Value::Null);
    emit_pet_state(app, false, click_through);
    Ok(())
}

/// True when the pet window exists (or is actively being built) and its latest
/// lifecycle is an open.
///
/// Deliberately not `is_visible`: a freshly built window stays hidden until
/// its renderer paints, and answering "closed" during that window made every
/// second caller (the boot reconcile, a double-pressed hotkey, or a cold-start
/// close/disable) miss the opening window (F53).
fn is_pet_window_open_inner<R: Runtime>(app: &AppHandle<R>) -> bool {
    pet_window_is_open(
        app.get_webview_window("pet").is_some(),
        macos_panel::panel_has_in_flight_builds(macos_panel::PetPanelRole::Sprite),
        macos_panel::panel_is_destroying(macos_panel::PetPanelRole::Sprite),
        macos_panel::panel_open_intent_is_set(macos_panel::PetPanelRole::Sprite),
    )
}

fn pet_window_is_open(
    window_exists: bool,
    in_flight_build: bool,
    destroying: bool,
    open_intent: bool,
) -> bool {
    (window_exists || in_flight_build) && !destroying && open_intent
}

fn active_sprite<R: Runtime>(app: &AppHandle<R>) -> Option<tauri::WebviewWindow<R>> {
    let role = macos_panel::PetPanelRole::Sprite;
    app.get_webview_window("pet").filter(|_| {
        macos_panel::panel_open_intent_is_set(role) && !macos_panel::panel_is_destroying(role)
    })
}

/// Open the desktop pet window, or order it in front if it already exists.
#[tauri::command]
pub async fn open_pet_window(app: AppHandle, opts: PetWindowOpts) -> Result<(), String> {
    open_pet_window_inner(&app, opts).await
}

/// Reveal the sprite window once its renderer has painted its first frame.
/// Always targets the `"pet"` window, so a renderer can never raise another
/// application window through this command.
#[tauri::command]
pub async fn reveal_pet_window(
    app: AppHandle,
    _caller: Webview,
    focus: bool,
) -> Result<(), String> {
    let role = macos_panel::PetPanelRole::Sprite;
    let window = app
        .get_webview_window("pet")
        .ok_or_else(|| "pet overlay window no longer exists".to_string())?;
    let generation = macos_panel::current_panel_generation(role);
    // Record that the sprite renderer reached its mount-time reveal even if an
    // earlier hide cancelled this generation, so a later reopen reveals
    // directly instead of waiting forever (F53).
    SPRITE_REVEAL_REQUESTED.store(true, Ordering::SeqCst);
    // Every platform reveals through here (the generation check is what lets
    // a close that landed between the open and the renderer's first frame win
    // over the reveal), so this is also where the first paint is recorded.
    macos_panel::reveal_pet_panel(&window, role, focus, generation)?;
    if macos_panel::panel_generation_is_current(role, generation) {
        SPRITE_FIRST_PAINT_DONE.store(true, Ordering::SeqCst);
    }
    Ok(())
}

/// Hide the desktop pet window (toggle semantics — reopen is cheap).
#[tauri::command]
pub async fn close_pet_window(app: AppHandle) -> Result<(), String> {
    close_pet_window_inner(&app)
}

async fn wait_for_window_removed<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    role: macos_panel::PetPanelRole,
) -> Result<(), String> {
    for _ in 0..LIFECYCLE_WAIT_STEPS {
        // Check the guarded build count first. While destroy owns the role no
        // new builder can start, so once this reaches zero the following label
        // lookup cannot miss a not-yet-inserted pre-destroy builder.
        if !macos_panel::panel_has_in_flight_builds(role) && app.get_webview_window(label).is_none()
        {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    Err(format!(
        "timed out waiting for window '{label}' to be destroyed"
    ))
}

/// Fully destroy the sprite window and wait until Tauri has removed its label.
/// `WebviewWindow::close()` only queues a close event; returning before
/// removal lets an immediate reopen retrieve a window that is already doomed
/// to close.
async fn destroy_pet_window_inner<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    macos_panel::begin_panel_destroy(macos_panel::PetPanelRole::Sprite);

    let sprite_result = (|| -> Result<(), String> {
        if let Some(window) = app.get_webview_window("pet") {
            // Reset click-through first so a future window can never inherit a
            // pointer-trapping state through a recreated label.
            let _ = window.set_ignore_cursor_events(false);
            macos_panel::detach_pet_panel(&window)?;
            window.close().map_err(|e| e.to_string())?;
        }
        Ok(())
    })();

    let sprite_result = match sprite_result {
        Ok(()) => wait_for_window_removed(app, "pet", macos_panel::PetPanelRole::Sprite).await,
        Err(error) => Err(error),
    };

    // Only a successful wait proves both invariants: no Tauri label remains
    // and every builder that started before destroy has finished its stale
    // cleanup. On failure keep the gate raised rather than reuse a doomed label.
    if sprite_result.is_ok() {
        let _ = macos_panel::finish_panel_destroy(macos_panel::PetPanelRole::Sprite);
    }
    SPRITE_FIRST_PAINT_DONE.store(false, Ordering::SeqCst);
    SPRITE_REVEAL_REQUESTED.store(false, Ordering::SeqCst);
    fullscreen::reset();
    emit_pet_state(app, false, None);
    sprite_result
}

/// Fully destroy the pet window — used by the settings "disable" path so the
/// overlay is gone (not merely hidden) until re-enabled.
#[tauri::command]
pub async fn destroy_pet_window(app: AppHandle) -> Result<(), String> {
    destroy_pet_window_inner(&app).await
}

pub(crate) fn recover_pet_click_through<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<CursorEventConfirmation>, String> {
    app.get_webview_window("pet")
        .map(|window| apply_click_through(&window, false))
        .transpose()
}

/// Toggle click-through (cursor event ignoring) on the pet window.
#[tauri::command]
pub async fn pet_window_set_ignore_cursor_events(
    app: AppHandle,
    ignore: bool,
) -> Result<bool, String> {
    let window = app
        .get_webview_window("pet")
        .ok_or("pet: window is unavailable")?;
    let confirmed = apply_click_through(&window, ignore)? == CursorEventConfirmation::Confirmed;
    emit_pet_state(
        &app,
        is_pet_window_open_inner(&app),
        confirmed.then_some(ignore),
    );
    Ok(confirmed)
}

/// Move from a sampled placement, or start a new placement at home.
#[tauri::command]
pub async fn pet_window_set_position(
    app: AppHandle,
    x: Option<f64>,
    y: Option<f64>,
    home: Option<PetWindowHome>,
    position_generation: Option<u32>,
) -> Result<(), String> {
    let mut generation = POSITION_GENERATION.lock().await;
    let window = active_sprite(&app).ok_or("pet: window is unavailable")?;
    let reset = home.is_some();
    let (x, y) = match (x, y, home) {
        (Some(x), Some(y), None) if x.is_finite() && y.is_finite() => rounded((x, y)),
        (None, None, Some(home)) => home.position(&desktop_monitors(&app))?,
        _ => return Err("pet: expected a finite position or home geometry".into()),
    };
    begin_position_change(&mut generation, position_generation, reset)?;
    if reset {
        app.emit("pet://position-reset", *generation)
            .map_err(|error| error.to_string())?;
    }
    place_sprite(&window, x, y, None)?;
    #[cfg(target_os = "linux")]
    configured_sprite_frame(&window, x, y, None).await?;
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct PetPreviousFrame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl PetPreviousFrame {
    fn resize(
        &self,
        logical: (f64, f64),
        top_inset: f64,
        monitors: &[DesktopMonitor],
    ) -> Result<PetWindowPosition, String> {
        if self.width <= 0.0 || self.height <= 0.0 {
            return Err("pet: invalid saved window size".into());
        }
        let (area, scale) = sprite_work_area(
            Some((self.x, self.y)),
            (self.width, self.height),
            monitors,
            content_top_inset(top_inset, self.height),
        );
        let frame = DesktopRect {
            x: self.x.round() as i32,
            y: self.y.round() as i32,
            width: (self.width * scale).round() as i32,
            height: (self.height * scale).round() as i32,
        };
        let (x, y) = resize_position(frame, logical, area, scale, top_inset);
        Ok(PetWindowPosition { x, y })
    }
}

/// Resize the pet window to a new logical size, keeping its bottom-center
/// where it stood (the pet's feet stay put) and its content inside the work
/// area of the monitor it is on. Transparent headroom may extend above it.
///
/// This is how a size change reaches an open overlay. The only other resize
/// path is the re-show branch of `open_pet_window`, which also reveals the
/// window and restarts its animation loops, so the Settings size slider used
/// to do nothing until the pet was hidden and shown again. Never reveals.
#[tauri::command]
pub async fn pet_window_set_size(
    app: AppHandle,
    width: f64,
    height: f64,
    top_inset: Option<f64>,
    previous: Option<PetPreviousFrame>,
) -> Result<Option<PetWindowPosition>, String> {
    if !(width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0) {
        return Err(format!("pet: invalid window size {width}x{height}"));
    }
    let top_inset = top_inset.unwrap_or(0.0);
    let mut generation = POSITION_GENERATION.lock().await;
    let Some(window) = app.get_webview_window("pet") else {
        return previous
            .map(|frame| frame.resize((width, height), top_inset, &desktop_monitors(&app)))
            .transpose();
    };
    let frame = window_frame(&window)?;
    let content_scale = desktop_space::window_content_scale(
        window.scale_factor().map_err(|e| e.to_string())?,
        desktop_space::DESKTOP_UNITS_ARE_POINTS,
    );
    let (x, y) = resolve_resize_position(
        frame,
        (width, height),
        top_inset,
        content_scale,
        &desktop_monitors(&app),
    );
    place_sprite(&window, x, y, Some((width, height)))?;
    *generation = generation.wrapping_add(1);
    #[cfg(target_os = "linux")]
    let applied = configured_sprite_frame(&window, x, y, Some((width, height))).await?;
    #[cfg(not(target_os = "linux"))]
    let applied = window_frame(&window)?;
    card::follow_figure(&app);
    Ok(Some(PetWindowPosition {
        x: applied.x,
        y: applied.y,
    }))
}

/// Whether the figure stays over full-screen apps, applied live: macOS
/// re-applies the panel's collection behavior, Windows's watcher reads the
/// new rule on its next reading (and brings back a figure it hid). Linux has
/// no full-screen detection, so nothing changes there.
#[tauri::command]
pub async fn pet_window_set_show_over_fullscreen(app: AppHandle, show: bool) -> Result<(), String> {
    macos_panel::set_sprite_over_fullscreen_state(show);
    match app.get_webview_window("pet") {
        Some(window) => {
            macos_panel::reapply_panel_placement_policy(&window, macos_panel::PetPanelRole::Sprite)
        }
        None => Ok(()),
    }
}

fn resolve_resize_position(
    frame: DesktopRect,
    logical: (f64, f64),
    top_inset: f64,
    old_content_scale: f64,
    monitors: &[DesktopMonitor],
) -> (i32, i32) {
    let content = content_frame(frame, top_inset * old_content_scale);
    let (area, scale) = work_area_for(Some(content), monitors);
    resize_position(frame, logical, area, scale, top_inset)
}

/// The top-left (desktop units) after resizing the window in `frame` (desktop
/// units) to `logical`: bottom-center kept, then clamped into `area`. Pure.
fn resize_position(
    frame: DesktopRect,
    logical: (f64, f64),
    area: (f64, f64, f64, f64),
    content_scale: f64,
    top_inset: f64,
) -> (i32, i32) {
    let new_size = desktop_overlay_size(logical, content_scale);
    let anchored = resize_anchored_bottom_center(
        (f64::from(frame.x), f64::from(frame.y)),
        (f64::from(frame.width), f64::from(frame.height)),
        new_size,
    );
    rounded(resolve_content_position(
        Some(anchored),
        area,
        new_size,
        top_inset * content_scale,
    ))
}

/// Named position DTO — a bare Rust tuple would serialize as a JSON array,
/// which the TS wrapper (typed `{ x, y }`) silently read as `undefined`s and
/// broke overlay dragging. Keep this a struct.
#[derive(Debug, Clone, Serialize)]
pub struct PetWindowPosition {
    pub x: i32,
    pub y: i32,
}

/// Global cursor position, in desktop units, used only by the local pet
/// WebView for gaze. The command returns coordinates and performs no
/// persistence, telemetry, or I/O.
fn pet_cursor_position(
    cursor: (f64, f64),
    primary_scale: f64,
    units_are_points: bool,
) -> PetWindowPosition {
    let (x, y) = desktop_space::cursor_point(cursor, primary_scale, units_are_points);
    PetWindowPosition { x, y }
}

#[tauri::command]
pub async fn pet_window_get_cursor_position(app: AppHandle) -> Result<PetWindowPosition, String> {
    let pos = app.cursor_position().map_err(|e| e.to_string())?;
    let primary_scale = app
        .primary_monitor()
        .ok()
        .flatten()
        .map_or(1.0, |monitor| monitor.scale_factor());
    Ok(pet_cursor_position(
        (pos.x, pos.y),
        primary_scale,
        desktop_space::DESKTOP_UNITS_ARE_POINTS,
    ))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetPositionSample {
    pub x: i32,
    pub y: i32,
    pub position_generation: u32,
}

/// A hidden window has no active gesture. Sample an open window's origin
/// and generation together so a reset cannot renew an old drag.
#[tauri::command]
pub async fn pet_window_get_position(app: AppHandle) -> Result<Option<PetPositionSample>, String> {
    let generation = POSITION_GENERATION.lock().await;
    match active_sprite(&app) {
        Some(window) => {
            let frame = window_frame(&window)?;
            Ok(Some(PetPositionSample {
                x: frame.x,
                y: frame.y,
                position_generation: *generation,
            }))
        }
        None => Ok(None),
    }
}

/// Whether the current lifecycle intends the figure to be open.
#[tauri::command]
pub async fn is_pet_window_open(app: AppHandle) -> bool {
    is_pet_window_open_inner(&app)
}

/// Work area of one monitor in desktop units (taskbar excluded), plus desktop
/// units per logical px there so the renderer can convert logical window
/// sizes and CSS-pixel pointer deltas. Mirrors the TS `PetWorkArea` in
/// `lib/tauri/pet-window.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetWorkArea {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// Desktop units per logical (CSS) px: 1 where desktop units are points
    /// (macOS), the display's scale factor elsewhere.
    pub scale_factor: f64,
}

/// The work area of the display holding `frame` (the pet window, desktop
/// units), else the primary display; `None` with no display (headless). Pure
/// so the multi-display pick is unit-tested without a window.
fn work_area_dto(frame: Option<DesktopRect>, monitors: &[DesktopMonitor]) -> Option<PetWorkArea> {
    let monitor = match frame {
        Some(frame) => desktop_space::monitor_for(frame, monitors),
        None => monitors.first(),
    }?;
    Some(PetWorkArea {
        x: f64::from(monitor.work.x),
        y: f64::from(monitor.work.y),
        width: f64::from(monitor.work.width),
        height: f64::from(monitor.work.height),
        scale_factor: monitor.content_scale,
    })
}

/// Work area of the monitor the pet window currently sits on (falls back to
/// the primary monitor, then `None` when neither resolves — headless).
#[tauri::command]
pub async fn pet_window_get_work_area(
    app: AppHandle,
    top_inset: Option<f64>,
) -> Result<Option<PetWorkArea>, String> {
    let frame = app.get_webview_window("pet").and_then(|window| {
        let frame = window_frame(&window).ok()?;
        let scale = desktop_space::window_content_scale(
            window.scale_factor().ok()?,
            desktop_space::DESKTOP_UNITS_ARE_POINTS,
        );
        Some(content_frame(frame, top_inset.unwrap_or(0.0) * scale))
    });
    Ok(work_area_dto(frame, &desktop_monitors(&app)))
}

/// Surface the main window (used by the overlay's "show main window" menu
/// item). Reuses the shared bring-to-front helper.
#[tauri::command]
pub async fn show_main_window(app: AppHandle, checked: Option<bool>) -> Result<(), String> {
    if checked == Some(true) {
        let window = app
            .get_webview_window("main")
            .ok_or("main window is unavailable")?;
        window.show().map_err(|error| error.to_string())?;
        window.unminimize().map_err(|error| error.to_string())?;
        return window.set_focus().map_err(|error| error.to_string());
    }
    crate::window_utils::bring_main_window_to_front(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pet_open_state_tracks_lifecycle_instead_of_first_paint_visibility() {
        assert!(pet_window_is_open(true, false, false, true));
        // Cold-start open with an in-flight build counts as open so concurrent
        // hides or disables cancel it instead of missing the building window (F53).
        assert!(pet_window_is_open(false, true, false, true));
        assert!(pet_window_is_open(true, true, false, true));
        for (exists, in_flight, destroying, intent) in [
            (false, false, false, false),
            (false, false, false, true),
            (false, true, false, false),
            (false, true, true, true),
            (false, false, true, false),
            (false, false, true, true),
            (true, false, false, false),
            (true, false, true, false),
            (true, false, true, true),
            (true, true, false, false),
            (true, true, true, true),
        ] {
            assert!(!pet_window_is_open(exists, in_flight, destroying, intent));
        }
    }

    #[test]
    fn sprite_reopen_reveals_once_first_paint_or_reveal_request_ran() {
        assert!(!sprite_can_reveal_on_reopen(false, false));
        assert!(sprite_can_reveal_on_reopen(true, false));
        assert!(sprite_can_reveal_on_reopen(false, true));
        assert!(sprite_can_reveal_on_reopen(true, true));
    }

    #[test]
    fn reveal_grace_starts_after_the_pet_document_finishes_loading() {
        assert!(!should_arm_pet_reveal("pet", false));
        assert!(!should_arm_pet_reveal("main", true));
        assert!(should_arm_pet_reveal("pet", true));
    }

    const WORK_AREA: (f64, f64, f64, f64) = (0.0, 0.0, 1920.0, 1080.0);
    const WIN: (f64, f64) = (280.0, 320.0);

    fn drect(x: i32, y: i32, width: i32, height: i32) -> DesktopRect {
        DesktopRect {
            x,
            y,
            width,
            height,
        }
    }

    /// A 1512×982pt Retina laptop (scale 2, primary) and a 2560×1440pt 1x
    /// display to its right, as tao reports them on macOS.
    fn mac_pair() -> Vec<DesktopMonitor> {
        vec![
            DesktopMonitor::from_tao(drect(0, 0, 3024, 1964), drect(0, 50, 3024, 1914), 2.0, true),
            DesktopMonitor::from_tao(
                drect(1512, 0, 2560, 1440),
                drect(1512, 25, 2560, 1415),
                1.0,
                true,
            ),
        ]
    }

    /// A 150% laptop (primary) and a 1x display to its right, as tao reports
    /// them on Windows: already physical pixels.
    fn windows_pair() -> Vec<DesktopMonitor> {
        vec![
            DesktopMonitor::from_tao(drect(0, 0, 2880, 1800), drect(0, 0, 2880, 1728), 1.5, false),
            DesktopMonitor::from_tao(
                drect(2880, 0, 1920, 1080),
                drect(2880, 0, 1920, 1040),
                1.0,
                false,
            ),
        ]
    }

    #[test]
    fn desktop_overlay_size_scales_logical_by_content_scale() {
        // Points (macOS, any display) and 1x pixels: the logical size.
        assert_eq!(desktop_overlay_size((280.0, 320.0), 1.0), (280.0, 320.0));
        // A 2x pixel display: the placement math must see the doubled size, or
        // the bottom-right fallback under-reserves and the window lands
        // partly off-screen.
        assert_eq!(desktop_overlay_size((280.0, 320.0), 2.0), (560.0, 640.0));
    }

    #[test]
    fn a_top_edge_pet_reopens_without_clamping_its_transparent_headroom() {
        assert_eq!(
            resolve_sprite_position(Some((500.0, -80.0)), (224.0, 288.0), &mac_pair(), 160.0),
            (500, -80)
        );
        assert_eq!(
            resolve_sprite_position(Some((500.0, -300.0)), (224.0, 288.0), &mac_pair(), 160.0),
            (500, 25 - 160)
        );
        assert_eq!(
            resolve_sprite_position(Some((500.0, 900.0)), (224.0, 288.0), &mac_pair(), 160.0),
            (500, 25 + 957 - 288)
        );
    }

    #[test]
    fn content_bounds_scale_headroom_on_pixel_displays() {
        assert_eq!(
            resolve_sprite_position(
                Some((500.0, -200.0)),
                (224.0, 288.0),
                &windows_pair(),
                160.0
            ),
            (500, -200)
        );
        assert_eq!(
            resolve_sprite_position(
                Some((500.0, -400.0)),
                (224.0, 288.0),
                &windows_pair(),
                160.0
            ),
            (500, -240)
        );
    }

    #[test]
    fn content_bounds_preserve_corner_fallback_and_reject_invalid_insets() {
        assert_eq!(
            resolve_sprite_position(None, WIN, &mac_pair(), 160.0),
            resolve_sprite_position(None, WIN, &mac_pair(), 0.0)
        );
        for inset in [-1.0, f64::NAN, f64::INFINITY, 288.0, 999.0] {
            assert_eq!(
                resolve_content_position(
                    Some((500.0, -80.0)),
                    (0.0, 25.0, 1512.0, 957.0),
                    (224.0, 288.0),
                    inset
                ),
                (500.0, 25.0)
            );
        }
    }

    #[test]
    fn a_reset_invalidates_native_frames_from_a_throw_even_before_the_webview_hears_it() {
        let mut generation = 7;
        assert!(begin_position_change(&mut generation, None, false).is_err());
        assert!(begin_position_change(&mut generation, Some(7), false).is_ok());
        assert!(begin_position_change(&mut generation, None, true).is_ok());
        assert_eq!(generation, 8);
        assert!(begin_position_change(&mut generation, Some(7), false).is_err());
        assert!(begin_position_change(&mut generation, Some(8), false).is_ok());
    }

    #[test]
    fn placement_waits_for_the_configured_origin_and_size() {
        tauri::async_runtime::block_on(async {
            let mut reads = 0;
            let frame = await_configured_frame(
                || {
                    reads += 1;
                    Ok(match reads {
                        1 => drect(500, 420, 224, 288),
                        2 => drect(436, 292, 224, 288),
                        _ => drect(436, 292, 352, 416),
                    })
                },
                (436, 292),
                Some((352, 416)),
            )
            .await
            .unwrap();
            assert_eq!(reads, 3);
            assert_eq!(
                (frame.x, frame.y, frame.width, frame.height),
                (436, 292, 352, 416)
            );
            let refused =
                await_configured_frame(|| Ok(drect(500, 420, 224, 288)), (800, 500), None).await;
            assert!(refused.is_err());
        });
    }

    #[test]
    fn destroyed_overlay_keeps_the_saved_foot_anchor_at_the_original_display_scale() {
        let previous = PetPreviousFrame {
            x: 500.0,
            y: 420.0,
            width: 224.0,
            height: 288.0,
        };
        let resized = previous.resize((352.0, 416.0), 160.0, &mac_pair()).unwrap();
        assert_eq!((resized.x, resized.y), (436, 292));
        let monitors = [
            DesktopMonitor::from_tao(drect(0, 0, 1920, 1080), drect(0, 0, 1920, 1080), 1.0, false),
            DesktopMonitor::from_tao(
                drect(-3840, 0, 3840, 2160),
                drect(-3840, 0, 3840, 2160),
                2.0,
                false,
            ),
        ];
        let previous = PetPreviousFrame {
            x: -1600.0,
            ..previous
        };
        let resized = previous.resize((352.0, 416.0), 160.0, &monitors).unwrap();
        assert_eq!((resized.x, resized.y), (-1728, 164));
    }

    #[test]
    fn resize_preserves_a_pet_parked_near_the_screen_top() {
        assert_eq!(
            resize_position(
                drect(500, -80, 224, 288),
                (192.0, 256.0),
                (0.0, 25.0, 1512.0, 957.0),
                1.0,
                160.0
            ),
            (516, -48)
        );
    }

    #[test]
    fn stacked_displays_follow_the_content_on_resize_and_work_area_reads() {
        let monitors = vec![
            DesktopMonitor::from_tao(drect(0, 0, 1512, 982), drect(0, 25, 1512, 957), 1.0, true),
            DesktopMonitor::from_tao(
                drect(0, 982, 1512, 982),
                drect(0, 982, 1512, 982),
                1.0,
                true,
            ),
        ];
        let frame = drect(500, 830, 224, 288);
        assert_eq!(
            resolve_resize_position(frame, (192.0, 256.0), 160.0, 1.0, &monitors),
            (516, 862)
        );
        let area = work_area_dto(Some(content_frame(frame, 160.0)), &monitors).unwrap();
        assert_eq!(area.y, 982.0);
        assert_eq!(area.height, 982.0);
    }

    #[test]
    fn stacked_pixel_displays_scale_content_before_selecting_the_monitor() {
        let monitors = vec![
            DesktopMonitor::from_tao(drect(0, 0, 2880, 1800), drect(0, 0, 2880, 1800), 1.5, false),
            DesktopMonitor::from_tao(
                drect(0, 1800, 2880, 1800),
                drect(0, 1800, 2880, 1800),
                1.5,
                false,
            ),
        ];
        assert_eq!(
            resolve_sprite_position(Some((500.0, 1560.0)), (224.0, 288.0), &monitors, 160.0),
            (500, 1560)
        );
        assert_eq!(
            resolve_resize_position(
                drect(500, 1560, 336, 432),
                (192.0, 256.0),
                160.0,
                1.5,
                &monitors
            ),
            (524, 1608)
        );
    }

    #[test]
    fn cold_open_converts_the_panel_before_placing_it() {
        let source = include_str!("mod.rs")
            .split("#[cfg(test)]\nmod tests")
            .next()
            .unwrap();
        let configure = source.split("let configure = ||").nth(1).unwrap();
        assert!(
            configure.find("macos_panel::configure_pet_panel(").unwrap()
                < configure.find("place_sprite(&window, x, y, None)").unwrap()
        );
    }

    #[test]
    fn retina_unsaved_fallback_stays_on_screen() {
        // Regression: a 280x320 overlay with nothing saved lands fully on the
        // primary Retina display's bottom-right corner, in points — not at
        // twice the spot (off-screen), and above the dock's work-area edge.
        let (x, y) = resolve_sprite_position(None, WIN, &mac_pair(), 0.0);
        assert_eq!(x, 1512 - 280 - EDGE_MARGIN as i32);
        assert_eq!(y, 25 + 957 - 320 - EDGE_MARGIN as i32);
    }

    #[test]
    fn a_pet_saved_on_the_1x_external_display_reopens_there() {
        // In tao's numbers this spot is also inside the Retina laptop's
        // (0, 0, 3024, 1964) rect, which is where the old lookup clamped it.
        assert_eq!(
            resolve_sprite_position(Some((2400.0, 700.0)), (224.0, 288.0), &mac_pair(), 0.0),
            (2400, 700)
        );
        // Past the external display's bottom edge: clamped into ITS work area.
        assert_eq!(
            resolve_sprite_position(Some((2400.0, 1400.0)), (224.0, 288.0), &mac_pair(), 0.0),
            (2400, 25 + 1415 - 288)
        );
    }

    #[test]
    fn a_pet_saved_on_the_retina_laptop_reopens_at_its_points() {
        assert_eq!(
            resolve_sprite_position(Some((600.0, 500.0)), (224.0, 288.0), &mac_pair(), 0.0),
            (600, 500)
        );
        // Low on the laptop: clamped to the work area above the dock, in
        // points (the work area ends at 982pt, not tao's 1964).
        assert_eq!(
            resolve_sprite_position(Some((600.0, 900.0)), (224.0, 288.0), &mac_pair(), 0.0),
            (600, 25 + 957 - 288)
        );
    }

    #[test]
    fn pixel_platforms_reserve_the_scaled_window_on_its_display() {
        // Nothing saved: the 150% primary's corner, the window 1.5x its
        // logical size.
        assert_eq!(
            resolve_sprite_position(None, WIN, &windows_pair(), 0.0),
            (
                2880 - 420 - EDGE_MARGIN as i32,
                1728 - 480 - EDGE_MARGIN as i32
            )
        );
        // Saved on the 1x display: unscaled there.
        assert_eq!(
            resolve_sprite_position(Some((4700.0, 900.0)), WIN, &windows_pair(), 0.0),
            (4800 - 280, 1040 - 320)
        );
    }

    #[test]
    fn no_reported_display_falls_back_to_a_plain_1080p_area() {
        assert_eq!(
            resolve_sprite_position(None, WIN, &[], 0.0),
            (
                1920 - 280 - EDGE_MARGIN as i32,
                1080 - 320 - EDGE_MARGIN as i32
            )
        );
    }

    #[test]
    fn fallback_to_bottom_right_when_unsaved() {
        let (x, y) = resolve_initial_position(None, WORK_AREA, WIN);
        assert_eq!(x, 1920.0 - 280.0 - EDGE_MARGIN);
        assert_eq!(y, 1080.0 - 320.0 - EDGE_MARGIN);
    }

    #[test]
    fn saved_position_inside_area_passes_through() {
        let (x, y) = resolve_initial_position(Some((500.0, 400.0)), WORK_AREA, WIN);
        assert_eq!((x, y), (500.0, 400.0));
    }

    #[test]
    fn clamps_from_right_edge() {
        // Saved X pushes the window past the right edge.
        let (x, _) = resolve_initial_position(Some((1900.0, 400.0)), WORK_AREA, WIN);
        assert_eq!(x, 1920.0 - 280.0);
    }

    #[test]
    fn clamps_from_bottom_edge() {
        let (_, y) = resolve_initial_position(Some((500.0, 1050.0)), WORK_AREA, WIN);
        assert_eq!(y, 1080.0 - 320.0);
    }

    #[test]
    fn clamps_from_left_edge() {
        let (x, _) = resolve_initial_position(Some((-100.0, 400.0)), WORK_AREA, WIN);
        assert_eq!(x, 0.0);
    }

    #[test]
    fn clamps_from_top_edge() {
        let (_, y) = resolve_initial_position(Some((500.0, -50.0)), WORK_AREA, WIN);
        assert_eq!(y, 0.0);
    }

    #[test]
    fn respects_work_area_origin_offset() {
        // Multi-monitor / taskbar offset: work area does not start at 0,0.
        let area = (100.0, 50.0, 1000.0, 800.0);
        let (x, y) = resolve_initial_position(None, area, WIN);
        assert_eq!(x, 100.0 + 1000.0 - 280.0 - EDGE_MARGIN);
        assert_eq!(y, 50.0 + 800.0 - 320.0 - EDGE_MARGIN);
    }

    #[test]
    fn fully_offscreen_saved_falls_back_to_clamped_corner() {
        // A saved position far off the right/bottom is clamped to the
        // bottom-right corner (window fully visible), not the margin fallback.
        let (x, y) = resolve_initial_position(Some((9999.0, 9999.0)), WORK_AREA, WIN);
        assert_eq!(x, 1920.0 - 280.0);
        assert_eq!(y, 1080.0 - 320.0);
    }

    #[test]
    fn oversized_window_pins_to_area_origin() {
        // Window larger than the work area: max becomes the origin, so it
        // pins top-left instead of producing a negative coordinate.
        let area = (0.0, 0.0, 200.0, 200.0);
        let (x, y) = resolve_initial_position(Some((50.0, 50.0)), area, WIN);
        assert_eq!((x, y), (0.0, 0.0));
    }

    #[test]
    fn resize_keeps_the_bottom_center_fixed() {
        // Growing 224x288 -> 288x352 keeps the feet on the same spot.
        let (x, y) = resize_anchored_bottom_center((1000.0, 700.0), (224.0, 288.0), (288.0, 352.0));
        assert_eq!((x, y), (968.0, 636.0));
        assert_eq!(x + 288.0 / 2.0, 1000.0 + 224.0 / 2.0);
        assert_eq!(y + 352.0, 700.0 + 288.0);
        // Shrinking moves the top-left the other way.
        let (x, y) = resize_anchored_bottom_center((968.0, 636.0), (288.0, 352.0), (224.0, 288.0));
        assert_eq!((x, y), (1000.0, 700.0));
    }

    #[test]
    fn resize_near_the_edge_is_clamped_back_into_the_work_area() {
        // A pet resting on the bottom-right corner grows: the anchored spot
        // would push it past both edges, the clamp pulls it fully back in.
        let anchored = resize_anchored_bottom_center(
            (1920.0 - 224.0, 1080.0 - 288.0),
            (224.0, 288.0),
            (448.0, 576.0),
        );
        let (x, y) = resolve_initial_position(Some(anchored), WORK_AREA, (448.0, 576.0));
        assert!(x + 448.0 <= 1920.0);
        assert_eq!(y + 576.0, 1080.0);
    }

    #[test]
    fn resizing_on_the_1x_external_display_keeps_the_feet_in_points() {
        // A 224x288pt pet standing at (2400, 700)pt on the external display
        // grows to 288x352: feet stay put, nothing is doubled.
        let frame = drect(2400, 700, 224, 288);
        let (area, scale) = work_area_for(Some(frame), &mac_pair());
        assert_eq!(scale, 1.0);
        assert_eq!(
            resize_position(frame, (288.0, 352.0), area, scale, 0.0),
            (2368, 636)
        );
    }

    #[test]
    fn resizing_on_a_scaled_pixel_display_grows_by_its_scale() {
        // 150%: 224x288 logical is 336x432 physical; growing to 288x352
        // logical (432x528) keeps the bottom-center.
        let frame = drect(1000, 700, 336, 432);
        let (area, scale) = work_area_for(Some(frame), &windows_pair());
        assert_eq!(scale, 1.5);
        assert_eq!(
            resize_position(frame, (288.0, 352.0), area, scale, 0.0),
            (952, 604)
        );
    }

    #[test]
    fn position_serializes_as_named_object_not_tuple() {
        // Regression: a tuple here became a JSON array and broke the `{x, y}`
        // contract of the TS wrapper (drag read undefined coordinates).
        let json = serde_json::to_value(PetWindowPosition { x: 120, y: -45 }).unwrap();
        assert_eq!(json["x"], 120);
        assert_eq!(json["y"], -45);
        assert!(json.as_object().is_some());
    }

    #[test]
    fn position_sample_carries_the_reset_generation_with_the_origin() {
        let sample = PetPositionSample {
            x: 120,
            y: -45,
            position_generation: 7,
        };
        assert_eq!(
            serde_json::to_value(&sample).unwrap(),
            serde_json::json!({"x":120,"y":-45,"positionGeneration":7})
        );
        let mut generation = sample.position_generation;
        begin_position_change(&mut generation, None, true).unwrap();
        assert!(
            begin_position_change(&mut generation, Some(sample.position_generation), false)
                .is_err()
        );
    }

    #[test]
    fn cursor_position_rounds_native_coordinates_into_the_wire_dto() {
        let position = pet_cursor_position((120.6, -45.4), 1.0, false);
        assert_eq!(position.x, 121);
        assert_eq!(position.y, -45);
        // macOS: tao's cursor is points times the PRIMARY display's scale, even
        // over the 1x external display; the DTO carries the points.
        let position = pet_cursor_position((6000.0, 1400.0), 2.0, true);
        assert_eq!((position.x, position.y), (3000, 700));
    }

    #[test]
    fn work_area_dto_maps_raw_monitor_numbers() {
        let monitors = [DesktopMonitor::from_tao(
            drect(-1920, 0, 1920, 1080),
            drect(-1920, 50, 1920, 1040),
            1.5,
            false,
        )];
        let dto = work_area_dto(None, &monitors).unwrap();
        assert_eq!(dto.x, -1920.0);
        assert_eq!(dto.y, 50.0);
        assert_eq!(dto.width, 1920.0);
        assert_eq!(dto.height, 1040.0);
        assert_eq!(dto.scale_factor, 1.5);
        assert!(work_area_dto(None, &[]).is_none());
    }

    #[test]
    fn work_area_follows_the_pet_across_a_retina_and_a_1x_display() {
        let monitors = mac_pair();
        // On the external display: its work area, and CSS px are points.
        let dto = work_area_dto(Some(drect(2400, 700, 224, 288)), &monitors).unwrap();
        assert_eq!(
            (dto.x, dto.y, dto.width, dto.height, dto.scale_factor),
            (1512.0, 25.0, 2560.0, 1415.0, 1.0)
        );
        // On the Retina laptop: tao's (0, 50, 3024, 1914) in points, and
        // still one point per CSS px.
        let dto = work_area_dto(Some(drect(600, 500, 224, 288)), &monitors).unwrap();
        assert_eq!(
            (dto.x, dto.y, dto.width, dto.height, dto.scale_factor),
            (0.0, 25.0, 1512.0, 957.0, 1.0)
        );
        // No pet window: the primary display.
        assert_eq!(work_area_dto(None, &monitors).unwrap().width, 1512.0);
    }

    #[test]
    fn work_area_serializes_camel_case() {
        let monitors = [DesktopMonitor::from_tao(
            drect(0, 0, 2560, 1440),
            drect(0, 0, 2560, 1400),
            1.25,
            false,
        )];
        let dto = work_area_dto(None, &monitors).unwrap();
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["x"], 0.0);
        assert_eq!(json["width"], 2560.0);
        assert_eq!(json["height"], 1400.0);
        assert_eq!(json["scaleFactor"], 1.25);
        assert!(json.get("positionGeneration").is_none());
        assert!(json.get("scale_factor").is_none());
    }

    #[test]
    fn opts_deserializes_full_payload() {
        let opts: PetWindowOpts = serde_json::from_str(
            r#"{"width":300,"height":340,"x":120,"y":80,"clickThrough":true}"#,
        )
        .unwrap();
        assert_eq!(opts.width, 300.0);
        assert_eq!(opts.height, 340.0);
        assert_eq!(opts.x, Some(120.0));
        assert_eq!(opts.y, Some(80.0));
        assert!(opts.click_through);
        // An unmarked position carries no space.
        assert_eq!(opts.position_space, None);
        let opts: PetWindowOpts = serde_json::from_str(
            r#"{"width":300,"height":340,"x":120,"y":80,"positionSpace":"desktop"}"#,
        )
        .unwrap();
        assert_eq!(opts.position_space, Some(PetPositionSpace::Desktop));
        assert!(serde_json::from_str::<PetWindowOpts>(
            r#"{"width":300,"height":340,"positionSpace":"pixels"}"#
        )
        .is_err());
    }

    #[test]
    fn opts_deserializes_with_missing_optionals() {
        // x / y / clickThrough all default when absent.
        let opts: PetWindowOpts = serde_json::from_str(r#"{"width":280,"height":320}"#).unwrap();
        assert_eq!(opts.x, None);
        assert_eq!(opts.y, None);
        assert!(!opts.click_through);
    }

    #[test]
    fn reset_and_initial_placement_agree_across_desktop_scales() {
        let home: PetWindowHome =
            serde_json::from_str(r#"{"width":224,"height":288,"topInset":160}"#).unwrap();
        for monitors in [mac_pair(), windows_pair()] {
            let actual = home.position(&monitors).unwrap();
            let initial = resolve_sprite_position(None, (224., 288.), &monitors, 160.);
            assert_eq!(actual, initial);
            let primary = &monitors[0];
            let right = primary.work.x + primary.work.width;
            assert_eq!(actual.0, right - (224. * primary.content_scale) as i32 - 24);
        }
    }

    #[test]
    fn rejected_click_through_never_reports_the_requested_passthrough() {
        use CursorEventConfirmation::{Confirmed, Unconfirmed};
        assert_eq!(
            opening_click_through(true, Ok(Confirmed), true),
            Ok(Some(true))
        );
        assert_eq!(
            opening_click_through(false, Ok(Confirmed), true),
            Ok(Some(false))
        );
        for ignore in [true, false] {
            assert_eq!(
                opening_click_through(ignore, Ok(Unconfirmed), true),
                Ok(None)
            );
        }
        assert_eq!(
            opening_click_through(true, Err("unsupported".into()), true),
            Ok(None)
        );
        assert!(opening_click_through(true, Err("unsupported".into()), false).is_err());
        let change = PetStateChanged {
            open: true,
            click_through: None,
        };
        assert_eq!(
            serde_json::to_value(change).unwrap(),
            serde_json::json!({"open": true, "clickThrough": null})
        );
    }

    #[test]
    fn opts_hide_the_figure_under_full_screen_apps_unless_asked() {
        let opts: PetWindowOpts = serde_json::from_str(r#"{"width":280,"height":320}"#).unwrap();
        assert!(!opts.show_over_fullscreen);
        let opts: PetWindowOpts =
            serde_json::from_str(r#"{"width":280,"height":320,"showOverFullscreen":true}"#)
                .unwrap();
        assert!(opts.show_over_fullscreen);
    }

    #[test]
    fn opts_preserves_an_explicit_click_through_opt_out() {
        let opts: PetWindowOpts =
            serde_json::from_str(r#"{"width":280,"height":320,"clickThrough":false}"#).unwrap();
        assert!(!opts.click_through);
    }

    #[test]
    fn pet_overlay_capability_uses_the_dedicated_reveal_permission() {
        let capability = include_str!("../../capabilities/pet.json");
        let permission = include_str!("../../permissions/pet-app-commands.toml");
        assert!(capability.contains("\"allow-pet-app-commands\""));
        // The notification plugin queries this on every webview at injection.
        // Allow the read without granting notification prompts or delivery.
        assert!(capability.contains("\"notification:allow-is-permission-granted\""));
        assert!(!capability.contains("\"notification:default\""));
        assert!(!capability.contains("\"notification:allow-request-permission\""));
        assert!(!capability.contains("\"notification:allow-notify\""));
        assert!(permission.contains("\"reveal_pet_window\""));
        assert!(!permission.contains("\"destroy_pet_window\""));
        // ADR-0273 retired the click popup window and the perch surfaces: the
        // capability covers the sprite window alone and grants neither.
        let capability: serde_json::Value = serde_json::from_str(capability).unwrap();
        assert_eq!(capability["windows"], serde_json::json!(["pet"]));
        for retired in [
            "open_pet_popup",
            "close_pet_popup",
            "pet_popup_resize",
            "pet_window_get_surfaces",
        ] {
            assert!(!permission.contains(retired), "{retired} is still granted");
        }
        // The figure asks the main window to open the card; it never opens,
        // pins or destroys the card window itself.
        for card_command in ["open_pet_card", "set_pet_card_pinned", "destroy_pet_card"] {
            assert!(!permission.contains(card_command), "{card_command} is granted to the figure");
        }
    }

    #[test]
    fn pet_card_capability_grants_the_card_window_only_what_it_uses() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../../capabilities/pet-card.json")).unwrap();
        let permission = include_str!("../../permissions/pet-card-app-commands.toml");
        assert_eq!(capability["windows"], serde_json::json!(["pet-card"]));
        let granted: Vec<String> = capability["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| match entry {
                serde_json::Value::String(id) => id.clone(),
                other => other["identifier"].as_str().unwrap().to_string(),
            })
            .collect();
        assert!(granted.contains(&"allow-pet-card-app-commands".to_string()));
        assert!(granted.contains(&"core:window:allow-start-dragging".to_string()));
        assert!(!granted.iter().any(|id| id == "allow-all-app-commands"));
        assert!(!granted.iter().any(|id| id.starts_with("fs:") || id.starts_with("shell:")));
        // Links open in the system browser, and only web and mail links.
        let opener = capability["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["identifier"] == "opener:allow-open-url")
            .expect("the card opens links");
        assert_eq!(
            opener["allow"],
            serde_json::json!([{ "url": "https://*" }, { "url": "http://*" }, { "url": "mailto:*" }])
        );
        for command in [
            "reveal_pet_card",
            "hide_pet_card",
            "set_pet_card_pinned",
            "pet_card_window_state",
            "capture_pet_card_screen",
            "show_main_window",
            "voice_live_ws_open",
            "connectors_ws_send",
            "connectors_ws_close",
        ] {
            assert!(permission.contains(&format!("\"{command}\"")), "{command} is missing");
        }
        // A call's socket is opened through the host's voice policy only.
        assert!(!permission.contains("\"connectors_ws_open\""));
        for command in ["open_pet_card", "destroy_pet_card", "open_pet_window", "destroy_pet_window"] {
            assert!(!permission.contains(&format!("\"{command}\"")), "{command} is granted");
        }
    }
}
