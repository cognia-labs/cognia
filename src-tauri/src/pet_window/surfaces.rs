//! Visible top-level windows of other applications, for desktop overlays that
//! must not cover them or be covered by them.
//!
//! The fleet island reads this enumeration to tell a genuine full-screen Space
//! from a merely maximized window (`fleet/island_space.rs`). It no longer
//! yields perch surfaces: the desktop pet stopped climbing onto window tops
//! (ADR-0273).
//!
//! Two layers keep the logic testable without a live desktop:
//!   1. `WindowCandidate` — plain per-window facts — and `scale_candidates`,
//!      the pure point-to-pixel conversion over them (unit-tested).
//!   2. `platform::enumerate` — the thin `CGWindowListCopyWindowInfo` /
//!      `EnumWindows` call (smoke-tested via `pnpm tauri dev` only); other
//!      platforms report no windows.

/// Raw per-window facts gathered from the OS (or synthesized in tests).
///
/// The platform layer reports every fact it can read and leaves the policy to
/// the caller. The only reader today is the fleet island's macOS full-screen
/// probe, which uses the rect, `visible`, `minimized` and `tool_window`. Nothing
/// reads `cloaked` (DWM virtual-desktop ghosts) or `hwnd_id` (what a Windows
/// caller filters Cognia's own windows by, since only macOS can exclude them by
/// owner PID), and off macOS nothing reads any fact beyond the rect, hence the
/// `dead_code` allowance on the record rather than dropping facts per platform.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub(crate) struct WindowCandidate {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
    pub visible: bool,
    pub minimized: bool,
    pub cloaked: bool,
    pub tool_window: bool,
    pub hwnd_id: u64,
}

#[cfg(target_os = "windows")]
mod platform {
    use super::WindowCandidate;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowLongW, GetWindowRect, IsIconic, IsWindowVisible, GWL_EXSTYLE,
        WS_EX_TOOLWINDOW,
    };

    /// Collect every top-level window's facts. SAFETY: all calls are read-only
    /// Win32 queries; the callback only pushes into a `Vec` borrowed through the
    /// `LPARAM`.
    pub fn enumerate() -> Vec<WindowCandidate> {
        let mut out: Vec<WindowCandidate> = Vec::new();
        unsafe {
            let _ = EnumWindows(
                Some(enum_cb),
                LPARAM(&mut out as *mut Vec<WindowCandidate> as isize),
            );
        }
        out
    }

    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let out = &mut *(lparam.0 as *mut Vec<WindowCandidate>);

        // Prefer the DWM extended frame bounds — `GetWindowRect` includes the
        // invisible resize borders, so the rect came out a few px larger than
        // the visible frame. Fall back to `GetWindowRect` when DWM has no
        // answer (e.g. non-DWM legacy windows).
        let mut rect = RECT::default();
        let frame_ok = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut _,
            std::mem::size_of::<RECT>() as u32,
        )
        .is_ok();
        if !frame_ok && GetWindowRect(hwnd, &mut rect).is_err() {
            return BOOL(1); // keep enumerating
        }

        let visible = IsWindowVisible(hwnd).as_bool();
        let minimized = IsIconic(hwnd).as_bool();
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let tool_window = ex_style & WS_EX_TOOLWINDOW.0 != 0;

        // DWM cloaking (virtual-desktop / UWP ghost windows).
        let mut cloaked_flag: u32 = 0;
        let cloaked = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked_flag as *mut u32 as *mut _,
            std::mem::size_of::<u32>() as u32,
        )
        .map(|_| cloaked_flag != 0)
        .unwrap_or(false);

        out.push(WindowCandidate {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            visible,
            minimized,
            cloaked,
            tool_window,
            hwnd_id: hwnd.0 as u64,
        });
        BOOL(1)
    }
}

