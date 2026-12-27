//! The pet card window (ADR-0273 §4–§6, plan WP5).
//!
//! A glass window beside the figure that shows the pet conversation. It is a
//! view over the main window's runtime (`/pet-card`, window role `pet-card`):
//! everything it draws and sends goes over the pet card bridge, so this module
//! only owns the native window.
//!
//! Behavior:
//!
//!   * OPENS BESIDE THE FIGURE (`card_placement.rs`): right of it, left at a
//!     screen edge, above it when neither side has room, and FOLLOWS it while
//!     the figure is dragged or thrown (`follow_figure`, called from the
//!     figure's `Moved` event). With the figure closed it opens where it was
//!     last. Once the person drags the card itself, it stays where they put it
//!     until the next open.
//!   * NEVER HIDES ON BLUR. Esc, the close button or a native close collapse
//!     it (hide, not destroy), so the draft and the scroll position survive.
//!     It is not reclaimed after hiding.
//!   * PIN: pinned, it floats above other windows on every Space; unpinned it
//!     is an ordinary window.
//!   * GLASS falls back by platform (§6, `PetCardAppearance`): Liquid Glass on
//!     macOS 26 with `HudWindow` (state Active) as Tauri's own fallback below
//!     it, Mica on Windows 11, and an opaque card on Windows 10 and Linux. When
//!     the system asks to reduce transparency, every platform gets the opaque
//!     card. The renderer reads the result to paint itself to match.
//!   * Created hidden and revealed by its renderer after the first painted
//!     frame (`lib/tauri/overlay-reveal.ts`), like the other transparent
//!     windows, with an 8 s safety net.
//!
//! Events (to every webview): `pet-card://visibility` `{ open }` when the card
//! shows or collapses, and `pet-card://moved` `{ x, y }` (desktop units) when it
//! comes to rest somewhere, so the main window can remember `card.lastPosition`;
//! `pet-card://pinned` `{ pinned }` when the pin changes, so it can remember
//! `card.pinned`. `pet-card://appearance` goes to the card when its material
//! changes (checked on every open and whenever the card takes focus).
//!
//! Live window manipulation can't be unit-tested here (see `mod.rs`); the pure
//! decisions are, and the window ops are smoke-tested through `pnpm tauri dev`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::utils::config::WindowEffectsConfig;
use tauri::window::{Effect, EffectState};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use super::card_placement;
use super::macos_panel::{self, PetPanelRole};
use super::{wait_for_window_removed, window_frame, work_area_for, LIFECYCLE_WAIT_STEPS};
use crate::automation::platform::shared::desktop_space::{self, DesktopMonitor};
use crate::automation::types::Rect as DesktopRect;
use crate::chat_copilot::placement::Rect;
use crate::selection_toolbar::{desktop_monitors, place_window};

pub(crate) const PET_CARD_LABEL: &str = "pet-card";

/// Logical size the card opens at, and the smallest it can be resized to.
const DEFAULT_SIZE: (f64, f64) = (380.0, 560.0);
const MIN_SIZE: (f64, f64) = (320.0, 420.0);

/// Corner radius of the glass, in logical px (matches the card's CSS radius).
const GLASS_RADIUS: f64 = 16.0;

/// A Moved event further than this (desktop units) from where the card was
/// last placed is the person dragging it.
const PLACED_TOLERANCE: i32 = 2;

const ROLE: PetPanelRole = PetPanelRole::PetCard;

static CARD_FIRST_PAINT_DONE: AtomicBool = AtomicBool::new(false);
static CARD_REVEAL_REQUESTED: AtomicBool = AtomicBool::new(false);
/// Whether the card follows the figure. Set on every open beside the figure,
/// cleared when the person drags the card away.
static CARD_ANCHORED: AtomicBool = AtomicBool::new(false);
/// Whether the pending reveal should make the card key (an open that asked to
/// focus the composer).
static CARD_FOCUS_ON_REVEAL: AtomicBool = AtomicBool::new(false);
/// Where this module last put the card (desktop units).
static LAST_PLACED: Mutex<Option<(i32, i32)>> = Mutex::new(None);
/// The material currently applied to the window.
static APPLIED_MATERIAL: Mutex<Option<PetCardMaterial>> = Mutex::new(None);

/// A position in desktop units, as `PetSettings.card.lastPosition` stores it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PetCardPosition {
    pub x: f64,
    pub y: f64,
}

