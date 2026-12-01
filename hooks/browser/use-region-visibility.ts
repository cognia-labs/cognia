"use client"

import { type RefObject, useEffect, useState } from "react"

const MODAL_OVERLAY_SLOTS = [
  "alert-dialog-overlay",
  "dialog-overlay",
  "drawer-overlay",
  "sheet-overlay",
]
const GENERIC_MODAL_SELECTOR =
  'dialog[open],[role="dialog"][aria-modal="true"],[role="alertdialog"][aria-modal="true"]'
const NEXT_PORTAL_SELECTOR = "nextjs-portal"
const NEXT_MODAL_SELECTOR = "[data-nextjs-dialog-overlay],[data-nextjs-dialog]"
const GENERIC_FLOATING_SELECTOR =
  '[role="dialog"]:not([aria-modal="true"]),[role="alertdialog"]:not([aria-modal="true"]),[data-sonner-toast]'

const FLOATING_OVERLAY_SLOTS = [
  "combobox-content",
  "context-menu-content",
  "context-menu-sub-content",
  "dropdown-menu-content",
  "dropdown-menu-sub-content",
  "hover-card-content",
  "menubar-content",
  "menubar-sub-content",
  "navigation-menu-content",
  "popover-content",
  "select-content",
  "tooltip-content",
]

const MODAL_OVERLAY_SELECTOR = `${MODAL_OVERLAY_SLOTS.map(
  (slot) => `[data-slot="${slot}"]:not([data-state="closed"])`
).join(",")},${GENERIC_MODAL_SELECTOR},${NEXT_MODAL_SELECTOR}`

const FLOATING_OVERLAY_SELECTOR = `${FLOATING_OVERLAY_SLOTS.map(
  (slot) => `[data-slot="${slot}"]:not([data-state="closed"])`
).join(",")},${GENERIC_FLOATING_SELECTOR}`

const OBSERVED_OVERLAY_SLOT_SELECTOR = [...MODAL_OVERLAY_SLOTS, ...FLOATING_OVERLAY_SLOTS]
  .map((slot) => `[data-slot="${slot}"]`)
  .join(",")

const OBSERVED_OVERLAY_SELECTOR = `${OBSERVED_OVERLAY_SLOT_SELECTOR},dialog,[role="dialog"],[role="alertdialog"],${NEXT_MODAL_SELECTOR},[data-sonner-toast]`

function rectsOverlap(a: DOMRect, b: DOMRect): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

function containsNextPortal(node: Node): boolean {
  return (
    node instanceof Element &&
    (node.matches(NEXT_PORTAL_SELECTOR) ||
      (node.childElementCount > 0 && node.querySelector(NEXT_PORTAL_SELECTOR) !== null))
  )
}

function isOverlayVisible(overlay: Element): boolean {
  for (let node: Element | null = overlay; node; node = node.parentElement) {
    if (
      node.matches(
        '[hidden],[aria-hidden="true"],[data-state="closed"],[data-rendered="false"],[data-visible="false"],[data-removed="true"]'
      )
    ) {
      return false
    }
    const style = getComputedStyle(node)
    if (style.display === "none" || style.visibility === "hidden") return false
  }
  return true
}

/**
 * Whether a reserved region is genuinely visible on screen.
 *
 * The native embedded webview floats above the React layer and cannot be
 * clipped by CSS (see `src-tauri/src/browser/embedded.rs`), so it must be
 * parked off-screen the moment its region stops being visible — otherwise the
 * always-on-top webview keeps covering whatever is now on screen and eats all
 * input, which reads as the app "freezing". This hook watches the ways a
 * region stops being visible without unmounting:
 *
 *  - **scrolled off / collapsed / route hidden** → `IntersectionObserver`
 *    (occlusion by *layout*).
 *  - **window backgrounded / minimized** → `document.visibilityState`.
 *  - **covered by a modal** → Radix Dialog/Sheet/command-palette mark the rest
 *    of the app `aria-hidden="true"` / `inert` when open, so an ancestor match
 *    means an overlay is on top. Their explicit overlay elements are also
 *    watched because not every Radix composition marks the region's ancestor.
 *  - **covered by a floating portal** → Tooltip and Select are intentionally
 *    non-modal, as are Popover and the menu primitives, so they do not mark the
 *    app inert. Their portal rect must be compared with the reserved region;
 *    otherwise the native webview paints above the popup and makes it look as
 *    though it instantly closed. Non-modal consent dialogs and Sonner toasts
 *    use the same overlap check.
 *  - **Next.js dev overlay** → its persistent `nextjs-portal` has an open
 *    shadow root, which document queries and observers cannot see through.
 *    Watch that root too, without treating the idle dev indicator as a modal.
 */
