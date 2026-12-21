// Shared first-paint reveal for the transparent desktop overlay windows (pet
// figure, pet card, fleet island, tray panel). Rust creates these windows
// `visible(false)` and never shows them on the create path, because on Windows
// a `transparent(true)` window shown before its WebView commits a first paint
// renders an opaque (black) rectangle until a recomposite — the "invisible /
// black until I click it" bug. The renderer calls this after mount; two rAFs
// (layout, then post-commit) guarantee the transparent, background-free frame
// is on screen before the window appears. Mirrors the main window's
// `WindowShowInitializer` contract.
//
// Every overlay uses it, so it lives in the foundation layer beside the window
// role (`lib/platform/window-role.ts`) rather than in one feature (ADR-0250 §14).

import { isTauri } from "@/lib/platform/detect"
import { isMacPlatform } from "@/lib/tauri/os"
import { revealIslandWindow, revealPetCard, revealPetWindow } from "@/lib/tauri/overlay-windows"
import { revealTrayPanel } from "@/lib/tauri/tray-panel"
import { getWindowRole } from "@/lib/platform/window-role"

export interface OverlayWindowRevealOptions {
  /**
   * Also focus the window right after showing it. The tray panel needs this:
   * its native blur-to-close handler (Rust `WindowEvent::Focused(false)`) can
   * only fire once the window has held focus, exactly like a context menu.
   */
  focus?: boolean
}

/**
 * Schedule the current overlay window's reveal after its first painted frame.
 * Returns a cancel function for the effect cleanup. No-op off Tauri (web /
 * tests never open these windows).
 *
 * Windows transparent-window quirk (tauri-apps/tauri#8632, #10318): a frameless
 * `transparent(true)` window composites OPAQUE (black) until its surface is
 * invalidated by a resize — the "black until I resize / click" bug. After
 * showing, nudge the physical height by 1px and restore it to force the
 * transparent recomposite immediately. The pet figure's window is created
 * `resizable(false)`, which pins min=max and clamps a programmatic resize, so
 * briefly re-enable resizing across the nudge. Awaiting each step round-trips
 * through the OS event loop, so the two resizes aren't coalesced into a no-op.
 * Restoring the exact size + `resizable(false)` leaves the layout untouched.
 */
export function scheduleOverlayWindowReveal(options: OverlayWindowRevealOptions = {}): () => void {
  if (!isTauri()) return () => {}
  let raf1 = 0
  let raf2 = 0
  let cancelled = false
  const reveal = () => {
    void (async () => {
      try {
        if (cancelled) return
        if (isMacPlatform()) {
          const role = getWindowRole()
          if (role === "island") {
            await revealIslandWindow(Boolean(options.focus))
          } else if (role === "tray-panel") {
            await revealTrayPanel(Boolean(options.focus))
          } else if (role === "overlay") {
            await revealPetWindow(Boolean(options.focus))
          } else if (role === "pet-card") {
            // Whether the card takes focus was decided when it was opened.
            await revealPetCard()
          }
          return
        }
        const [{ getCurrentWindow }, { PhysicalSize }] = await Promise.all([
          import("@tauri-apps/api/window"),
          import("@tauri-apps/api/dpi"),
        ])
        if (cancelled) return
        const win = getCurrentWindow()
        const role = getWindowRole()
        if (role === "overlay" || role === "pet-card") {
          // The pet figure and the pet card show through their native owner
          // on every platform: it checks the open generation first, so a
          // close that landed between the open and this frame wins instead of
          // being revealed here, and it records the first paint (a second
          // open racing the build then leaves the reveal to this call).
          const shown =
            role === "overlay"
              ? await revealPetWindow(Boolean(options.focus))
              : await revealPetCard()
          if (!shown || cancelled) return
          // A cancelled generation shows nothing; there is no surface to
          // recomposite, and resizing a hidden window could flash it.
          if (!(await win.isVisible())) return
        } else {
          await win.show()
          if (options.focus) await win.setFocus()
        }
        const size = await win.innerSize()
        if (cancelled) return
        await win.setResizable(true)
        await win.setSize(new PhysicalSize(size.width, size.height + 1))
        await win.setSize(new PhysicalSize(size.width, size.height))
        // The card is the one overlay the person resizes.
        await win.setResizable(role === "pet-card")
      } catch {
        // Best-effort: if the reveal fails the window stays hidden, and
        // re-toggling it reopens via the already-painted re-show path.
      }
    })()
  }
  // A hidden macOS NSPanel may not receive animation frames until it is made
  // visible, creating a deadlock with the renderer-driven reveal. The native
  // panel path has no Windows transparent-surface resize requirement, so a
  // post-effect microtask is sufficient and remains cancellable on unmount.
  if (isMacPlatform()) {
    queueMicrotask(reveal)
    return () => {
      cancelled = true
    }
  }
  raf1 = requestAnimationFrame(() => {
    raf2 = requestAnimationFrame(reveal)
  })
  return () => {
    cancelled = true
    cancelAnimationFrame(raf1)
    cancelAnimationFrame(raf2)
  }
}