/// What the renderer passes when it opens the card. Mirrors
/// `PetCardOpts` in `lib/tauri/pet-card-window.ts`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PetCardOpts {
    pub pinned: bool,
    /// Where the card was last (desktop units), used with the figure closed.
    #[serde(default)]
    pub last_position: Option<PetCardPosition>,
    /// Make the card key so its composer takes typing at once (the shortcut).
    #[serde(default)]
    pub focus: bool,
}

/// The card's glass, by platform and the reduce-transparency setting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PetCardMaterial {
    /// macOS 26: Liquid Glass.
    LiquidGlass,
    /// macOS 15 and earlier: the `HudWindow` material, state forced Active.
    HudWindow,
    /// Windows 11: Mica.
    Mica,
    /// Windows 10, Linux, or reduce transparency: the renderer paints an
    /// opaque card.
    Opaque,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetCardAppearance {
    pub material: PetCardMaterial,
    pub reduce_transparency: bool,
}

#[derive(Debug, Clone, Copy, Serialize)]
struct PetCardVisibility {
    open: bool,
}

#[derive(Debug, Clone, Copy, Serialize)]
struct PetCardPinned {
    pinned: bool,
}

/// What the card reads about its own window when it starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetCardWindowState {
    pub pinned: bool,
    pub appearance: PetCardAppearance,
}

/// The material for a platform's facts. Pure so every branch is tested.
fn material_for(
    macos_major: Option<u64>,
    windows_build: Option<u32>,
    reduce_transparency: bool,
) -> PetCardMaterial {
    if reduce_transparency {
        return PetCardMaterial::Opaque;
    }
    if let Some(major) = macos_major {
        return if major >= 26 {
            PetCardMaterial::LiquidGlass
        } else {
            PetCardMaterial::HudWindow
        };
    }
    match windows_build {
        // Windows 11 starts at build 22000.
        Some(build) if build >= 22_000 => PetCardMaterial::Mica,
        _ => PetCardMaterial::Opaque,
    }
}

/// The window effects for a material, or none for the opaque card. Liquid
/// Glass always names `HudWindow` beside it, so on macOS 15 and earlier Tauri
/// falls back to that material itself (§6).
fn effects_for(material: PetCardMaterial) -> Option<WindowEffectsConfig> {
    let effects = match material {
        PetCardMaterial::LiquidGlass | PetCardMaterial::HudWindow => {
            vec![Effect::LiquidGlassRegular, Effect::HudWindow]
        }
        PetCardMaterial::Mica => vec![Effect::Mica],
        PetCardMaterial::Opaque => return None,
    };
    Some(WindowEffectsConfig {
        effects,
        state: Some(EffectState::Active),
        radius: Some(GLASS_RADIUS),
        color: None,
        interactive: false,
    })
}

/// This machine's appearance facts, read now.
pub(crate) fn current_appearance() -> PetCardAppearance {
    let reduce_transparency = platform::reduce_transparency();
    PetCardAppearance {
        material: material_for(
            platform::macos_major(),
            platform::windows_build(),
            reduce_transparency,
        ),
        reduce_transparency,
    }
}

#[cfg(target_os = "macos")]
mod platform {
    pub fn macos_major() -> Option<u64> {
        let version = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
        u64::try_from(version.majorVersion).ok()
    }

    pub fn windows_build() -> Option<u32> {
        None
    }