export function useRegionVisibility(ref: RefObject<HTMLElement | null>): boolean {
  const [visible, setVisible] = useState(true)

  useEffect(() => {
    const el = ref.current
    if (!el) return

    let onScreen = true
    const shadowObservers = new Map<ShadowRoot, MutationObserver>()
    // Track live overlay elements in `document.body` so high-frequency DOM
    // mutations (e.g. streaming chat output or CSS transitions) do not rescan
    // the entire document when no overlay is affected.
    const mountedOverlays = new Set<Element>(
      document.body.querySelectorAll(OBSERVED_OVERLAY_SELECTOR)
    )
    const trackSubtree = (node: Node, add: boolean): boolean => {
      if (!(node instanceof Element)) return false
      let matched = false
      if (node.matches(OBSERVED_OVERLAY_SELECTOR)) {
        if (add) mountedOverlays.add(node)
        else mountedOverlays.delete(node)
        matched = true
      }
      if (node.childElementCount > 0) {
        for (const found of node.querySelectorAll(OBSERVED_OVERLAY_SELECTOR)) {
          if (add) mountedOverlays.add(found)
          else mountedOverlays.delete(found)
          matched = true
        }
      }
      return matched
    }
    const containsAnyMountedOverlay = (target: Node): boolean => {
      if (mountedOverlays.size === 0) return false
      for (const overlay of mountedOverlays) {
        if (!overlay.isConnected) {
          mountedOverlays.delete(overlay)
          continue
        }
        if (target.contains(overlay)) return true
      }
      return false
    }
    const overlays = (selector: string): Element[] => {
      const result: Element[] = []
      for (const overlay of mountedOverlays) {
        if (!overlay.isConnected) {
          mountedOverlays.delete(overlay)
          continue
        }
        if (overlay.matches(selector)) result.push(overlay)
      }
      for (const root of shadowObservers.keys()) {
        for (const overlay of root.querySelectorAll(selector)) result.push(overlay)
      }
      return result
    }
    const coveredByModalOverlay = () =>
      overlays(MODAL_OVERLAY_SELECTOR).some(
        (overlay) => !overlay.contains(el) && isOverlayVisible(overlay)
      )
    const coveredByFloatingOverlay = () => {
      const matching = overlays(FLOATING_OVERLAY_SELECTOR)
      if (matching.length === 0) return false
      const regionRect = el.getBoundingClientRect()
      return matching.some(
        (overlay) =>
          !overlay.contains(el) &&
          isOverlayVisible(overlay) &&
          rectsOverlap(regionRect, overlay.getBoundingClientRect())
      )
    }
    const occluded = () =>
      !!el.closest('[aria-hidden="true"],[inert]') ||
      coveredByModalOverlay() ||
      coveredByFloatingOverlay()
    const windowVisible = () =>
      typeof document === "undefined" || document.visibilityState !== "hidden"
    const evaluate = () => setVisible(onScreen && windowVisible() && !occluded())

    const syncShadowObservers = () => {
      if (typeof MutationObserver === "undefined") return
      const roots = new Set(
        Array.from(document.querySelectorAll(NEXT_PORTAL_SELECTOR))
          .map((portal) => portal.shadowRoot)
          .filter((root): root is ShadowRoot => root !== null)
      )
      for (const [root, observer] of shadowObservers) {
        if (!roots.has(root)) {
          observer.disconnect()
          shadowObservers.delete(root)
        }
      }
      for (const root of roots) {
        if (shadowObservers.has(root)) continue
        const observer = new MutationObserver(evaluate)
        observer.observe(root, { subtree: true, childList: true, attributes: true })
        shadowObservers.set(root, observer)
      }
    }
    syncShadowObservers()

    let io: IntersectionObserver | null = null
    if (typeof IntersectionObserver !== "undefined") {
      io = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1]
          if (entry) onScreen = entry.isIntersecting && entry.intersectionRatio > 0
          evaluate()
        },
        { threshold: 0 }
      )
      io.observe(el)
    }

    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            let portalsChanged = false
            let affectsOcclusion = false
            for (const record of records) {
              if (record.type === "childList") {
                for (const node of record.addedNodes) {
                  if (!portalsChanged && containsNextPortal(node)) portalsChanged = true
                  if (trackSubtree(node, true)) affectsOcclusion = true
                }
                for (const node of record.removedNodes) {
                  if (!portalsChanged && containsNextPortal(node)) portalsChanged = true
                  if (trackSubtree(node, false)) affectsOcclusion = true
                }
                continue
              }
              const target = record.target
              if (record.attributeName === "role") {
                if (target instanceof Element) {
                  const isOverlay = target.matches(OBSERVED_OVERLAY_SELECTOR)
                  const wasOverlay = mountedOverlays.has(target)
                  if (isOverlay) mountedOverlays.add(target)
                  else mountedOverlays.delete(target)
                  if (isOverlay || wasOverlay) affectsOcclusion = true
                }
                continue
              }
              if (record.attributeName === "aria-hidden" || record.attributeName === "inert") {
                if (target.contains(el) || containsAnyMountedOverlay(target)) {
                  affectsOcclusion = true
                }
                continue
              }
              if (record.attributeName === "open" || record.attributeName === "aria-modal") {
                if (target instanceof Element && mountedOverlays.has(target)) {
                  affectsOcclusion = true
                }
                continue
              }
              if (containsAnyMountedOverlay(target)) affectsOcclusion = true
            }
            if (portalsChanged) syncShadowObservers()
            if (portalsChanged || affectsOcclusion) evaluate()
          })
        : null
    mo?.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "aria-hidden",
        "aria-modal",
        "class",
        "data-rendered",
        "data-removed",
        "data-state",
        "data-visible",
        "hidden",
        "inert",
        "open",
        "role",
        "style",
      ],
    })

    document.addEventListener("visibilitychange", evaluate)

    evaluate()

    return () => {
      io?.disconnect()
      mo?.disconnect()
      for (const observer of shadowObservers.values()) observer.disconnect()
      document.removeEventListener("visibilitychange", evaluate)
    }
  }, [ref])

  return visible
}
