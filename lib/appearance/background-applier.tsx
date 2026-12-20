"use client"

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useTheme } from "next-themes"
import { useSettingsStore } from "@/stores/settings"
import { useAccountStore } from "@/stores/account/account-store"
import { ensureBootCapability } from "@/lib/boot/capabilities"
import { applyUserCss } from "@/lib/appearance/custom-css/apply"
import {
  disposeUrl,
  resolveSourceToCss,
  sameWallpaperSource,
} from "@/lib/appearance/wallpaper-storage"
import { BG_VARS, resolveBackgroundFit, toBackgroundImage } from "@/lib/appearance/background-fit"
import {
  crossfadeToLayer,
  fadeToImage,
  normalizeToSingleLayer,
  rampDissolveBlur,
  writeTransitionTiming,
} from "@/lib/appearance/background-layers"
import { planTransition } from "@/lib/appearance/wallpaper-transition"
import { prefersReducedMotion } from "@/lib/appearance/reduced-motion"
import { DEFAULT_WALLPAPER_ROTATION } from "@cognia/plugin-contract/types/appearance/wallpaper-rotation"
import {
  findActiveWallpaper,
  isBuiltinPresetId,
  resolveEffectiveWallpaperId,
  withAllWallpapers,
} from "@/lib/appearance/presets"
import { getWindowRole, isSecondaryOverlayRole } from "@/lib/platform/window-role"
import { useWallpaperRotation } from "@/hooks/appearance/use-wallpaper-rotation"
import { writeLockScreenPreferences } from "@/lib/appearance/lock-screen-preferences"
import { DEFAULT_LOCK_SCREEN } from "@cognia/plugin-contract/types/appearance/lock-screen"
import { useDailyWallpaper } from "@/hooks/appearance/use-daily-wallpaper"
import { useWallpaperLegibility } from "@/hooks/appearance/use-wallpaper-legibility"
import { isLegibilityGuardOn } from "@/lib/appearance/wallpaper-legibility"
import {
  listPluginWallpapers,
  subscribePluginWallpapers,
} from "@cognia/plugin-contract/lib/plugin/bridge/wallpaper-bridge"
import type { BackgroundSettings, Wallpaper } from "@cognia/plugin-contract/types/appearance/index"

/** Body data attributes the appearance module owns. globals.css selectors key off these. */
const ATTR_ENABLED = "data-bg-enabled"
const ATTR_SCOPE = "data-bg-scope"
const ATTR_SCRIM = "data-bg-scrim"

/** CSS variables the body::before pseudo-element reads. */
const VAR_IMAGE = BG_VARS.image
const VAR_BLUR = BG_VARS.blur
const VAR_OPACITY = BG_VARS.opacity
const VAR_POSITION = BG_VARS.position
const VAR_SIZE = BG_VARS.size
const VAR_REPEAT = BG_VARS.repeat

const EMPTY_PLUGIN_WALLPAPERS: Wallpaper[] = []
const getServerPluginWallpapers = () => EMPTY_PLUGIN_WALLPAPERS

/**
 * Mounts at the root layout and keeps the document in sync with the user's
 * background + custom-CSS preferences. Renders nothing visible — its only
 * effect is on `<html>` / `<body>` attributes and CSS variables.
 */
