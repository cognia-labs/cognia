"use client"

/**
 * Device info & permissions surface for `/me/device-info` (S4 / S10).
 *
 * Surfaces:
 *   • App version / build (via `@capacitor/app`).
 *   • Detailed hardware / OS metadata (via `@capacitor/device`) — model,
 *     manufacturer, OS, WebView, memory, storage (with usage bar), battery
 *     (with usage bar), language — plus reactive network connectivity via
 *     `useNetworkStatus()`.
 *   • One-tap Copy Redacted Diagnostics (`redactDiagnosticsText`).
 *   • Permission status for biometric, local notifications, camera, location,
 *     and microphone (read-only checks), plus an iOS Local Network settings
 *     shortcut (Apple exposes no programmatic query API for Local Network).
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  AlertTriangleIcon,
  BellIcon,
  CameraIcon,
  ClipboardCopyIcon,
  MapPinIcon,
  MicIcon,
  ShieldCheckIcon,
  WifiIcon,
} from "lucide-react"

import { AnimatedActionIcon } from "@/components/shared/animated-action-icon"
import { SettingsIcon as AnimatedSettingsIcon } from "@/components/ui/settings"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { MeSection } from "@/components/mobile/me/me-section"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemSeparator,
  ItemTitle,
} from "@/components/ui/item"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useNetworkStatus } from "@/hooks/use-network-status"
import { APP_VERSION } from "@/lib/app-version"
import {
  isAvailable as biometricIsAvailable,
  verify as biometricVerify,
  type AvailabilityInfo,
} from "@/lib/capacitor/biometric"
import { checkCameraPermission } from "@/lib/capacitor/camera"
import { checkGeolocationPermission } from "@/lib/capacitor/geolocation"
import {
  checkPermission as checkLocal,
  emitNotificationPermissionGranted,
  requestPermission as requestLocal,
} from "@/lib/capacitor/local-notifications"
import { checkMicrophonePermission } from "@/lib/capacitor/microphone"
import { getAppInfo } from "@/lib/capacitor/app"
import {
  getDeviceInfo,
  isAndroidWebViewOutdated,
  MIN_ANDROID_WEBVIEW_MAJOR,
  type DeviceDetails,
} from "@/lib/capacitor/device"
import { openAppSettings } from "@/lib/capacitor/app-settings"
import { redactDiagnosticsText } from "@/lib/security/redact-diagnostics"
import { formatSystemBytes } from "@/lib/system/system-profile"
import { writeClipboardText } from "@/lib/tauri/clipboard"

interface AppInfo {
  version: string
  build: string | null
}

async function loadAppInfo(): Promise<AppInfo> {
  // getAppInfo resolves through window.Capacitor.Plugins.App — a bare
  // dynamic import never resolves inside the static-export WebView.
  const out = await getAppInfo()
  if (out.kind === "ok") {
    return { version: out.value.version, build: out.value.build }
  }
  return { version: APP_VERSION, build: null }
}

async function loadDevice(): Promise<DeviceDetails | null> {
  try {
    const out = await getDeviceInfo()
    return out.kind === "ok" ? out.value : null
  } catch {
    return null
  }
}

export type PermissionStatus = "granted" | "denied" | "prompt" | "unsupported" | "unknown"
export type BiometricStatus = "available" | "unavailable" | "unsupported"

interface Permissions {
  biometric: BiometricStatus
  biometryType?: string
  localNotifications: PermissionStatus
  camera?: PermissionStatus
  geolocation?: PermissionStatus
  microphone?: PermissionStatus
}

async function loadPermissions(): Promise<Permissions> {
  let biometric: BiometricStatus = "unsupported"
  let biometryType: string | undefined
  try {
    const out = await biometricIsAvailable()
    if (out.kind === "ok") {
      const value = out.value as AvailabilityInfo
      biometric = value.available ? "available" : "unavailable"
      biometryType =
        value.biometryType && value.biometryType !== "NONE" ? value.biometryType : undefined
    }
  } catch {
    biometric = "unsupported"
  }

  let localNotifications: PermissionStatus = "unknown"
  try {
    const out = await checkLocal()
    localNotifications = out.kind === "ok" ? out.value : "unsupported"
  } catch {
    localNotifications = "unsupported"
  }

  const [camOut, geoOut, micOut] = await Promise.all([
    checkCameraPermission().catch(() => ({ kind: "unsupported" as const })),
    checkGeolocationPermission().catch(() => ({ kind: "unsupported" as const })),
    checkMicrophonePermission().catch(() => ({ kind: "unsupported" as const })),
  ])

  return {
    biometric,
    biometryType,
    localNotifications,
    camera: camOut.kind === "ok" ? camOut.value : "unsupported",
    geolocation: geoOut.kind === "ok" ? geoOut.value : "unsupported",
    microphone: micOut.kind === "ok" ? micOut.value : "unsupported",
  }
}

function permVariant(s: PermissionStatus): "outline" | "secondary" {
  return s === "granted" ? "secondary" : "outline"
}

function biometricVariant(s: BiometricStatus): "outline" | "secondary" {
  return s === "available" ? "secondary" : "outline"
}

interface NavigatorInfo {
  language?: string
  screen?: string
  cores?: number
}

function readNavigatorInfo(): NavigatorInfo {
  if (typeof navigator === "undefined") return {}
  const info: NavigatorInfo = {
    language: navigator.language || undefined,
    cores: typeof navigator.hardwareConcurrency === "number" ? navigator.hardwareConcurrency : undefined,
  }
  if (typeof window !== "undefined" && window.screen?.width) {
    info.screen = `${window.screen.width}×${window.screen.height}`
  }
  return info
}

function MiniProgressBar({ pct, testId }: { pct: number; testId: string }) {
  const clamped = Math.min(100, Math.max(0, Math.round(pct)))
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" data-testid={testId}>
      <div className="h-full rounded-full bg-primary/70 transition-all" style={{ width: `${clamped}%` }} />
    </div>
  )
}

type InfoRow = { label: string; value: string; mono?: boolean; progressPct?: number; barTestId?: string }

export interface DeviceInfoCardProps {
  /** Loader overrides (tests). */
  appInfoLoader?: () => Promise<AppInfo>
  permissionsLoader?: () => Promise<Permissions>
  deviceInfoLoader?: () => Promise<DeviceDetails | null>
  /** Action seams (tests). */
  requester?: typeof requestLocal
  settingsOpener?: typeof openAppSettings
  verifier?: typeof biometricVerify
}