    pub fn reduce_transparency() -> bool {
        objc2_app_kit::NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency()
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use windows::core::w;
    use windows::Win32::System::Registry::{
        RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
    };

    pub fn macos_major() -> Option<u64> {
        None
    }

    fn read_dword(root: HKEY, key: windows::core::PCWSTR, name: windows::core::PCWSTR) -> Option<u32> {
        let mut value: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        // SAFETY: a read-only registry query into a stack u32 sized by `size`.
        let status = unsafe {
            RegGetValueW(
                root,
                key,
                name,
                RRF_RT_REG_DWORD,
                None,
                Some(&mut value as *mut u32 as *mut _),
                Some(&mut size),
            )
        };
        status.is_ok().then_some(value)
    }

    /// `CurrentBuildNumber` (a string) from the registry; the version APIs lie
    /// to unmanifested callers.
    pub fn windows_build() -> Option<u32> {
        let mut buffer = [0u16; 32];
        let mut size = std::mem::size_of_val(&buffer) as u32;
        // SAFETY: a read-only registry query into a stack buffer sized by `size`.
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                w!("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"),
                w!("CurrentBuildNumber"),
                RRF_RT_REG_SZ,
                None,
                Some(buffer.as_mut_ptr() as *mut _),
                Some(&mut size),
            )
        };
        if status.is_err() {
            return None;
        }
        let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        String::from_utf16_lossy(&buffer[..len]).trim().parse().ok()
    }

    /// Settings → Personalization → Colors → Transparency effects.
    pub fn reduce_transparency() -> bool {
        read_dword(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            w!("EnableTransparency"),
        ) == Some(0)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    pub fn macos_major() -> Option<u64> {
        None
    }

    pub fn windows_build() -> Option<u32> {
        None
    }

    pub fn reduce_transparency() -> bool {
        false
    }
}

