/**
 * Unified cross-shell system profile & diagnostics formatter (S1 / S2 / S4 / S7 / S9).
 *
 * Consolidates the previously fragmented pipelines:
 *   - Tauri desktop: `perfReadSystemDetails()` (`crash::system_info::gather_extended`)
 *     + `@tauri-apps/plugin-os` (`getOsInfo`) + `appDataDir`
 *   - Capacitor mobile: `@capacitor/device` (`getDeviceInfo`) + `getNativeBuildNumber`
 *   - Web browser: `detectOsFamily()` + `parseOsVersionFromUserAgent()` +
 *     `parseEngine()` + `navigator` + `window.screen` + `Intl` timezone
 *
 * Every UI surface (`SystemDiagnosticsCard`, `DesktopSection`, `DeviceInfoCard`,
 * `PerfSystemTab`, `ErrorDiagnosticsCard`, tray copy, support reports) reads
 * this single contract and shares `formatUnifiedDiagnostics()`.
 */

import {
  APP_NAME,
  APP_VERSION,
  getBuildInfo,
  getNativeBuildNumber,
  getReleaseChannel,
  getRuntimeVersions,
  type ReleaseChannel,
} from "@/lib/app-metadata"
import { getDeviceInfo, isAndroidWebViewOutdated, type DeviceDetails } from "@/lib/capacitor/device"
import type { NetworkSnapshotV1 } from "@/lib/network/network-snapshot"
import { localTransport } from "@/lib/tauri/transport-instance"
import type {
  SystemDetails,
  SystemDiskInfo,
  SystemGpuInfo,
  SystemPowerInfo,
} from "@/lib/perf/backend/types"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import { detectOsFamily, parseOsVersionFromUserAgent, type OsFamily } from "@/lib/platform/os"
import { getOsInfo, type OsInfo } from "@/lib/tauri/os"

import {
  REDACTED_HOST,
  redactDiagnosticsText,
  redactIpAddress,
} from "@/lib/security/redact-diagnostics"

export type SystemShellKind =
  "tauri" | "capacitor-ios" | "capacitor-android" | "web" | "node-headless"

export interface SystemProfileV1 {
  schemaVersion: 1
  capturedAt: number
  shell: SystemShellKind
  host: {
    os: string
    osFamily: OsFamily
    osVersion: string | null
    kernelVersion: string | null
    arch: string | null
    family: string | null
    hostname: string | null
    locale: string | null
    timezone: string | null
    uptimeSec: number | null
    isVirtual?: boolean
  }
  hardware: {
    manufacturer: string | null
    model: string | null
    cpu: string | null
    logicalCores: number | null
    totalMemoryBytes: number | null
    usedMemoryBytes: number | null
    swapTotalBytes: number | null
    swapUsedBytes: number | null
    disks: SystemDiskInfo[]
    gpus: SystemGpuInfo[]
    power: SystemPowerInfo | null
    screen: { width: number; height: number; dpr?: number } | null
  }
  runtime: {
    appName: string
    appVersion: string
    releaseChannel: ReleaseChannel
    nativeBuild: string | null
    gitCommit: string | null
    buildTime: string | null
    profile: string | null
    tauriVersion: string | null
    reactVersion: string
    engine: string | null
    webViewVersion: string | null
    webViewOutdated: boolean
    enabledFeatures: string[]
    dataDir: string | null
    userAgent: string | null
  }
}

/** Shared human-readable byte formatter (eliminates 3 duplicate helpers, S4). */
export function formatSystemBytes(bytes: number | null | undefined, decimals = 1): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—"
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ["KB", "MB", "GB", "TB"]
  let val = bytes / 1024
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return `${val >= 100 ? Math.round(val) : val.toFixed(decimals)} ${units[idx]}`
}