#[cfg(target_os = "macos")]
mod platform {
    //! `CGWindowListCopyWindowInfo`-based enumeration. Reuses the automation
    //! backend's existing `core-graphics`/`core-foundation` dependencies
    //! (`Cargo.toml`, macOS target deps) — no new crates. Self-exclusion is by
    //! owner PID (`kCGWindowOwnerPID` vs `std::process::id()`), which catches
    //! every window of this process (main, pet, every overlay) at once —
    //! simpler and more robust than filtering Windows' HWNDs per label, and
    //! needs no AppKit/`NSWindow` interop.

    use super::WindowCandidate;
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::number::CFNumber;
    use core_foundation::string::{CFString, CFStringRef};
    use core_graphics::geometry::CGRect;
    use core_graphics::window::{
        create_description_from_array, create_window_list, kCGNullWindowID, kCGWindowBounds,
        kCGWindowLayer, kCGWindowListExcludeDesktopElements, kCGWindowListOptionOnScreenOnly,
        kCGWindowNumber, kCGWindowOwnerPID,
    };

    fn cf_key(raw: CFStringRef) -> CFString {
        // SAFETY: the `kCGWindow*` statics are process-lifetime CFStrings
        // owned by the CoreGraphics framework; `wrap_under_get_rule` retains
        // rather than takes ownership, matching how the crate's own
        // `copy_window_info` wraps framework-owned values.
        unsafe { CFString::wrap_under_get_rule(raw) }
    }

    fn dict_i64(dict: &CFDictionary<CFString, CFType>, key: CFStringRef) -> Option<i64> {
        dict.find(cf_key(key))?.downcast::<CFNumber>()?.to_i64()
    }

    /// `kCGWindowBounds`'s value is itself a dictionary in the standard
    /// `CGRectMakeWithDictionaryRepresentation` format (documented X/Y/Width/
    /// Height keys) — `CGRect::from_dict_representation` (from the
    /// `core-graphics-types` crate `core-graphics` re-exports) decodes it
    /// directly, no manual FFI binding needed.
    fn dict_rect(dict: &CFDictionary<CFString, CFType>, key: CFStringRef) -> Option<CGRect> {
        let bounds = dict.find(cf_key(key))?.downcast::<CFDictionary>()?;
        CGRect::from_dict_representation(&bounds)
    }

    /// Map one window's description dictionary into a `WindowCandidate`, or
    /// `None` if it belongs to this process (never another app's window) or its
    /// bounds can't be decoded. Pure aside from the CG/CF calls the fields
    /// themselves require — no live window query — so it's unit-testable
    /// with synthetic dictionaries.
    fn candidate_from_dict(
        dict: &CFDictionary<CFString, CFType>,
        own_pid: i64,
    ) -> Option<WindowCandidate> {
        // SAFETY: the `kCGWindow*` keys are immutable, process-lifetime
        // `CFStringRef` constants exported by CoreGraphics; reading them is
        // always sound. rustc now requires the read of an extern `static` to
        // sit in an `unsafe` block, so bind them once up front.
        let (owner_pid_key, bounds_key, layer_key, number_key) = unsafe {
            (
                kCGWindowOwnerPID,
                kCGWindowBounds,
                kCGWindowLayer,
                kCGWindowNumber,
            )
        };
        if dict_i64(dict, owner_pid_key) == Some(own_pid) {
            return None;
        }
        let rect = dict_rect(dict, bounds_key)?;
        let layer = dict_i64(dict, layer_key).unwrap_or(0);
        let window_id = dict_i64(dict, number_key).unwrap_or(0);
        Some(WindowCandidate {
            left: rect.origin.x as i32,
            top: rect.origin.y as i32,
            right: (rect.origin.x + rect.size.width) as i32,
            bottom: (rect.origin.y + rect.size.height) as i32,
            // Implied by `kCGWindowListOptionOnScreenOnly` — minimized/hidden
            // windows aren't returned at all, so there's no separate signal
            // to read (unlike Windows' `IsIconic`/`IsWindowVisible`).
            visible: true,
            minimized: false,
            // No DWM-style cloaking concept on macOS; `kCGWindowLayer != 0`
            // (menu bar / dock / Spotlight / other system chrome) covers the
            // same not-an-app-window cases Windows' tool-window check does.
            cloaked: false,
            tool_window: layer != 0,
            hwnd_id: window_id as u64,
        })
    }