fn last_placed() -> Option<(i32, i32)> {
    *LAST_PLACED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn set_last_placed(position: Option<(i32, i32)>) {
    *LAST_PLACED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = position;
}

/// Whether a Moved event at `observed` is the person dragging the card rather
/// than this module placing it.
fn is_user_move(observed: (i32, i32), placed: Option<(i32, i32)>) -> bool {
    match placed {
        Some((x, y)) => {
            (observed.0 - x).abs() > PLACED_TOLERANCE || (observed.1 - y).abs() > PLACED_TOLERANCE
        }
        None => true,
    }
}

fn area_rect(area: (f64, f64, f64, f64)) -> Rect {
    Rect {
        x: area.0,
        y: area.1,
        w: area.2,
        h: area.3,
    }
}

/// The figure's frame when its window is on screen.
fn visible_figure_frame<R: Runtime>(app: &AppHandle<R>) -> Option<DesktopRect> {
    let figure = app.get_webview_window("pet")?;
    if !figure.is_visible().unwrap_or(false) {
        return None;
    }
    window_frame(&figure).ok()
}

/// Where the card goes: beside the visible figure, else where it was last, else
/// the bottom-right corner. `size` is the card's logical size. Returns the
/// top-left and the size in desktop units, and whether it is beside the figure.
fn resolve_card_frame(
    figure: Option<DesktopRect>,
    saved: Option<(f64, f64)>,
    size: (f64, f64),
    monitors: &[DesktopMonitor],
) -> ((i32, i32), (f64, f64), bool) {
    match figure {
        Some(frame) => {
            let (area, scale) = work_area_for(Some(frame), monitors);
            let area = area_rect(area);
            let card = card_placement::fit_card(
                size,
                MIN_SIZE,
                area,
                scale,
                card_placement::MARGIN * scale,
            );
            let figure_box = card_placement::figure_box(frame, scale);
            let ((x, y), _) = card_placement::place_beside_figure(
                figure_box,
                card,
                area,
                card_placement::GAP * scale,
                card_placement::MARGIN * scale,
            );
            ((x.round() as i32, y.round() as i32), card, true)
        }
        None => {
            let probe = saved.map(|(x, y)| DesktopRect {
                x: x.round() as i32,
                y: y.round() as i32,
                width: 1,
                height: 1,
            });
            let (area, scale) = work_area_for(probe, monitors);
            let area = area_rect(area);
            let card = card_placement::fit_card(
                size,
                MIN_SIZE,
                area,
                scale,
                card_placement::MARGIN * scale,
            );
            let (x, y) = card_placement::place_without_figure(
                saved,
                card,
                area,
                card_placement::MARGIN * scale,
            );
            ((x.round() as i32, y.round() as i32), card, false)
        }
    }
}

fn card_logical_size(
    (x, y): (i32, i32),
    size: (f64, f64),
    monitors: &[DesktopMonitor],
) -> (f64, f64) {
    let (_, scale) = work_area_for(Some(DesktopRect { x, y, width: 1, height: 1 }), monitors);
    (size.0 / scale, size.1 / scale)
}

/// The card's current logical size, or the default before it exists.
fn logical_size<R: Runtime>(window: Option<&tauri::WebviewWindow<R>>) -> (f64, f64) {
    window
        .and_then(|window| {
            let size = window.inner_size().ok()?;
            let scale = window.scale_factor().ok()?;
            Some((
                f64::from(size.width) / scale,
                f64::from(size.height) / scale,
            ))
        })
        .unwrap_or(DEFAULT_SIZE)
}

fn place_card<R: Runtime>(window: &tauri::WebviewWindow<R>, x: i32, y: i32) -> Result<(), String> {
    set_last_placed(Some((x, y)));
    place_window(window, x, y)
}

fn emit_visibility<R: Runtime>(app: &AppHandle<R>, open: bool) {
    let _ = app.emit("pet-card://visibility", PetCardVisibility { open });
}

/// Apply the material the machine asks for now, telling the card when it
/// changed.
fn sync_material<R: Runtime>(app: &AppHandle<R>, window: &tauri::WebviewWindow<R>) {
    let appearance = current_appearance();
    let changed = {
        let mut applied = APPLIED_MATERIAL
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let changed = *applied != Some(appearance.material);
        *applied = Some(appearance.material);
        changed
    };
    if changed {
        if let Err(error) = window.set_effects(effects_for(appearance.material)) {
            log::warn!("pet card: could not apply its material: {error}");
        }
        let _ = app.emit_to(PET_CARD_LABEL, "pet-card://appearance", appearance);
    }
}

/// Apply the pin to a live window (and remember it for the next build).
fn apply_pin<R: Runtime>(window: &tauri::WebviewWindow<R>, pinned: bool) -> Result<(), String> {
    macos_panel::set_pet_card_pinned_state(pinned);
    if cfg!(target_os = "macos") {
        macos_panel::reapply_panel_placement_policy(window, ROLE)
    } else {
        window
            .set_always_on_top(pinned)
            .map_err(|error| error.to_string())?;
        let _ = window.set_visible_on_all_workspaces(pinned);
        Ok(())
    }
}

/// Keep the card beside the figure while the figure moves. Called from the
/// figure window's `Moved` event; a no-op unless the card is showing and still
/// anchored.
pub(crate) fn follow_figure<R: Runtime>(app: &AppHandle<R>) {
    if !CARD_ANCHORED.load(Ordering::SeqCst) {
        return;
    }
    let Some(card) = app.get_webview_window(PET_CARD_LABEL) else {
        return;
    };
    if !card.is_visible().unwrap_or(false) {
        return;
    }
    let Some(figure) = visible_figure_frame(app) else {
        return;
    };
    let ((x, y), _, _) = resolve_card_frame(
        Some(figure),
        None,
        logical_size(Some(&card)),
        &desktop_monitors(app),
    );
    if last_placed() != Some((x, y)) {
        if let Err(error) = place_card(&card, x, y) {
            log::warn!("pet card: could not follow the figure: {error}");
        }
    }
}

fn arm_reveal_fallback<R: Runtime>(app: &AppHandle<R>, generation: u64) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(8)).await;
        if !macos_panel::panel_generation_is_current(ROLE, generation) {
            return;
        }
        if let Some(window) = handle.get_webview_window(PET_CARD_LABEL) {
            if !window.is_visible().unwrap_or(true) {
                log::warn!(
                    "pet card still hidden 8s after document load; force-showing (renderer never signaled first paint)"
                );
                let focus = CARD_FOCUS_ON_REVEAL.swap(false, Ordering::SeqCst);
                if macos_panel::reveal_pet_panel(&window, ROLE, focus, generation).is_ok() {
                    CARD_FIRST_PAINT_DONE.store(true, Ordering::SeqCst);
                    emit_visibility(&handle, true);
                }
            }
        }
    });
}

fn hide_card_inner<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    macos_panel::cancel_panel_reveal(ROLE);
    CARD_FOCUS_ON_REVEAL.store(false, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window(PET_CARD_LABEL) {
        window.hide().map_err(|error| error.to_string())?;
    }
    emit_visibility(app, false);
    Ok(())
}