export function BackgroundApplier(): null {
  const background = useSettingsStore((s) => s.background)
  const wallpapers = useSettingsStore((s) => s.wallpapers)
  const customCss = useSettingsStore((s) => s.customCss)
  const customCssEnabled = useSettingsStore((s) => s.customCssEnabled)
  const customCssScope = useSettingsStore((s) => s.customCssScope)
  const lockScreen = useSettingsStore((s) => s.lockScreen)
  const localAccountId = useAccountStore((s) => s.unlockedAccountId)
  const { resolvedTheme } = useTheme()
  const variant: "light" | "dark" | undefined =
    resolvedTheme === "light" ? "light" : resolvedTheme === "dark" ? "dark" : undefined

  const pluginWallpapers = useSyncExternalStore(
    subscribePluginWallpapers,
    listPluginWallpapers,
    getServerPluginWallpapers
  )

  // The carousel timer and the daily-wallpaper scheduler.
  useWallpaperRotation()
  useDailyWallpaper()

  // Pair the currently painted CSS string with the wallpaper id that produced
  // it. On a wallpaper switch, `activeWallpaper` updates synchronously while
  // `resolveSourceToCss` runs asynchronously; passing the old image's CSS
  // alongside the new wallpaper id used to decode the old image and cache its
  // analysis under the new wallpaper's key.
  const [painted, setPainted] = useState<{ id: string; css: string } | null>(null)
  const { enabled: bgEnabled, activeId, activeIds } = background
  const effectiveActiveId = resolveEffectiveWallpaperId(
    { enabled: bgEnabled, activeId, activeIds },
    variant
  )
  const activeWallpaper = useMemo(
    () =>
      findActiveWallpaper(
        { enabled: bgEnabled, activeId, activeIds },
        wallpapers,
        pluginWallpapers,
        variant
      ),
    [bgEnabled, activeId, activeIds, wallpapers, pluginWallpapers, variant]
  )

  // When a persisted plugin wallpaper is selected under an on-demand boot
  // profile, request `plugin-runtime` so its contribution registers and paints.
  useEffect(() => {
    if (bgEnabled && effectiveActiveId?.startsWith("plugin-") && !activeWallpaper) {
      void ensureBootCapability("plugin-runtime").catch(() => undefined)
    }
  }, [bgEnabled, effectiveActiveId, activeWallpaper])

  const matchedPaintedCss =
    painted && activeWallpaper && painted.id === activeWallpaper.id ? painted.css : null

  // Automatic readability protection: caps the layer's opacity at the highest
  // image weight that keeps theme text legible over this wallpaper.
  useWallpaperLegibility({
    wallpaper: activeWallpaper,
    blurPx: background.blurPx,
    guard: isLegibilityGuardOn(background),
    paintedCss: matchedPaintedCss,
  })

  const lastUrlRef = useRef<string | null>(null)
  const paintedIdRef = useRef<string | null>(null)
  const paintedSourceRef = useRef<Wallpaper["source"] | null>(null)
  const pendingRef = useRef<Array<() => void>>([])

  useEffect(() => {
    if (typeof document === "undefined") return
    const body = document.body
    let cancelled = false

    void applyBackground({
      background,
      variant,
      wallpapers,
      pluginWallpapers,
      previousId: paintedIdRef.current,
      paintedSource: paintedSourceRef.current,
      paintedCssValue: lastUrlRef.current,
      cancelPending: () => {
        for (const cancel of pendingRef.current) cancel()
        pendingRef.current = []
      },
      registerPending: (cancel) => pendingRef.current.push(cancel),
      onApplied: (cssValue, paintedId, source) => {
        if (lastUrlRef.current && lastUrlRef.current !== cssValue) {
          disposeUrl(lastUrlRef.current)
        }
        lastUrlRef.current = cssValue
        paintedIdRef.current = paintedId
        paintedSourceRef.current = source
        setPainted(cssValue && paintedId ? { id: paintedId, css: cssValue } : null)
      },
      isCancelled: () => cancelled,
    }).catch((err) => {
      console.warn("BackgroundApplier failed", err)
      body.setAttribute(ATTR_ENABLED, "false")
    })

    return () => {
      cancelled = true
    }
  }, [background, variant, wallpapers, pluginWallpapers])

  useEffect(() => {
    const pending = pendingRef
    return () => {
      for (const cancel of pending.current) cancel()
      pending.current = []
    }
  }, [])

  useEffect(() => {
    applyUserCss(customCss, customCssEnabled, customCssScope)
  }, [customCss, customCssEnabled, customCssScope])

  // Mirror the lock-screen appearance (plus the minimal descriptor(s) of any
  // non-builtin wallpaper referenced by activeId or pinnedWallpaperId) under
  // an account-isolated key so the locked screen can resolve custom gradients,
  // uploaded images, and plugin wallpapers without leaking across accounts.
  useEffect(() => {
    if (!localAccountId) return
    const resolvedSettings = { ...DEFAULT_LOCK_SCREEN, ...(lockScreen ?? {}) }
    const activeWallpaperId = background.enabled ? effectiveActiveId : null
    const neededIds = new Set<string>()
    if (activeWallpaperId && !isBuiltinPresetId(activeWallpaperId)) {
      neededIds.add(activeWallpaperId)
    }
    if (
      resolvedSettings.pinnedWallpaperId &&
      !isBuiltinPresetId(resolvedSettings.pinnedWallpaperId)
    ) {
      neededIds.add(resolvedSettings.pinnedWallpaperId)
    }
    const gallery = neededIds.size > 0 ? withAllWallpapers(wallpapers, pluginWallpapers) : []
    const mirroredWallpapers = gallery.filter((w) => neededIds.has(w.id))

    writeLockScreenPreferences(localAccountId, {
      settings: resolvedSettings,
      activeWallpaperId,
      wallpapers: mirroredWallpapers,
    })
  }, [
    localAccountId,
    lockScreen,
    background.enabled,
    effectiveActiveId,
    wallpapers,
    pluginWallpapers,
  ])

  return null
}

interface ApplyArgs {
  background: BackgroundSettings
  variant?: "light" | "dark"
  wallpapers: Wallpaper[]
  pluginWallpapers: Wallpaper[]
  previousId: string | null
  paintedSource: Wallpaper["source"] | null
  paintedCssValue: string | null
  cancelPending: () => void
  registerPending: (cancel: () => void) => void
  onApplied: (
    cssValue: string | null,
    paintedId: string | null,
    source: Wallpaper["source"] | null
  ) => void
  isCancelled: () => boolean
}

