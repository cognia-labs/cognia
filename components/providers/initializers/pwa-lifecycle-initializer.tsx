"use client"

import { useEffect } from "react"
import { toast } from "sonner"

import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { attachInstallListeners, setPwaUpdateStatus } from "@/lib/pwa/install-state"
import { detectPlatform } from "@/lib/platform/detect"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { loggers } from "@cognia/logging"

/**
 * PWA lifecycle wiring for the web shell (web only — no-ops elsewhere):
 *
 * - attaches the `beforeinstallprompt` / `appinstalled` capture in
 *   `lib/pwa/install-state`. Mounted inside `LocaleGate` but ABOVE
 *   `AccountGate` in `app/layout.tsx`: the prompt event is single-shot and
 *   can fire while a locked vault still holds the gate closed — missing it
 *   strands the install button until reload.
 * - reports `app.pwa.installed` when the browser confirms an install.
 * - toasts when a NEW service worker takes over an already-controlled page
 *   (`skipWaiting` swap = a shipped update), so the silent version change is
 *   at least legible. The first activation (no previous controller) is not
 *   an update and does not toast. The toast is translated from the full
 *   catalog on demand: above `AccountGate` only the startup messages are
 *   loaded, and they carry no `settings` namespace.
 */
export function PwaLifecycleInitializer() {
  useEffect(() => {
    if (detectPlatform() !== "web") return
    const detach = attachInstallListeners()
    // The export is shared with Tauri. Only the browser may install a network
    // worker; a native window must keep loading its packaged local assets.
    type WaitingWorkerLike = { postMessage?: (message: unknown) => void }
    type WaitingEventLike = { sw?: WaitingWorkerLike }
    type SerwistWindow = {
      register: () => Promise<unknown>
      addEventListener?: (type: string, listener: (event?: WaitingEventLike) => void) => void
      removeEventListener?: (type: string, listener: (event?: WaitingEventLike) => void) => void
      messageSkipWaiting?: () => void
    }
    const container = "serviceWorker" in navigator ? navigator.serviceWorker : null
    let hadController = container?.controller != null
    const serwist = (window as Window & { serwist?: SerwistWindow }).serwist
    let disposed = false
    let reloadRequested = false

    const notifiedWorkers = new WeakSet<object>()
    let notifiedWithoutRef = false
    let pendingWaitingWorker: WaitingWorkerLike | undefined
    const activateWaiting = async () => {
      // Only arm reloadRequested when a live waiting worker actually accepts
      // SKIP_WAITING. If another tab already activated the update, reload
      // directly instead of leaving reloadRequested armed for a later update.
      if (typeof container?.getRegistration === "function") {
        try {
          const registration = await container.getRegistration()
          if (disposed) return
          if (registration?.waiting?.postMessage) {
            pendingWaitingWorker = registration.waiting
            reloadRequested = true
            registration.waiting.postMessage({ type: "SKIP_WAITING" })
            return
          }
          if (registration) {
            // Registration resolved with no waiting worker left (e.g. another tab
            // already activated it): reload directly rather than arming a stale reloadRequested.
            pendingWaitingWorker = undefined
            window.location.reload()
            return
          }
        } catch {
          // Fall through to cached waiting worker or serwist helper.
        }
      }
      if (disposed) return
      if (pendingWaitingWorker?.postMessage) {
        reloadRequested = true
        pendingWaitingWorker.postMessage({ type: "SKIP_WAITING" })
        return
      }
      if (serwist?.messageSkipWaiting) {
        reloadRequested = true
        serwist.messageSkipWaiting()
        return
      }
      window.location.reload()
    }
    const notifyWaitingWorker = (
      worker?: WaitingWorkerLike,
      options: { fromInitialProbe?: boolean } = {}
    ) => {
      if (disposed) return
      if (worker) {
        pendingWaitingWorker = worker
        if (notifiedWorkers.has(worker)) return
        notifiedWorkers.add(worker)
        if (options.fromInitialProbe && notifiedWithoutRef) {
          notifiedWithoutRef = false
          return
        }
        notifiedWithoutRef = false
      } else {
        if (pendingWaitingWorker && notifiedWorkers.has(pendingWaitingWorker)) return
        if (notifiedWithoutRef) return
        notifiedWithoutRef = true
      }
      // Surface waiting state synchronously so About/InstallAppCard reflects
      // the waiting worker even while the runtime i18n catalog loads.
      setPwaUpdateStatus("waiting", activateWaiting)
      void getRuntimeTranslator("settings.about.install").then((t) => {
        if (disposed) return
        toast.info(t("updateWaiting"), {
          id: "pwa-update-waiting",
          duration: Infinity,
          action: {
            label: t("reloadNow"),
            onClick: () => {
              void activateWaiting()
            },
          },
        })
      })
    }
    const onWaiting = (event?: WaitingEventLike) => {
      notifyWaitingWorker(event?.sw)
    }
    serwist?.addEventListener?.("waiting", onWaiting)

    void serwist?.register().catch((error: unknown) => {
      loggers.shell.warn("PWA worker registration failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    })

    const onInstalled = () => void trackEvent("app.pwa.installed", {})
    window.addEventListener("appinstalled", onInstalled)

    if (hadController && typeof container?.getRegistration === "function") {
      void container
        .getRegistration()
        .then((registration) => {
          if (disposed) return
          if (registration?.waiting) {
            notifyWaitingWorker(registration.waiting, { fromInitialProbe: true })
          }
        })
        .catch(() => undefined)
    }
    const onControllerChange = () => {
      if (disposed) return
      // Clear previous waiting-cycle state so a subsequent update notifies and activates cleanly.
      pendingWaitingWorker = undefined
      notifiedWithoutRef = false
      if (reloadRequested) {
        reloadRequested = false
        window.location.reload()
        return
      }
      if (hadController) {
        setPwaUpdateStatus("ready", () => window.location.reload())
        void getRuntimeTranslator("settings.about.install").then((t) => {
          if (disposed) return
          toast.info(t("updateReady"), {
            id: "pwa-update-ready",
            action: {
              label: t("reloadNow"),
              onClick: () => {
                window.location.reload()
              },
            },
          })
        })
      }
      hadController = true
    }
    container?.addEventListener("controllerchange", onControllerChange)

    return () => {
      disposed = true
      setPwaUpdateStatus("idle", null)
      detach()
      serwist?.removeEventListener?.("waiting", onWaiting)
      window.removeEventListener("appinstalled", onInstalled)
      container?.removeEventListener("controllerchange", onControllerChange)
    }
  }, [])

  return null
}

export default PwaLifecycleInitializer