fn open_card_claimed<R: Runtime>(app: &AppHandle<R>, opts: PetCardOpts) -> Result<(), String> {
    let monitors = desktop_monitors(app);
    let saved = opts.last_position.map(|p| (p.x, p.y));
    let figure = visible_figure_frame(app);

    if let Some(window) = app.get_webview_window(PET_CARD_LABEL) {
        apply_pin(&window, opts.pinned)?;
        sync_material(app, &window);
        let was_visible = window.is_visible().unwrap_or(false);
        // Re-anchor on every open; an already showing card that the person
        // moved stays where they put it.
        if !was_visible || CARD_ANCHORED.load(Ordering::SeqCst) {
            let ((x, y), _, anchored) =
                resolve_card_frame(figure, saved, logical_size(Some(&window)), &monitors);
            if !was_visible || anchored {
                place_card(&window, x, y)?;
            }
            CARD_ANCHORED.store(anchored, Ordering::SeqCst);
        }
        let generation = macos_panel::begin_panel_open(ROLE);
        if !CARD_FIRST_PAINT_DONE.load(Ordering::SeqCst)
            && !CARD_REVEAL_REQUESTED.load(Ordering::SeqCst)
        {
            // Still waiting for its first frame: the renderer reveals it.
            CARD_FOCUS_ON_REVEAL.store(opts.focus, Ordering::SeqCst);
            arm_reveal_fallback(app, generation);
            return Ok(());
        }
        macos_panel::reveal_pet_panel(&window, ROLE, opts.focus, generation).inspect_err(|_| {
            macos_panel::cancel_panel_reveal(ROLE);
        })?;
        if macos_panel::panel_generation_is_current(ROLE, generation) {
            CARD_FIRST_PAINT_DONE.store(true, Ordering::SeqCst);
            emit_visibility(app, true);
        }
        return Ok(());
    }

    let generation = macos_panel::begin_panel_open(ROLE);
    macos_panel::set_pet_card_pinned_state(opts.pinned);
    let ((x, y), size, anchored) = resolve_card_frame(figure, saved, DEFAULT_SIZE, &monitors);
    let appearance = current_appearance();
    // The size resolved in desktop units, back to the logical size the builder takes.
    let logical = card_logical_size((x, y), size, &monitors);

    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        PET_CARD_LABEL,
        tauri::WebviewUrl::App("pet-card".into()),
    )
    .on_page_load(move |webview, payload| {
        if webview.label() == PET_CARD_LABEL
            && payload.event() == tauri::webview::PageLoadEvent::Finished
        {
            arm_reveal_fallback(webview.app_handle(), generation);
        }
    })
    // As the figure: transparency only from `transparent(true)`, never a
    // background color (Windows would make the window opaque).
    .transparent(true)
    .decorations(false)
    .skip_taskbar(true)
    .resizable(true)
    .shadow(true)
    .always_on_top(opts.pinned && !cfg!(target_os = "macos"))
    .visible_on_all_workspaces(opts.pinned && !cfg!(target_os = "macos"))
    .focused(false)
    .visible(false)
    // The page takes dropped files itself (as the main window does with
    // `dragDropEnabled: false`); Tauri's own handler would swallow them.
    .disable_drag_drop_handler()
    .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
    .inner_size(logical.0, logical.1);
    if let Some(effects) = effects_for(appearance.material) {
        builder = builder.effects(effects);
    }
    let window = builder.build().map_err(|error| {
        macos_panel::cancel_panel_reveal(ROLE);
        error.to_string()
    })?;
    *APPLIED_MATERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(appearance.material);
    CARD_FIRST_PAINT_DONE.store(false, Ordering::SeqCst);
    CARD_REVEAL_REQUESTED.store(false, Ordering::SeqCst);
    CARD_FOCUS_ON_REVEAL.store(opts.focus, Ordering::SeqCst);
    CARD_ANCHORED.store(anchored, Ordering::SeqCst);

    let configure = || -> Result<(), String> {
        // The app menu attaches to every new window on Windows/Linux.
        let _ = window.remove_menu();
        macos_panel::configure_pet_panel(&window, ROLE)?;
        place_card(&window, x, y)?;
        Ok(())
    };
    if let Err(error) = configure() {
        macos_panel::cancel_panel_reveal(ROLE);
        let _ = macos_panel::detach_pet_panel(&window);
        let _ = window.close();
        return Err(error);
    }
    if !macos_panel::panel_generation_is_current(ROLE, generation) {
        let _ = macos_panel::detach_pet_panel(&window);
        let _ = window.close();
        return Ok(());
    }

    {
        let app_handle = app.clone();
        window.on_window_event(move |event| match event {
            tauri::WindowEvent::Moved(_) => {
                let Some(window) = app_handle.get_webview_window(PET_CARD_LABEL) else {
                    return;
                };
                let Ok(frame) = window_frame(&window) else {
                    return;
                };
                if is_user_move((frame.x, frame.y), last_placed()) {
                    CARD_ANCHORED.store(false, Ordering::SeqCst);
                    set_last_placed(Some((frame.x, frame.y)));
                }
                let _ = app_handle.emit(
                    "pet-card://moved",
                    PetCardPosition {
                        x: f64::from(frame.x),
                        y: f64::from(frame.y),
                    },
                );
            }
            tauri::WindowEvent::Resized(_) => follow_figure(&app_handle),
            // The person may have changed reduce transparency since the card
            // opened; focusing it is when they would look.
            tauri::WindowEvent::Focused(true) => {
                if let Some(window) = app_handle.get_webview_window(PET_CARD_LABEL) {
                    sync_material(&app_handle, &window);
                }
            }
            tauri::WindowEvent::CloseRequested { api, .. }
                if !macos_panel::panel_is_destroying(ROLE) =>
            {
                api.prevent_close();
                if let Err(error) = hide_card_inner(&app_handle) {
                    log::warn!("pet card: native close could not collapse it: {error}");
                }
            }
            _ => {}
        });
    }
    Ok(())
}