async function applyBackground(args: ApplyArgs): Promise<void> {
  const {
    background,
    variant,
    wallpapers,
    pluginWallpapers,
    previousId,
    paintedSource,
    paintedCssValue,
    cancelPending,
    registerPending,
    onApplied,
    isCancelled,
  } = args
  const body = document.body

  const role = getWindowRole()
  if (isSecondaryOverlayRole(role)) {
    disableBackground(body)
    onApplied(null, null, null)
    return
  }

  const effectiveId = resolveEffectiveWallpaperId(background, variant)
  if (!background.enabled || !effectiveId) {
    disableBackground(body)
    onApplied(null, null, null)
    return
  }

  const list = withAllWallpapers(wallpapers, pluginWallpapers)
  const wallpaper = list.find((w) => w.id === effectiveId)
  if (!wallpaper) {
    disableBackground(body)
    onApplied(null, null, null)
    return
  }

  let cssValue = paintedCssValue
  if (
    paintedSource === null ||
    cssValue === null ||
    !sameWallpaperSource(paintedSource, wallpaper.source)
  ) {
    cssValue = await resolveSourceToCss(wallpaper.source)
    if (isCancelled()) {
      disposeUrl(cssValue)
      return
    }
  }
  cancelPending()

  const isImageSource = wallpaper.source.kind === "image"
  const needsScrim = isImageSource && background.opacity < 0.5

  const rotation = { ...DEFAULT_WALLPAPER_ROTATION, ...(background.rotation ?? {}) }
  const plan = planTransition({
    rotation,
    scrimActive: needsScrim,
    reducedMotion: prefersReducedMotion(),
  })

  const isSwap = previousId !== null && previousId !== effectiveId
  const animate = isSwap && rotation.enabled && plan.effective !== "none"

  body.style.setProperty(VAR_BLUR, `${background.blurPx}px`)
  body.style.setProperty(VAR_OPACITY, `${background.opacity}`)
  body.style.setProperty(BG_VARS.fade, "1")
  const paint = toBackgroundImage(cssValue)
  const fit = resolveBackgroundFit(background.position, background.focalX, background.focalY)
  body.style.setProperty(VAR_POSITION, fit.position)
  body.style.setProperty(VAR_SIZE, fit.size)
  body.style.setProperty(VAR_REPEAT, fit.repeat)
  body.setAttribute(ATTR_ENABLED, "true")
  body.setAttribute(ATTR_SCOPE, background.scope)
  body.setAttribute("data-bg-kind", isImageSource ? "image" : wallpaper.source.kind)

  if (!animate) {
    normalizeToSingleLayer(body)
    body.style.setProperty(VAR_IMAGE, paint)
  } else if (plan.twoLayer) {
    if (plan.effective === "dissolve") {
      registerPending(rampDissolveBlur({ body, plan, restoreBlurPx: background.blurPx }))
    }
    crossfadeToLayer({ body, cssValue: paint, plan })
  } else {
    registerPending(fadeToImage({ body, cssValue: paint, plan }))
  }

  if (!animate) writeTransitionTiming({ body, plan: { ...plan, durationMs: 0 } })

  applyScrim(body, { needsScrim, scope: background.scope })

  onApplied(cssValue, effectiveId, wallpaper.source)
}

function disableBackground(body: HTMLElement): void {
  body.setAttribute(ATTR_ENABLED, "false")
  body.removeAttribute(ATTR_SCOPE)
  clearScrim(body)
  normalizeToSingleLayer(body)
}

function clearScrim(body: HTMLElement): void {
  body.removeAttribute(ATTR_SCRIM)
  document.querySelectorAll("[data-bg-target]").forEach((el) => {
    el.removeAttribute(ATTR_SCRIM)
  })
}

function applyScrim(
  body: HTMLElement,
  args: { needsScrim: boolean; scope: BackgroundSettings["scope"] }
): void {
  clearScrim(body)
  if (!args.needsScrim) return
  if (args.scope === "all") {
    body.setAttribute(ATTR_SCRIM, "true")
    return
  }
  // `global` ("Main content") excludes the sidebar target, matching globals.css.
  const selector =
    args.scope === "global"
      ? '[data-bg-target]:not([data-bg-target="sidebar"])'
      : `[data-bg-target="${args.scope}"]`
  document.querySelectorAll(selector).forEach((el) => {
    el.setAttribute(ATTR_SCRIM, "true")
  })
}

/** Exposed for tests. */
export const __INTERNALS__ = {
  ATTR_ENABLED,
  ATTR_SCOPE,
  ATTR_SCRIM,
  VAR_IMAGE,
  VAR_BLUR,
  VAR_OPACITY,
  VAR_POSITION,
  VAR_SIZE,
  VAR_REPEAT,
}