export function DeviceInfoCard({
  appInfoLoader,
  permissionsLoader,
  deviceInfoLoader,
  requester = requestLocal,
  settingsOpener = openAppSettings,
  verifier = biometricVerify,
}: DeviceInfoCardProps = {}) {
  const t = useTranslations("mobile.me.device")
  const { status: netStatus } = useNetworkStatus()
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null)
  const [device, setDevice] = useState<DeviceDetails | null>(null)
  const [perms, setPerms] = useState<Permissions | null>(null)
  const [requesting, setRequesting] = useState(false)
  const [testing, setTesting] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshPermissions = useCallback(async () => {
    const p = await (permissionsLoader ?? loadPermissions)()
    if (mountedRef.current) setPerms(p)
  }, [permissionsLoader])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [info, dev, p] = await Promise.all([
        (appInfoLoader ?? loadAppInfo)(),
        (deviceInfoLoader ?? loadDevice)(),
        (permissionsLoader ?? loadPermissions)(),
      ])
      if (cancelled) return
      setAppInfo(info)
      setDevice(dev)
      setPerms(p)
    })()
    return () => {
      cancelled = true
    }
  }, [appInfoLoader, deviceInfoLoader, permissionsLoader])

  const onEnableNotifications = useCallback(async () => {
    setRequesting(true)
    try {
      const outcome = await requester()
      if (outcome.kind === "ok" && outcome.value === "granted") {
        emitNotificationPermissionGranted()
      }
      await refreshPermissions()
    } finally {
      if (mountedRef.current) setRequesting(false)
    }
  }, [requester, refreshPermissions])

  const onTestBiometric = useCallback(async () => {
    setTesting(true)
    try {
      const outcome = await verifier({ reason: t("biometricTestReason"), title: t("biometricLabel") })
      if (!mountedRef.current) return
      if (outcome.kind === "verified") {
        toast.success(t("toastTestSuccess"))
      } else if (outcome.kind !== "cancelled") {
        toast.error(t("toastTestFailed"))
      }
    } finally {
      if (mountedRef.current) setTesting(false)
    }
  }, [verifier, t])

  const nav = readNavigatorInfo()
  const userAgent = typeof navigator !== "undefined" ? navigator.userAgent : t("uaUnknown")

  const rows: InfoRow[] = []
  rows.push({
    label: t("appVersion"),
    value: `${appInfo?.version ?? APP_VERSION}${appInfo?.build ? ` (${appInfo.build})` : ""}`,
    mono: true,
  })
  if (device?.platform) rows.push({ label: t("platform"), value: device.platform, mono: true })
  if (device?.model) rows.push({ label: t("model"), value: device.model })
  if (device?.manufacturer) rows.push({ label: t("manufacturer"), value: device.manufacturer })
  if (device?.operatingSystem) {
    rows.push({
      label: t("os"),
      value: device.osVersion
        ? `${device.operatingSystem} ${device.osVersion}`
        : device.operatingSystem,
      mono: true,
    })
  }
  if (device?.webViewVersion) {
    rows.push({ label: t("webview"), value: device.webViewVersion, mono: true })
  }
  if (device?.isVirtual) rows.push({ label: t("deviceKind"), value: t("emulator") })
  const memUsed = device?.memUsed != null ? formatSystemBytes(device.memUsed) : null
  if (memUsed && memUsed !== "—") rows.push({ label: t("memoryUsed"), value: memUsed, mono: true })
  const diskFree = device?.realDiskFree != null ? formatSystemBytes(device.realDiskFree) : null
  const diskTotal = device?.realDiskTotal != null ? formatSystemBytes(device.realDiskTotal) : null
  if (diskFree && diskFree !== "—") {
    const usedPct =
      device?.realDiskTotal && device.realDiskTotal > 0 && device.realDiskFree != null
        ? ((device.realDiskTotal - device.realDiskFree) / device.realDiskTotal) * 100
        : undefined
    rows.push({
      label: t("storageFree"),
      value: diskTotal && diskTotal !== "—" ? `${diskFree} / ${diskTotal}` : diskFree,
      mono: true,
      progressPct: usedPct,
      barTestId: "device-storage-bar",
    })
  }
  if (device?.batteryLevel != null) {
    const pct = Math.round(device.batteryLevel * 100)
    rows.push({
      label: t("battery"),
      value: device.isCharging ? t("batteryCharging", { level: pct }) : `${pct}%`,
      mono: true,
      progressPct: pct,
      barTestId: "device-battery-bar",
    })
  }
  const language = device?.languageCode ?? nav.language
  if (language) rows.push({ label: t("language"), value: language, mono: true })
  if (nav.screen) rows.push({ label: t("screen"), value: nav.screen, mono: true })
  if (nav.cores != null) rows.push({ label: t("cpuCores"), value: String(nav.cores), mono: true })

  // Reactive network row via useNetworkStatus() (S10).
  const networkValue = netStatus.connected
    ? netStatus.connectionType !== "unknown" && netStatus.connectionType !== "none"
      ? `${t("online")} · ${t(`connectionType.${netStatus.connectionType}`)}`
      : t("online")
    : t("offline")
  rows.push({ label: t("network"), value: networkValue })

  const biometric = perms?.biometric ?? "unsupported"
  const notif = perms?.localNotifications ?? "unknown"
  const camera = perms?.camera
  const geolocation = perms?.geolocation
  const microphone = perms?.microphone
  const webviewOutdated = isAndroidWebViewOutdated(device)

  const onCopyDiagnostics = async () => {
    const lines = [
      ...rows.map((r) => `${r.label}: ${r.value}`),
      `Permissions: biometric=${biometric}, notifications=${notif}${camera ? `, camera=${camera}` : ""}${geolocation ? `, location=${geolocation}` : ""}${microphone ? `, microphone=${microphone}` : ""}`,
      `User agent: ${userAgent}`,
    ].join("\n")
    try {
      await writeClipboardText(redactDiagnosticsText(lines))
      toast.success(t("actions.copySuccess"))
    } catch {
      toast.error(t("actions.copyFailed"))
    }
  }

  return (
    <div className="flex flex-col gap-5" data-testid="device-info-card">
      {webviewOutdated && device?.webViewVersion ? (
        <Alert variant="destructive" data-testid="device-webview-outdated">
          <AlertTriangleIcon className="size-4" aria-hidden="true" />
          <AlertTitle>{t("webviewOutdatedTitle")}</AlertTitle>
          <AlertDescription>
            {t("webviewOutdatedDescription", {
              version: device.webViewVersion,
              minMajor: MIN_ANDROID_WEBVIEW_MAJOR,
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 text-xs"
          onClick={() => void onCopyDiagnostics()}
          data-testid="device-copy-diagnostics"
        >
          <ClipboardCopyIcon className="size-3.5" aria-hidden="true" />
          {t("actions.copyDiagnostics")}
        </Button>
      </div>

      <MeSection title={t("hardwareTitle")}>
        <div className="flex flex-col gap-2 px-3 py-3 text-xs">
          {rows.map((row) => (
            <div key={row.label} className="space-y-1">
              <div className="flex items-baseline justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">{row.label}</span>
                <span className={`min-w-0 text-right ${row.mono ? "font-mono" : ""}`}>
                  {row.value}
                </span>
              </div>
              {row.progressPct != null && row.barTestId ? (
                <MiniProgressBar pct={row.progressPct} testId={row.barTestId} />
              ) : null}
            </div>
          ))}
          <div className="flex flex-col gap-1 border-t pt-2">
            <span className="text-muted-foreground">{t("userAgent")}</span>
            <span className="font-mono leading-relaxed break-all">{userAgent}</span>
          </div>
        </div>
      </MeSection>

      <MeSection title={t("permissionsTitle")}>
        <Item size="sm" className="px-3 py-2.5" data-testid="device-row-biometric">
          <ItemContent className="min-w-0 flex-[1_1_12rem]">
            <ItemTitle className="flex items-center gap-1.5 text-sm">
              <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {t("biometricLabel")}
            </ItemTitle>
            {perms?.biometryType ? (
              <ItemDescription className="text-xs">{perms.biometryType}</ItemDescription>
            ) : biometric === "unavailable" ? (
              <ItemDescription className="text-xs">{t("biometricEnrollHint")}</ItemDescription>
            ) : null}
          </ItemContent>
          <ItemActions className="ml-auto gap-2">
            <Badge variant={biometricVariant(biometric)}>
              {t(`biometricStatus.${biometric}`)}
            </Badge>
            {biometric === "available" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 touch-target"
                disabled={testing}
                onClick={() => void onTestBiometric()}
                data-testid="device-biometric-test"
              >
                {testing ? t("actions.testing") : t("actions.test")}
              </Button>
            ) : biometric === "unavailable" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 touch-target"
                onClick={() => void settingsOpener()}
                data-testid="device-biometric-settings"
              >
                <AnimatedActionIcon
                  icon={AnimatedSettingsIcon}
                  size={14}
                  data-icon="inline-start"
                />
                {t("actions.openSettings")}
              </Button>
            ) : null}
          </ItemActions>
        </Item>
        <ItemSeparator />
        <Item size="sm" className="px-3 py-2.5" data-testid="device-row-local">
          <ItemContent className="min-w-0 flex-[1_1_12rem]">
            <ItemTitle className="flex items-center gap-1.5 text-sm">
              <BellIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {t("localLabel")}
            </ItemTitle>
          </ItemContent>
          <ItemActions className="ml-auto gap-2">
            <Badge variant={permVariant(notif)}>{t(`status.${notif}`)}</Badge>
            {notif === "prompt" ? (
              <Button
                type="button"
                size="sm"
                className="h-7 touch-target"
                disabled={requesting}
                onClick={() => void onEnableNotifications()}
                data-testid="device-local-enable"
              >
                {requesting ? t("actions.enabling") : t("actions.enable")}
              </Button>
            ) : notif === "denied" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 touch-target"
                onClick={() => void settingsOpener()}
                data-testid="device-local-settings"
              >
                <AnimatedActionIcon
                  icon={AnimatedSettingsIcon}
                  size={14}
                  data-icon="inline-start"
                />
                {t("actions.openSettings")}
              </Button>
            ) : null}
          </ItemActions>
        </Item>

        {camera && (
          <>
            <ItemSeparator />
            <Item size="sm" className="px-3 py-2.5" data-testid="device-row-camera">
              <ItemContent className="min-w-0 flex-[1_1_12rem]">
                <ItemTitle className="flex items-center gap-1.5 text-sm">
                  <CameraIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  {t("cameraLabel")}
                </ItemTitle>
              </ItemContent>
              <ItemActions className="ml-auto gap-2">
                <Badge variant={permVariant(camera)}>{t(`status.${camera}`)}</Badge>
                {camera === "denied" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 touch-target"
                    onClick={() => void settingsOpener()}
                  >
                    {t("actions.openSettings")}
                  </Button>
                )}
              </ItemActions>
            </Item>
          </>
        )}

        {geolocation && (
          <>
            <ItemSeparator />
            <Item size="sm" className="px-3 py-2.5" data-testid="device-row-geolocation">
              <ItemContent className="min-w-0 flex-[1_1_12rem]">
                <ItemTitle className="flex items-center gap-1.5 text-sm">
                  <MapPinIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  {t("geolocationLabel")}
                </ItemTitle>
              </ItemContent>
              <ItemActions className="ml-auto gap-2">
                <Badge variant={permVariant(geolocation)}>{t(`status.${geolocation}`)}</Badge>
                {geolocation === "denied" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 touch-target"
                    onClick={() => void settingsOpener()}
                  >
                    {t("actions.openSettings")}
                  </Button>
                )}
              </ItemActions>
            </Item>
          </>
        )}

        {microphone && (
          <>
            <ItemSeparator />
            <Item size="sm" className="px-3 py-2.5" data-testid="device-row-microphone">
              <ItemContent className="min-w-0 flex-[1_1_12rem]">
                <ItemTitle className="flex items-center gap-1.5 text-sm">
                  <MicIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  {t("microphoneLabel")}
                </ItemTitle>
              </ItemContent>
              <ItemActions className="ml-auto gap-2">
                <Badge variant={permVariant(microphone)}>{t(`status.${microphone}`)}</Badge>
                {microphone === "denied" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 touch-target"
                    onClick={() => void settingsOpener()}
                    data-testid="device-microphone-settings"
                  >
                    {t("actions.openSettings")}
                  </Button>
                )}
              </ItemActions>
            </Item>
          </>
        )}

        {device?.operatingSystem?.toLowerCase() === "ios" && (
          <>
            <ItemSeparator />
            <Item size="sm" className="px-3 py-2.5" data-testid="device-row-local-network">
              <ItemContent className="min-w-0 flex-[1_1_12rem]">
                <ItemTitle className="flex items-center gap-1.5 text-sm">
                  <WifiIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  {t("localNetworkLabel")}
                </ItemTitle>
                <ItemDescription className="text-xs">{t("localNetworkHint")}</ItemDescription>
              </ItemContent>
              <ItemActions className="ml-auto gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 touch-target"
                  onClick={() => void settingsOpener()}
                >
                  {t("actions.openSettings")}
                </Button>
              </ItemActions>
            </Item>
          </>
        )}
      </MeSection>

      <p className="px-1 text-[11px] leading-relaxed text-muted-foreground">{t("aboutBody")}</p>
    </div>
  )
}