async fn open_card_inner<R: Runtime>(app: &AppHandle<R>, opts: PetCardOpts) -> Result<(), String> {
    for _ in 0..LIFECYCLE_WAIT_STEPS {
        if let Some(_build_guard) = macos_panel::try_begin_panel_build(ROLE) {
            return open_card_claimed(app, opts);
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    Err("pet card: timed out waiting for the window lifecycle to become idle".to_string())
}

fn is_card_open_inner<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.get_webview_window(PET_CARD_LABEL)
        .is_some_and(|window| window.is_visible().unwrap_or(false))
        && macos_panel::panel_open_intent_is_set(ROLE)
        && !macos_panel::panel_is_destroying(ROLE)
}

async fn destroy_card_inner<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    macos_panel::begin_panel_destroy(ROLE);
    let result = (|| -> Result<(), String> {
        if let Some(window) = app.get_webview_window(PET_CARD_LABEL) {
            macos_panel::detach_pet_panel(&window)?;
            window.close().map_err(|error| error.to_string())?;
        }
        Ok(())
    })();
    let result = match result {
        Ok(()) => wait_for_window_removed(app, PET_CARD_LABEL, ROLE).await,
        Err(error) => Err(error),
    };
    if result.is_ok() {
        let _ = macos_panel::finish_panel_destroy(ROLE);
    }
    CARD_FIRST_PAINT_DONE.store(false, Ordering::SeqCst);
    CARD_REVEAL_REQUESTED.store(false, Ordering::SeqCst);
    CARD_ANCHORED.store(false, Ordering::SeqCst);
    set_last_placed(None);
    *APPLIED_MATERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    emit_visibility(app, false);
    result
}

/// Open the pet card beside the figure (or where it was last), or bring it
/// forward.
#[tauri::command]
pub async fn open_pet_card(app: AppHandle, opts: PetCardOpts) -> Result<(), String> {
    open_card_inner(&app, opts).await
}

/// Reveal the card once its renderer has painted its first frame. Always
/// targets the card window.
#[tauri::command]
pub async fn reveal_pet_card(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window(PET_CARD_LABEL)
        .ok_or_else(|| "pet card window no longer exists".to_string())?;
    let generation = macos_panel::current_panel_generation(ROLE);
    CARD_REVEAL_REQUESTED.store(true, Ordering::SeqCst);
    let focus = CARD_FOCUS_ON_REVEAL.swap(false, Ordering::SeqCst);
    macos_panel::reveal_pet_panel(&window, ROLE, focus, generation)?;
    if macos_panel::panel_generation_is_current(ROLE, generation) {
        CARD_FIRST_PAINT_DONE.store(true, Ordering::SeqCst);
        emit_visibility(&app, true);
    }
    Ok(())
}

/// Collapse the card: hidden, its draft and scroll kept.
#[tauri::command]
pub async fn hide_pet_card(app: AppHandle) -> Result<(), String> {
    hide_card_inner(&app)
}