/** Format uptime seconds into a compact readable string (e.g. `4d 11h 22m`). */
export function formatSystemUptime(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "—"
  const totalMins = Math.floor(seconds / 60)
  const days = Math.floor(totalMins / (60 * 24))
  const hours = Math.floor((totalMins % (60 * 24)) / 60)
  const mins = totalMins % 60
  if (days > 0) return `${days}d ${hours}h ${mins}m`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

async function defaultDataDirLoader(): Promise<string | null> {
  if (!isTauri()) return null
  try {
    const { appDataDir } = await import("@tauri-apps/api/path")
    return await appDataDir()
  } catch {
    return null
  }
}

function resolveTimezone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

function readBrowserHardware(): {
  logicalCores: number | null
  approxTotalMemBytes: number | null
  screen: { width: number; height: number; dpr?: number } | null
  locale: string | null
  userAgent: string | null
} {
  if (typeof navigator === "undefined") {
    return {
      logicalCores: null,
      approxTotalMemBytes: null,
      screen: null,
      locale: null,
      userAgent: null,
    }
  }
  const devMem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  const screen =
    typeof window !== "undefined" && window.screen?.width
      ? {
          width: window.screen.width,
          height: window.screen.height,
          dpr: typeof window.devicePixelRatio === "number" ? window.devicePixelRatio : undefined,
        }
      : null
  return {
    logicalCores:
      typeof navigator.hardwareConcurrency === "number" ? navigator.hardwareConcurrency : null,
    approxTotalMemBytes: typeof devMem === "number" && devMem > 0 ? devMem * 1024 ** 3 : null,
    screen,
    locale: navigator.language || null,
    userAgent: navigator.userAgent || null,
  }
}

function prettyOsName(family: OsFamily): string {
  switch (family) {
    case "macos":
      return "macOS"
    case "windows":
      return "Windows"
    case "linux":
      return "Linux"
    case "ios":
      return "iOS"
    case "android":
      return "Android"
    default:
      return "Unknown"
  }
}

export interface GatherSystemProfileDeps {
  tauriDetailsLoader?: () => Promise<SystemDetails | null>
  osInfoLoader?: () => Promise<OsInfo | null>
  dataDirLoader?: () => Promise<string | null>
  deviceInfoLoader?: () => Promise<DeviceDetails | null>
  nativeBuildLoader?: () => Promise<string | null>
}

/** Gather the unified `SystemProfileV1` for the current shell. Never throws. */
export async function gatherSystemProfile(
  deps: GatherSystemProfileDeps = {}
): Promise<SystemProfileV1> {
  const build = getBuildInfo()
  const browser = readBrowserHardware()
  const osFamily = detectOsFamily()
  const tauri = isTauri()
  const capacitor = isCapacitor()

  const [runtime, nativeBuild, tauriDetails, osInfo, dataDir, mobileDevice] = await Promise.all([
    getRuntimeVersions().catch(() => ({ tauri: null, react: "—", engine: null })),
    getNativeBuildNumber(deps.nativeBuildLoader).catch(() => null),
    tauri
      ? (
          deps.tauriDetailsLoader ??
          (() => localTransport.call<SystemDetails>("perf_system_details").catch(() => null))
        )()
      : deps.tauriDetailsLoader
        ? deps.tauriDetailsLoader().catch(() => null)
        : Promise.resolve(null),
    tauri
      ? (deps.osInfoLoader ?? getOsInfo)().catch(() => null)
      : deps.osInfoLoader
        ? deps.osInfoLoader().catch(() => null)
        : Promise.resolve(null),
    (deps.dataDirLoader ?? defaultDataDirLoader)().catch(() => null),
    capacitor
      ? (
          deps.deviceInfoLoader ??
          (async () => {
            const out = await getDeviceInfo()
            return out.kind === "ok" ? out.value : null
          })
        )().catch(() => null)
      : deps.deviceInfoLoader
        ? deps.deviceInfoLoader().catch(() => null)
        : Promise.resolve(null),
  ])

  const shell: SystemShellKind = tauri
    ? "tauri"
    : capacitor
      ? mobileDevice?.operatingSystem?.toLowerCase() === "android" || osFamily === "android"
        ? "capacitor-android"
        : "capacitor-ios"
      : "web"

  const mobileDisks: SystemDiskInfo[] =
    mobileDevice?.realDiskTotal && mobileDevice.realDiskTotal > 0
      ? [
          {
            mountPoint: "device",
            totalBytes: mobileDevice.realDiskTotal,
            availableBytes: mobileDevice.realDiskFree ?? 0,
            isDataDirDisk: true,
          },
        ]
      : []

  const mobilePower: SystemPowerInfo | null =
    mobileDevice?.batteryLevel != null
      ? {
          onAcPower: mobileDevice.isCharging ?? null,
          batteryLevel: mobileDevice.batteryLevel,
          charging: mobileDevice.isCharging ?? null,
        }
      : null

  const os =
    tauriDetails?.os ?? osInfo?.osType ?? mobileDevice?.operatingSystem ?? prettyOsName(osFamily)
  const osVersion =
    tauriDetails?.osVersion ??
    osInfo?.version ??
    mobileDevice?.osVersion ??
    parseOsVersionFromUserAgent(browser.userAgent ?? undefined) ??
    null

  return {
    schemaVersion: 1,
    capturedAt: Date.now(),
    shell,
    host: {
      os,
      osFamily,
      osVersion,
      kernelVersion: tauriDetails?.kernelVersion ?? null,
      arch: tauriDetails?.arch ?? osInfo?.arch ?? null,
      family: tauriDetails?.family ?? osInfo?.family ?? null,
      hostname: tauriDetails?.hostname ?? osInfo?.hostname ?? null,
      locale: osInfo?.locale ?? mobileDevice?.languageCode ?? browser.locale,
      timezone: resolveTimezone(),
      uptimeSec: tauriDetails?.uptimeSec ?? null,
      isVirtual: mobileDevice?.isVirtual,
    },
    hardware: {
      manufacturer: mobileDevice?.manufacturer ?? null,
      model: mobileDevice?.model ?? null,
      cpu: tauriDetails?.cpu ?? null,
      logicalCores: tauriDetails?.cpuCount ?? browser.logicalCores,
      totalMemoryBytes: tauriDetails?.totalMemoryBytes ?? browser.approxTotalMemBytes,
      usedMemoryBytes: tauriDetails?.usedMemoryBytes ?? mobileDevice?.memUsed ?? null,
      swapTotalBytes: tauriDetails?.swapTotalBytes ?? null,
      swapUsedBytes: tauriDetails?.swapUsedBytes ?? null,
      disks: tauriDetails?.disks?.length ? tauriDetails.disks : mobileDisks,
      gpus: tauriDetails?.gpus ?? [],
      power: tauriDetails?.power ?? mobilePower,
      screen: browser.screen,
    },
    runtime: {
      appName: APP_NAME,
      appVersion: APP_VERSION,
      releaseChannel: getReleaseChannel(APP_VERSION),
      nativeBuild,
      gitCommit: build.commit || null,
      buildTime: build.buildTime || null,
      profile: tauriDetails?.profile ?? null,
      tauriVersion: tauriDetails?.tauriVersion ?? runtime.tauri,
      reactVersion: runtime.react,
      engine: runtime.engine,
      webViewVersion: mobileDevice?.webViewVersion ?? null,
      webViewOutdated: isAndroidWebViewOutdated(mobileDevice),
      enabledFeatures: tauriDetails?.enabledFeatures ?? [],
      dataDir,
      userAgent: browser.userAgent,
    },
  }
}

export interface FormatUnifiedDiagnosticsOptions {
  /** Default `true` (S9): scrub hostname, home paths, usernames, IPs, and PII. */
  redact?: boolean
  /** Optional extra lines (e.g. crash/log diagnostics from About). */
  extraLines?: ReadonlyArray<string | null | undefined>
}

/**
 * Single canonical clipboard / support-report diagnostics formatter (S2 / S4 / S9).
 * Replaces the 4 previously diverging formatters across About, Desktop,
 * Support Report, and Mobile.
 */
export function formatUnifiedDiagnostics(
  profile: SystemProfileV1,
  network?: NetworkSnapshotV1 | null,
  options: FormatUnifiedDiagnosticsOptions = {}
): string {
  const redact = options.redact !== false
  const rt = profile.runtime
  const host = profile.host
  const hw = profile.hardware

  const versionParts = [
    `${rt.appName} ${rt.appVersion}`,
    rt.nativeBuild ? `build ${rt.nativeBuild}` : null,
    `(${[rt.releaseChannel, rt.gitCommit].filter(Boolean).join(" · ")})`,
  ]
    .filter(Boolean)
    .join(" ")

  const osLine = [
    host.os,
    host.osVersion,
    host.arch ? `(${[host.arch, host.family].filter(Boolean).join(", ")})` : null,
  ]
    .filter(Boolean)
    .join(" ")

  const primaryDisk = hw.disks.find((d) => d.isDataDirDisk) ?? hw.disks[0]
  const hwParts = [
    hw.model ? [hw.manufacturer, hw.model].filter(Boolean).join(" ") : null,
    hw.cpu,
    hw.logicalCores != null ? `${hw.logicalCores} cores` : null,
    hw.totalMemoryBytes != null
      ? hw.usedMemoryBytes != null
        ? `RAM ${formatSystemBytes(hw.usedMemoryBytes)} / ${formatSystemBytes(hw.totalMemoryBytes)}`
        : `RAM ${formatSystemBytes(hw.totalMemoryBytes)}`
      : null,
    primaryDisk
      ? `Disk ${formatSystemBytes(primaryDisk.availableBytes)} free / ${formatSystemBytes(primaryDisk.totalBytes)}`
      : null,
    hw.gpus[0] ? `GPU ${hw.gpus[0].name}` : null,
    hw.power?.batteryLevel != null
      ? `Battery ${Math.round(hw.power.batteryLevel * 100)}%${hw.power.charging ? " (charging)" : ""}`
      : null,
  ].filter(Boolean)

  const runtimeParts = [
    `shell=${profile.shell}`,
    rt.tauriVersion ? `tauri=${rt.tauriVersion}` : null,
    `react=${rt.reactVersion}`,
    rt.engine ? `engine=${rt.engine}` : null,
    rt.webViewVersion ? `webview=${rt.webViewVersion}` : null,
  ].filter(Boolean)

  const netLine = network
    ? [
        network.reachability,
        network.connectionType,
        network.metered ? "metered" : null,
        network.systemProxy?.enabled ? `sysproxy=${network.systemProxy.source}` : null,
        network.activeTunnels.length > 0
          ? `tunnels=${network.activeTunnels.map((t) => t.kind).join(",")}`
          : null,
        network.interfaces[0]?.ipv4?.[0]
          ? `lan=${redact ? redactIpAddress(network.interfaces[0].ipv4[0]) : network.interfaces[0].ipv4[0]}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : null

  const rawLines = [
    `App: ${versionParts}`,
    `Runtime: ${runtimeParts.join(" · ")}`,
    `OS: ${osLine}`,
    host.kernelVersion ? `Kernel: ${host.kernelVersion}` : null,
    host.locale || host.timezone
      ? `Locale: ${[host.locale, host.timezone].filter(Boolean).join(" · ")}`
      : null,
    host.uptimeSec != null ? `Uptime: ${formatSystemUptime(host.uptimeSec)}` : null,
    hwParts.length > 0 ? `Hardware: ${hwParts.join(" · ")}` : null,
    host.hostname ? `Hostname: ${redact ? REDACTED_HOST : host.hostname}` : null,
    rt.dataDir ? `Data dir: ${rt.dataDir}` : null,
    netLine ? `Network: ${netLine}` : null,
    rt.userAgent ? `User agent: ${rt.userAgent}` : null,
    ...(options.extraLines ?? []),
  ]
    .filter((line): line is string => Boolean(line && line.length > 0))
    .join("\n")

  if (!redact) return rawLines
  return redactDiagnosticsText(rawLines, {
    hostname: host.hostname,
  })
}
