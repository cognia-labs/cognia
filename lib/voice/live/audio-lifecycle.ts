/**
 * Cross-platform audio & app lifecycle monitor for Live Voice (PG5).
 *
 * Watches two platform signals through Cognia's foundation wrappers and Web APIs:
 * 1. Foreground/background transitions (`lib/capacitor/app.ts:subscribeAppStateChange`,
 *    which bridges Capacitor `appStateChange`/`pause`/`resume` on mobile and
 *    `document.visibilitychange` on web/Tauri).
 * 2. Audio input route changes (`navigator.mediaDevices` `"devicechange"`),
 *    detecting Bluetooth/headset connect/disconnect and whether the active
 *    selected device disappeared so the controller can rebind cleanly.
 *
 * OS-level track mute/unmute (phone call, Siri, audio focus loss) is wired
 * directly from `MicCapture.onTrackMuteChange` into the controller alongside
 * this monitor.
 */

import { subscribeAppStateChange, type Unsubscribe } from "@/lib/capacitor/app"

export type LiveVoiceAudioLifecyclePhase =
  "active" | "backgrounded" | "interrupted" | "route-changed"

export interface LiveVoiceAudioLifecycleInfo {
  phase: LiveVoiceAudioLifecyclePhase
  reason?: "background" | "os-interruption" | "device-lost" | "route-changed"
  routeLabel?: string
  updatedAt: number
}

export interface LiveVoiceAudioRouteChangeEvent {
  /** True when the explicitly selected input device id is no longer present. */
  activeDeviceLost: boolean
  /** Label of the active or default input route when exposed by the browser. */
  routeLabel?: string
  /** Current audioinput device ids after the change. */
  deviceIds: string[]
  /** True when the explicitly selected output sink device id is no longer present. */
  activeOutputDeviceLost?: boolean
  /** Label of the active or default output route when exposed by the browser. */
  outputRouteLabel?: string
  /** Current audiooutput device ids after the change. */
  outputDeviceIds?: string[]
}

export interface MediaDevicesLifecycleLike {
  addEventListener?(type: "devicechange", listener: () => void): void
  removeEventListener?(type: "devicechange", listener: () => void): void
  enumerateDevices?(): Promise<Array<{ kind: string; deviceId: string; label?: string }>>
}

export interface LiveVoiceAudioLifecycleMonitorOptions {
  getSelectedDeviceId(): string | undefined
  getSelectedOutputDeviceId?(): string | undefined
  onBackgrounded(): void
  onForegrounded(): void
  onRouteChanged(event: LiveVoiceAudioRouteChangeEvent): void
  subscribeAppStateChange?: (
    handler: (state: { isActive: boolean }) => void
  ) => Promise<Unsubscribe>
  mediaDevices?: MediaDevicesLifecycleLike | null
}

export interface LiveVoiceAudioLifecycleMonitor {
  start(): void
  dispose(): void
}

function defaultMediaDevices(): MediaDevicesLifecycleLike | null {
  const nav = (globalThis as { navigator?: { mediaDevices?: MediaDevicesLifecycleLike } }).navigator
  return nav?.mediaDevices ?? null
}

export function createLiveVoiceAudioLifecycleMonitor(
  options: LiveVoiceAudioLifecycleMonitorOptions
): LiveVoiceAudioLifecycleMonitor {
  const subscribeState = options.subscribeAppStateChange ?? subscribeAppStateChange
  const mediaDevices =
    options.mediaDevices !== undefined ? options.mediaDevices : defaultMediaDevices()

  let started = false
  let disposed = false
  let unsubscribeAppState: Unsubscribe | null = null
  let lastDeviceSignature: string | null = null

  const inspectDevices = async (notify: boolean): Promise<void> => {
    if (disposed || !mediaDevices?.enumerateDevices) return
    try {
      const devices = await mediaDevices.enumerateDevices()
      if (disposed) return
      const inputs = devices.filter((device) => device.kind === "audioinput")
      const outputs = devices.filter((device) => device.kind === "audiooutput")
      const deviceIds = inputs.map((device) => device.deviceId)
      const outputDeviceIds = outputs.map((device) => device.deviceId)
      const signature = [
        ...inputs.map((device) => `in:${device.deviceId}:${device.label ?? ""}`),
        ...outputs.map((device) => `out:${device.deviceId}:${device.label ?? ""}`),
      ].join("|")

      const selectedId = options.getSelectedDeviceId()
      const activeDeviceLost =
        Boolean(selectedId) && !inputs.some((device) => device.deviceId === selectedId)
      const matched =
        (selectedId ? inputs.find((device) => device.deviceId === selectedId) : undefined) ??
        inputs.find((device) => device.deviceId === "default") ??
        inputs[0]
      const routeLabel = matched?.label?.trim() || undefined

      const selectedOutputId = options.getSelectedOutputDeviceId?.()
      const activeOutputDeviceLost =
        Boolean(selectedOutputId) && !outputs.some((device) => device.deviceId === selectedOutputId)
      const matchedOutput =
        (selectedOutputId
          ? outputs.find((device) => device.deviceId === selectedOutputId)
          : undefined) ??
        outputs.find((device) => device.deviceId === "default") ??
        outputs[0]
      const outputRouteLabel = matchedOutput?.label?.trim() || undefined

      const changed = lastDeviceSignature !== null && lastDeviceSignature !== signature
      lastDeviceSignature = signature

      if (notify && (changed || activeDeviceLost || activeOutputDeviceLost)) {
        options.onRouteChanged({
          activeDeviceLost,
          routeLabel: routeLabel ?? outputRouteLabel,
          deviceIds,
          activeOutputDeviceLost,
          outputRouteLabel,
          outputDeviceIds,
        })
      }
    } catch {
      // Device enumeration can fail transiently during OS route handoff.
    }
  }

  const handleDeviceChange = () => {
    void inspectDevices(true)
  }

  return {
    start() {
      if (started || disposed) return
      started = true

      let subPromise: Promise<Unsubscribe>
      try {
        subPromise = Promise.resolve(
          subscribeState(({ isActive }) => {
            if (disposed) return
            if (isActive) {
              options.onForegrounded()
            } else {
              options.onBackgrounded()
            }
          })
        )
      } catch {
        subPromise = Promise.resolve(() => {})
      }
      void subPromise
        .then((unsub) => {
          if (disposed) {
            unsub()
          } else {
            unsubscribeAppState = unsub
          }
        })
        .catch(() => undefined)

      if (mediaDevices?.addEventListener) {
        mediaDevices.addEventListener("devicechange", handleDeviceChange)
        void inspectDevices(false)
      }
    },

    dispose() {
      if (disposed) return
      disposed = true
      unsubscribeAppState?.()
      unsubscribeAppState = null
      mediaDevices?.removeEventListener?.("devicechange", handleDeviceChange)
    },
  }
}