/// Pin or unpin the card.
#[tauri::command]
pub async fn set_pet_card_pinned(app: AppHandle, pinned: bool) -> Result<(), String> {
    match app.get_webview_window(PET_CARD_LABEL) {
        Some(window) => apply_pin(&window, pinned)?,
        None => macos_panel::set_pet_card_pinned_state(pinned),
    }
    let _ = app.emit("pet-card://pinned", PetCardPinned { pinned });
    Ok(())
}

/// Whether the card is showing.
#[tauri::command]
pub async fn is_pet_card_open(app: AppHandle) -> bool {
    is_card_open_inner(&app)
}

/// The card's pin and its material (with the reduce-transparency setting).
#[tauri::command]
pub async fn pet_card_window_state() -> PetCardWindowState {
    PetCardWindowState {
        pinned: macos_panel::pet_card_pinned_state(),
        appearance: current_appearance(),
    }
}

/// How long the compositor gets to drop the pet's windows from the screen
/// contents after they are marked, before the frame is taken.
const CAPTURE_SETTLE: std::time::Duration = std::time::Duration::from_millis(120);

/// One capture at a time: the second would find the windows already marked,
/// and the first to finish would unmark them under it.
static CAPTURE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The pet's own windows, kept out of a capture for as long as this lives.
/// Marking them capture-excluded leaves them on screen, so nothing blinks and
/// the card keeps its focus. Linux has no such mark: they are hidden instead.
struct PetWindowsUnseen<R: Runtime>(Vec<tauri::WebviewWindow<R>>);

impl<R: Runtime> PetWindowsUnseen<R> {
    fn begin(app: &AppHandle<R>) -> Result<Self, String> {
        let mut unseen = Self(Vec::new());
        for label in [PET_CARD_LABEL, "pet"] {
            let Some(window) = app.get_webview_window(label) else {
                continue;
            };
            if !window.is_visible().unwrap_or(false) {
                continue;
            }
            // Listed first, so a failure below still restores this window.
            unseen.0.push(window.clone());
            #[cfg(target_os = "linux")]
            window.hide().map_err(|error| error.to_string())?;
            #[cfg(not(target_os = "linux"))]
            crate::recorder_window::capture_exclusion::set_capture_excluded(&window, true)?;
        }
        Ok(unseen)
    }
}

impl<R: Runtime> Drop for PetWindowsUnseen<R> {
    fn drop(&mut self) {
        for window in &self.0 {
            #[cfg(target_os = "linux")]
            let restored = window.show().map_err(|error| error.to_string());
            #[cfg(not(target_os = "linux"))]
            let restored =
                crate::recorder_window::capture_exclusion::set_capture_excluded(window, false);
            if let Err(error) = restored {
                log::warn!("pet card: a window stayed out of captures: {error}");
            }
        }
    }
}

/// A PNG of the display the card is on, without the card or the figure in it.
/// Rejects with `permission` when macOS has not granted Screen Recording
/// (a capture without it is a picture of the bare desktop, not an error), and
/// with `failed` for anything else.
#[tauri::command]
pub async fn capture_pet_card_screen(app: AppHandle) -> Result<tauri::ipc::Response, String> {
    use crate::automation::platform::shared::{screen_capture, screenshot};
    use crate::automation::types::ImageFormat;
    use base64::Engine as _;

    let failed = |error: String| {
        log::warn!("pet card: screenshot failed: {error}");
        "failed".to_string()
    };
    if !screen_capture::screen_capture_permitted() {
        return Err("permission".to_string());
    }
    let window = app
        .get_webview_window(PET_CARD_LABEL)
        .ok_or_else(|| failed("the card is not open".into()))?;
    let monitors = desktop_monitors(&app);
    let area = desktop_space::monitor_for(window_frame(&window).map_err(failed)?, &monitors)
        .ok_or_else(|| failed("no display holds the card".into()))?
        .bounds;

    let _one_at_a_time = CAPTURE_LOCK.lock().await;
    let unseen = PetWindowsUnseen::begin(&app).map_err(failed)?;
    tokio::time::sleep(CAPTURE_SETTLE).await;
    let shot = tauri::async_runtime::spawn_blocking(move || {
        screenshot::capture_global_region(area, ImageFormat::Png)
    })
    .await;
    drop(unseen);
    let shot = shot
        .map_err(|error| failed(error.to_string()))?
        .map_err(|error| failed(error.to_string()))?;
    base64::engine::general_purpose::STANDARD
        .decode(shot.bytes)
        .map(tauri::ipc::Response::new)
        .map_err(|error| failed(error.to_string()))
}