    pub fn enumerate() -> Vec<WindowCandidate> {
        let own_pid = std::process::id() as i64;
        let Some(ids) = create_window_list(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            kCGNullWindowID,
        ) else {
            return Vec::new();
        };
        let Some(dicts) = create_description_from_array(ids) else {
            return Vec::new();
        };
        dicts
            .iter()
            .filter_map(|d| candidate_from_dict(&d, own_pid))
            .collect()
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// Builds the standard `CGRectMakeWithDictionaryRepresentation` dict
        /// shape (documented X/Y/Width/Height keys) so `dict_rect` round-trips
        /// through the real native decoder.
        fn bounds_dict(x: f64, y: f64, w: f64, h: f64) -> CFDictionary<CFString, CFType> {
            CFDictionary::from_CFType_pairs(&[
                (
                    CFString::from_static_string("X"),
                    CFNumber::from(x).as_CFType(),
                ),
                (
                    CFString::from_static_string("Y"),
                    CFNumber::from(y).as_CFType(),
                ),
                (
                    CFString::from_static_string("Width"),
                    CFNumber::from(w).as_CFType(),
                ),
                (
                    CFString::from_static_string("Height"),
                    CFNumber::from(h).as_CFType(),
                ),
            ])
        }

        fn window_dict(
            pid: i64,
            layer: i64,
            window_id: i64,
            name: &str,
            owner: &str,
            bounds: CFDictionary<CFString, CFType>,
        ) -> CFDictionary<CFString, CFType> {
            CFDictionary::from_CFType_pairs(&[
                (
                    CFString::from_static_string("kCGWindowOwnerPID"),
                    CFNumber::from(pid).as_CFType(),
                ),
                (
                    CFString::from_static_string("kCGWindowLayer"),
                    CFNumber::from(layer).as_CFType(),
                ),
                (
                    CFString::from_static_string("kCGWindowNumber"),
                    CFNumber::from(window_id).as_CFType(),
                ),
                (
                    CFString::from_static_string("kCGWindowName"),
                    CFString::from(name).as_CFType(),
                ),
                (
                    CFString::from_static_string("kCGWindowOwnerName"),
                    CFString::from(owner).as_CFType(),
                ),
                (
                    CFString::from_static_string("kCGWindowBounds"),
                    bounds.as_CFType(),
                ),
            ])
        }

        // These fixtures key by literal string ("kCGWindowBounds" etc.) —
        // Apple's own `CGWindowListCopyWindowInfo` output confirms the
        // `kCGWindow*` CFString constants' runtime values are exactly their
        // symbol names (e.g. a real dump shows `kCGWindowOwnerPID = 507;`),
        // so these match what `candidate_from_dict` looks up via the actual
        // native constants.

        #[test]
        fn maps_a_normal_window_including_bounds() {
            let dict = window_dict(
                999,
                0,
                42,
                "",
                "Finder",
                bounds_dict(10.0, 20.0, 300.0, 400.0),
            );
            let candidate = candidate_from_dict(&dict, 1).expect("should map");
            assert_eq!(candidate.left, 10);
            assert_eq!(candidate.top, 20);
            assert_eq!(candidate.right, 310);
            assert_eq!(candidate.bottom, 420);
            assert_eq!(candidate.hwnd_id, 42);
            assert!(!candidate.tool_window);
        }

        #[test]
        fn excludes_windows_owned_by_this_process() {
            let dict = window_dict(
                1234,
                0,
                1,
                "Cognia",
                "Cognia",
                bounds_dict(0.0, 0.0, 200.0, 200.0),
            );
            assert!(candidate_from_dict(&dict, 1234).is_none());
        }

        #[test]
        fn nonzero_layer_marks_the_window_as_tool_window_equivalent() {
            let dict = window_dict(
                999,
                25, // e.g. the menu bar / Spotlight layer
                1,
                "",
                "SystemUIServer",
                bounds_dict(0.0, 0.0, 1920.0, 24.0),
            );
            let candidate = candidate_from_dict(&dict, 1).expect("should map");
            assert!(candidate.tool_window);
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
mod platform {
    use super::WindowCandidate;
    /// No window enumeration on this platform — Wayland has no stable
    /// cross-app window-geometry API (a deliberate security boundary), and
    /// X11-only support was judged not worth the maintenance surface for a
    /// shrinking minority of Linux sessions. Callers see an empty desktop.
    pub fn enumerate() -> Vec<WindowCandidate> {
        Vec::new()
    }
}

/// Scale candidate rects from logical points to tao "physical" pixels for one
/// display's `scale`, for `enumerate_scaled_candidates` (the fleet island
/// compares against tao monitor rects). Exact for candidates on the display
/// whose scale is passed; windows on displays of another scale come out
/// mis-scaled, which that caller tolerates because it only inspects its own
/// display.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn scale_candidates(
    candidates: Vec<WindowCandidate>,
    scale: f64,
) -> Vec<WindowCandidate> {
    if scale == 1.0 {
        return candidates;
    }
    candidates
        .into_iter()
        .map(|c| WindowCandidate {
            left: (c.left as f64 * scale).round() as i32,
            top: (c.top as f64 * scale).round() as i32,
            right: (c.right as f64 * scale).round() as i32,
            bottom: (c.bottom as f64 * scale).round() as i32,
            ..c
        })
        .collect()
}

/// Raw top-level window facts, scaled to physical pixels for `scale`.
///
/// The one seam other subsystems borrow this enumeration through — the fleet
/// island uses it to tell a genuine full-screen Space from a merely maximized
/// window (`fleet/island_space.rs`). Kept here rather than duplicated there so
/// there is exactly one `CGWindowListCopyWindowInfo` / `EnumWindows` call site
/// in the app. Self-owned windows are already excluded by the platform layer
/// on macOS (owner-PID match); on Windows callers must still filter by
/// `hwnd_id` if that matters to them.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn enumerate_scaled_candidates(scale: f64) -> Vec<WindowCandidate> {
    let candidates = platform::enumerate();
    #[cfg(target_os = "macos")]
    let candidates = scale_candidates(candidates, scale);
    #[cfg(not(target_os = "macos"))]
    let _ = scale;
    candidates
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate() -> WindowCandidate {
        WindowCandidate {
            left: 200,
            top: 300,
            right: 600,
            bottom: 800,
            visible: true,
            minimized: false,
            cloaked: false,
            tool_window: false,
            hwnd_id: 1,
        }
    }

    #[test]
    fn scale_candidates_converts_points_to_physical_pixels() {
        let scaled = scale_candidates(vec![candidate()], 2.0);
        assert_eq!(scaled[0].left, 400);
        assert_eq!(scaled[0].top, 600);
        assert_eq!(scaled[0].right, 1200);
        assert_eq!(scaled[0].bottom, 1600);
        // 1.0 scale is an identity pass-through.
        let same = scale_candidates(vec![candidate()], 1.0);
        assert_eq!(same[0].left, 200);
    }

    // Only the fallback stub (non-Windows, non-macOS) returns an empty list —
    // Windows and macOS have real window-enumeration backends. Gate this to
    // exactly the stub platform, mirroring the stub `mod platform` cfg above.
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    #[test]
    fn enumerate_is_empty_on_stub_platforms() {
        assert!(platform::enumerate().is_empty());
    }
}