/// Destroy the card (the pet switched off, the account locked).
#[tauri::command]
pub async fn destroy_pet_card(app: AppHandle) -> Result<(), String> {
    destroy_card_inner(&app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glass_falls_back_by_platform() {
        assert_eq!(
            material_for(Some(26), None, false),
            PetCardMaterial::LiquidGlass
        );
        assert_eq!(
            material_for(Some(15), None, false),
            PetCardMaterial::HudWindow
        );
        assert_eq!(material_for(None, Some(22_631), false), PetCardMaterial::Mica);
        assert_eq!(
            material_for(None, Some(19_045), false),
            PetCardMaterial::Opaque
        );
        assert_eq!(material_for(None, None, false), PetCardMaterial::Opaque);
    }

    #[test]
    fn reduce_transparency_gives_the_opaque_card_everywhere() {
        for (mac, win) in [(Some(26), None), (Some(14), None), (None, Some(22_631))] {
            assert_eq!(material_for(mac, win, true), PetCardMaterial::Opaque);
        }
    }

    #[test]
    fn liquid_glass_names_hud_window_as_its_fallback() {
        let effects = effects_for(PetCardMaterial::LiquidGlass).unwrap();
        assert_eq!(
            effects.effects,
            vec![Effect::LiquidGlassRegular, Effect::HudWindow]
        );
        assert_eq!(effects.state, Some(EffectState::Active));
        assert_eq!(effects.radius, Some(GLASS_RADIUS));
        assert_eq!(effects_for(PetCardMaterial::Mica).unwrap().effects, vec![Effect::Mica]);
        assert!(effects_for(PetCardMaterial::Opaque).is_none());
    }

    #[test]
    fn a_drag_is_a_move_away_from_where_the_card_was_placed() {
        assert!(!is_user_move((100, 200), Some((100, 200))));
        assert!(!is_user_move((102, 198), Some((100, 200))));
        assert!(is_user_move((110, 200), Some((100, 200))));
        assert!(is_user_move((100, 200), None));
    }

    fn monitor() -> Vec<DesktopMonitor> {
        vec![DesktopMonitor::from_tao(
            DesktopRect {
                x: 0,
                y: 0,
                width: 1440,
                height: 900,
            },
            DesktopRect {
                x: 0,
                y: 25,
                width: 1440,
                height: 875,
            },
            1.0,
            true,
        )]
    }

    #[test]
    fn opens_beside_a_visible_figure() {
        // A 256 px figure in its 352×416 window near the bottom-left.
        let figure = DesktopRect {
            x: 40,
            y: 450,
            width: 352,
            height: 416,
        };
        let ((x, y), size, anchored) =
            resolve_card_frame(Some(figure), None, DEFAULT_SIZE, &monitor());
        assert!(anchored);
        assert_eq!(size, DEFAULT_SIZE);
        // Right of the figure's box (x 88..344) with the gap.
        assert_eq!(x, 344 + 12);
        // Its bottom on the figure's feet (the window's bottom, 866).
        assert_eq!(y + DEFAULT_SIZE.1 as i32, 866);
    }

    #[test]
    fn opens_at_logical_size_on_a_scaled_secondary_display() {
        let mut monitors = monitor();
        let secondary = DesktopRect {
            x: 1440,
            y: 0,
            width: 2560,
            height: 1440,
        };
        monitors.push(DesktopMonitor::from_tao(secondary, secondary, 2.0, false));
        let (position, size, _) =
            resolve_card_frame(None, Some((1600.0, 100.0)), DEFAULT_SIZE, &monitors);
        assert_eq!(size, (760.0, 1120.0));
        assert_eq!(card_logical_size(position, size, &monitors), DEFAULT_SIZE);
    }

    #[test]
    fn without_the_figure_opens_where_it_was() {
        let ((x, y), _, anchored) =
            resolve_card_frame(None, Some((500.0, 120.0)), DEFAULT_SIZE, &monitor());
        assert!(!anchored);
        assert_eq!((x, y), (500, 120));
        let ((x, y), _, _) = resolve_card_frame(None, None, DEFAULT_SIZE, &monitor());
        assert_eq!((x, y), (1440 - 16 - 380, 900 - 16 - 560));
    }
}
