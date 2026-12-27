"use client"

import {
  DEFAULT_UPDATE_CENTER_SETTINGS,
  DEFAULT_UPDATE_SETTINGS,
  type UpdateChannel,
  type UpdateSettings,
} from "@cognia/agent-config-types"

import { isTauri } from "@/lib/tauri"
import { isProxyActive } from "@/lib/network/proxy-config"
import { saveSettings } from "@/lib/db/settings"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { loggers } from "@cognia/logging"
import { isValidRolloutBucket, normalizeRolloutBucket } from "./update-cohort"

/** Policy shared by native discovery and every manual entry point. */
export interface UpdateCheckOptions {
  channel: UpdateChannel
  rolloutBucket: number
  manual?: boolean
}

/**
 * Establish one cohort synchronously, then persist it just like the coordinator.
 * This lives in the foundation so the native bridge never imports lib/updates.
 */
export function getUpdateCheckOptions(): UpdateCheckOptions {
  const state = useSettingsStore.getState()
  if (state.loaded === false || !state.settings) {
    throw new Error("PROXY_NOT_INITIALIZED: updater routing policy is still loading")
  }
  const center = { ...DEFAULT_UPDATE_CENTER_SETTINGS, ...state.settings.updateCenter }
  const rolloutBucket = normalizeRolloutBucket(center.rolloutBucket)
  if (rolloutBucket !== center.rolloutBucket) {
    useSettingsStore.setState({
      settings: { ...state.settings, updateCenter: { ...center, rolloutBucket } },
    })
    // Merge only the cohort into the persisted row: a whole `updateCenter`
    // copied from memory would overwrite snapshots the Update Center is
    // writing concurrently. A cohort generated elsewhere first wins.
    void saveSettings(
      (current) => {
        const persisted = { ...DEFAULT_UPDATE_CENTER_SETTINGS, ...current.updateCenter }
        if (isValidRolloutBucket(persisted.rolloutBucket)) return {}
        return { updateCenter: { ...persisted, rolloutBucket } }
      },
      { mirrorToHost: false }
    ).catch((error: unknown) => {
      loggers.app.warn("update cohort persistence failed", { error: String(error) })
    })
  }
  return { channel: center.channel, rolloutBucket }
}

/** Available update surfaced to the UI. */
export interface AvailableUpdate {
  version: string
  body?: string
  date?: string
  downloadUrl?: string
  signature?: string
  /** True when the signed catalog was unreachable and this offer came from the native fallback (HU-10). */
  catalogDegraded?: boolean
  /** True when the signed catalog offered this version while the native feed reported a different one (HU-10). */
  catalogMismatch?: boolean
}

/** Summary of active desktop work that an immediate install or restart would cut off (HU-05). */
export interface DesktopActiveWorkSummary {
  activeChats: number
  runningTerminals: number
  unsavedSkillFiles: number
  runningWorkflows?: number
  pendingDraftWrites?: number
  hasActiveWork: boolean
  /**
   * What the counts are made of, so work someone agreed to interrupt can be
   * told from work that started afterwards. Pending draft writes are left out:
   * they are flushed before the app closes.
   */
  workIds: readonly string[]
}

export class DesktopActiveWorkError extends Error {
  readonly code = "active_work_in_progress"

  constructor(readonly summary: DesktopActiveWorkSummary) {
    super("Active desktop work is in progress; confirm before installing or restarting")
    this.name = "DesktopActiveWorkError"
  }
}

let activeWorkProbe: (() => DesktopActiveWorkSummary) | null = null
let pendingDraftFlusher: (() => Promise<void>) | null = null

/** Register a runtime probe that reports live chats, terminals, or unsaved drafts. */
export function registerDesktopActiveWorkGuard(
  probe: (() => DesktopActiveWorkSummary) | null,
  flushDrafts?: (() => Promise<void>) | null
): void {
  activeWorkProbe = probe
  if (flushDrafts !== undefined) pendingDraftFlusher = flushDrafts
  else if (probe === null) pendingDraftFlusher = null
}

async function flushPendingDraftsBestEffort(): Promise<void> {
  if (!pendingDraftFlusher) return
  try {
    await pendingDraftFlusher()
  } catch {
    // Best-effort draft flush before install/relaunch.
  }
}

/**
 * Refuse while there is work nobody agreed to interrupt. A confirmation covers
 * the work it listed and nothing else: a download can run for minutes after
 * it, and a chat or a workflow started meanwhile must be asked about again.
 */
function assertNoBlockingActiveWork(confirmed?: DesktopActiveWorkSummary): void {
  if (!activeWorkProbe) return
  const summary = activeWorkProbe()
  const blocking = confirmed
    ? summary.workIds.some((id) => !confirmed.workIds.includes(id))
    : summary.hasActiveWork
  if (blocking) throw new DesktopActiveWorkError(summary)
}

type DownloadEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" }

interface DownloadOptions {
  timeout?: number
}

type CheckOptions = DownloadOptions

/** Structural subset of the Tauri updater resource used by this module. */
interface UpdateHandle {
  version: string
  body?: string
  date?: string
  rawJson?: Record<string, unknown>
  download: (onEvent?: (event: DownloadEvent) => void, options?: DownloadOptions) => Promise<void>
  install: () => Promise<void>
  close?: () => Promise<void>
}

export interface UpdateProgress {
  downloaded: number
  total?: number
}

export type UpdateProgressHandler = (progress: UpdateProgress) => void

export type UpdatePhase = "check" | "download" | "install" | "relaunch"
export type UpdateErrorCode =
  | "permission"
  | "timeout"
  | "signature"
  | "network"
  | "download"
  | "install"
  | "relaunch"
  | "unknown"

/** Stable error contract shared by the About card and background initializer. */
export class AppUpdateError extends Error {
  readonly code: UpdateErrorCode
  readonly phase: UpdatePhase
  readonly cause: unknown

  constructor(code: UpdateErrorCode, phase: UpdatePhase, message: string, cause: unknown) {
    super(message)
    this.name = "AppUpdateError"
    this.code = code
    this.phase = phase
    this.cause = cause
  }
}

/** Narrow a classified updater failure without coupling callers to message text. */
export function isUpdateErrorPhase(error: unknown, phase: UpdatePhase): error is AppUpdateError {
  return error instanceof AppUpdateError && error.phase === phase
}

const PENDING_UPDATE_TTL_MS = 10 * 60 * 1000
const MIN_CHECK_INTERVAL_MINUTES = 15
const MAX_CHECK_INTERVAL_MINUTES = 7 * 24 * 60
const MIN_REQUEST_TIMEOUT_SECONDS = 5
const MAX_REQUEST_TIMEOUT_SECONDS = 5 * 60

let pendingUpdate: UpdateHandle | null = null
let pendingUpdateAt = 0
let pendingPolicy: string | null = null
let pendingSignature: string | null = null
let pendingUrl: string | null = null
let installedArtifact: {
  policy: string | null
  signature: string | null
  downloadUrl: string | null
} | null = null
let checkPolicy: string | null = null
let lastCheckOptions: UpdateCheckOptions | undefined
let pendingDownloaded = false
let installedVersionAwaitingRestart: string | null = null
const installedRestartListeners = new Set<() => void>()
let checkInFlight: Promise<AvailableUpdate | null> | null = null
let downloadInFlight: Promise<DownloadUpdateResult> | null = null
let installInFlight: Promise<InstallUpdateResult> | null = null

function setInstalledVersionAwaitingRestart(version: string | null): void {
  if (installedVersionAwaitingRestart === version) return
  installedVersionAwaitingRestart = version
  for (const listener of installedRestartListeners) listener()
}

/** Current installed version that still requires this process to restart. */
export function getInstalledVersionAwaitingRestart(): string | null {
  return installedVersionAwaitingRestart
}

/** Subscribe UI surfaces to the shared installed-pending-restart state. */
export function subscribeInstalledVersionAwaitingRestart(listener: () => void): () => void {
  installedRestartListeners.add(listener)
  return () => installedRestartListeners.delete(listener)
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** Merge forward and validate updater preferences loaded from older settings rows. */
export function resolveUpdateSettings(raw?: Partial<UpdateSettings> | null): UpdateSettings {
  return {
    autoCheck: raw?.autoCheck ?? DEFAULT_UPDATE_SETTINGS.autoCheck,
    checkIntervalMinutes: clampInteger(
      raw?.checkIntervalMinutes,
      DEFAULT_UPDATE_SETTINGS.checkIntervalMinutes,
      MIN_CHECK_INTERVAL_MINUTES,
      MAX_CHECK_INTERVAL_MINUTES
    ),
    autoDownload: raw?.autoDownload ?? DEFAULT_UPDATE_SETTINGS.autoDownload,
    relaunchAfterInstall: raw?.relaunchAfterInstall ?? DEFAULT_UPDATE_SETTINGS.relaunchAfterInstall,
    requestTimeoutSeconds: clampInteger(
      raw?.requestTimeoutSeconds,
      DEFAULT_UPDATE_SETTINGS.requestTimeoutSeconds,
      MIN_REQUEST_TIMEOUT_SECONDS,
      MAX_REQUEST_TIMEOUT_SECONDS
    ),
    useProxy: raw?.useProxy ?? DEFAULT_UPDATE_SETTINGS.useProxy,
  }
}

function currentUpdateSettings(): UpdateSettings {
  const store = useSettingsStore as typeof useSettingsStore & {
    getState?: () => { settings?: { updates?: Partial<UpdateSettings> } | null }
  }
  return resolveUpdateSettings(store.getState?.().settings?.updates)
}

function requestOptions(): { check: CheckOptions; download: DownloadOptions } {
  const store = useSettingsStore as typeof useSettingsStore & {
    getState?: () => {
      loaded?: boolean
      settings?: {
        updates?: Partial<UpdateSettings>
        networkProxy?: Parameters<typeof isProxyActive>[0]
      } | null
    }
  }
  const state = store.getState?.()
  if (state?.loaded === false) {
    throw new Error("PROXY_NOT_INITIALIZED: updater routing policy is still loading")
  }

  const settings = resolveUpdateSettings(state?.settings?.updates)
  const timeout = settings.requestTimeoutSeconds * 1000
  const activeGlobalProxy = isProxyActive(state?.settings?.networkProxy)
  if (!activeGlobalProxy) {
    return { check: { timeout }, download: { timeout } }
  }
  if (!settings.useProxy) {
    throw new Error(
      "PROXY_TRANSPORT_UNSUPPORTED: updater proxy use is disabled while the global proxy is active"
    )
  }

  // The native host mirrors its keyring-hydrated policy into the updater
  // plugin's process environment. Keeping the endpoint out of renderer IPC is
  // required for authenticated proxies.
  return { check: { timeout }, download: { timeout } }
}

function extractArtifactIdentity(
  metadata: {
    downloadUrl?: unknown
    signature?: unknown
    rawJson?: Record<string, unknown>
  } | null
): { downloadUrl: string | null; signature: string | null } {
  if (!metadata) return { downloadUrl: null, signature: null }
  const raw =
    metadata.rawJson && typeof metadata.rawJson === "object" ? metadata.rawJson : undefined
  const downloadUrl =
    typeof metadata.downloadUrl === "string" && metadata.downloadUrl.length > 0
      ? metadata.downloadUrl
      : typeof raw?.url === "string" && raw.url.length > 0
        ? raw.url
        : null
  const signature =
    typeof metadata.signature === "string" && metadata.signature.length > 0
      ? metadata.signature
      : typeof raw?.signature === "string" && raw.signature.length > 0
        ? raw.signature
        : null
  return { downloadUrl, signature }
}

function availableFromHandle(handle: UpdateHandle | null): AvailableUpdate | null {
  if (!handle) return null
  const extra =
    pendingUpdate === handle
      ? {
          ...(pendingUrl ? { downloadUrl: pendingUrl } : {}),
          ...(pendingSignature ? { signature: pendingSignature } : {}),
        }
      : {}
  return { version: handle.version, body: handle.body, date: handle.date, ...extra }
}

async function closeHandle(handle: UpdateHandle | null): Promise<void> {
  if (!handle?.close) return
  try {
    await handle.close()
  } catch {
    // Resource cleanup must not mask a successful check/install result.
  }
}

async function replacePendingUpdate(
  handle: UpdateHandle | null,
  policy: string | null = null,
  artifact: { downloadUrl: string | null; signature: string | null } = {
    downloadUrl: null,
    signature: null,
  }
): Promise<void> {
  const previous = pendingUpdate
  pendingUpdate = handle
  pendingPolicy = handle ? policy : null
  pendingUrl = handle ? artifact.downloadUrl : null
  pendingSignature = handle ? artifact.signature : null
  pendingUpdateAt = handle ? Date.now() : 0
  pendingDownloaded = false
  if (previous && previous !== handle) await closeHandle(previous)
}

function classifyError(error: unknown, phase: UpdatePhase): AppUpdateError {
  if (error instanceof AppUpdateError) return error
  const message = error instanceof Error ? error.message : String(error)
  const normalized = message.toLowerCase()
  let code: UpdateErrorCode
  if (normalized.includes("proxy_")) {
    code = "network"
  } else if (
    normalized.includes("not allowed") ||
    normalized.includes("permission") ||
    normalized.includes("capability") ||
    normalized.includes("acl")
  ) {
    code = "permission"
  } else if (normalized.includes("timed out") || normalized.includes("timeout")) {
    code = "timeout"
  } else if (
    normalized.includes("signature") ||
    normalized.includes("public key") ||
    normalized.includes("minisign")
  ) {
    code = "signature"
  } else if (
    normalized.includes("network") ||
    normalized.includes("fetch") ||
    normalized.includes("http") ||
    normalized.includes("offline") ||
    normalized.includes("dns") ||
    normalized.includes("connection")
  ) {
    code = "network"
  } else if (phase === "download") {
    code = "download"
  } else if (phase === "install") {
    code = "install"
  } else if (phase === "relaunch") {
    code = "relaunch"
  } else {
    code = "unknown"
  }
  return new AppUpdateError(code, phase, message, error)
}

function policyKey(options: UpdateCheckOptions): string {
  return `${options.channel}:${options.manual ? 0 : options.rolloutBucket}`
}

/**
 * Check the signed release endpoint once. Concurrent callers share the same
 * policy's request; active downloads and installs retain their native resource.
 */
function startCheck(options: UpdateCheckOptions): Promise<AvailableUpdate | null> {
  const policy = policyKey(options)
  if (checkInFlight) {
    if (checkPolicy === policy) return checkInFlight
    // A consumer may start a download as the preceding check resolves. Re-enter
    // the public guard before switching policy so that resource stays protected.
    return checkInFlight.catch(() => undefined).then(() => checkForUpdate(options))
  }
  lastCheckOptions = { ...options }
  checkPolicy = policy

  const task = (async () => {
    try {
      const { Update } = await import("@tauri-apps/plugin-updater")
      const { invoke } = await import("@tauri-apps/api/core")
      const { timeout } = requestOptions().check
      // Native bestRolling only admits state=rolling; inRollout refuses rollout<=0.
      // Bucket zero bypasses positive percentages for manual Check, never a pause
      // or revocation. Keep the persisted device cohort unchanged.
      type DesktopUpdateMeta = ConstructorParameters<typeof Update>[0] & {
        downloadUrl?: string
        signature?: string
      }
      const metadata = await invoke<DesktopUpdateMeta | null>("desktop_update_check", {
        channel: options.channel,
        bucket: options.manual ? 0 : options.rolloutBucket,
        timeoutMs: timeout,
      })
      const artifact = extractArtifactIdentity(metadata)
      const update: UpdateHandle | null = metadata ? new Update(metadata) : null
      if (
        pendingUpdate &&
        pendingPolicy === policy &&
        (downloadInFlight ||
          installInFlight ||
          (pendingDownloaded &&
            update?.version === pendingUpdate.version &&
            artifact.signature === pendingSignature &&
            artifact.downloadUrl === pendingUrl))
      ) {
        const kept = pendingUpdate
        if (update !== kept) await closeHandle(update)
        return availableFromHandle(kept)
      }
      await replacePendingUpdate(update, policy, artifact)
      return availableFromHandle(update)
    } catch (error) {
      throw classifyError(error, "check")
    } finally {
      checkInFlight = null
      checkPolicy = null
    }
  })()
  checkInFlight = task
  return task
}

export function checkForUpdate(options?: UpdateCheckOptions): Promise<AvailableUpdate | null> {
  if (!isTauri()) return Promise.resolve(null)
  if (installedVersionAwaitingRestart) return Promise.resolve(null)
  try {
    options ??= getUpdateCheckOptions()
  } catch (error) {
    return Promise.reject(classifyError(error, "check"))
  }
  if ((downloadInFlight || installInFlight) && pendingUpdate) {
    if (pendingPolicy === policyKey(options))
      return Promise.resolve(availableFromHandle(pendingUpdate))
    // Never close a resource while the plugin is downloading/installing it.
    return Promise.allSettled([downloadInFlight, installInFlight]).then(() =>
      checkForUpdate(options)
    )
  }
  return startCheck(options)
}

function artifactMatches(
  version: string | undefined | null,
  options: UpdateTargetOptions,
  artifact: { policy?: string | null; signature?: string | null; downloadUrl?: string | null } = {}
): boolean {
  if (options.expectedVersion && version !== options.expectedVersion) return false
  if (
    options.expectedPolicy &&
    artifact.policy !== undefined &&
    artifact.policy !== policyKey(options.expectedPolicy)
  ) {
    return false
  }
  if (options.expectedSignature && artifact.signature !== options.expectedSignature) {
    return false
  }
  if (options.expectedUrl && artifact.downloadUrl !== options.expectedUrl) {
    return false
  }
  return true
}

async function ensurePendingUpdate(
  options: UpdateTargetOptions = {}
): Promise<UpdateHandle | null> {
  // A check that started just before a download/install owns pendingUpdate.
  // Let it finish before reading the handle so it cannot replace and close a
  // resource while that resource is being downloaded or installed.
  if (checkInFlight) await checkInFlight
  if (installedVersionAwaitingRestart) return null
  if (
    pendingUpdate &&
    artifactMatches(pendingUpdate.version, options, {
      policy: pendingPolicy,
      signature: pendingSignature,
      downloadUrl: pendingUrl,
    }) &&
    (pendingDownloaded || Date.now() - pendingUpdateAt <= PENDING_UPDATE_TTL_MS)
  ) {
    return pendingUpdate
  }
  if (pendingUpdate) await replacePendingUpdate(null)
  // This check is part of the download operation itself. Calling the public
  // function here would mistake our own `downloadInFlight` lock for a
  // competing download and skip the required fetch when the cache is empty.
  // Prefer the candidate's reviewed policy over whichever global check ran last (HU-06).
  await startCheck(options.expectedPolicy ?? lastCheckOptions ?? getUpdateCheckOptions())
  return pendingUpdate
}

function progressListener(onProgress?: UpdateProgressHandler): (event: DownloadEvent) => void {
  let downloaded = 0
  let total: number | undefined
  return (event) => {
    switch (event.event) {
      case "Started":
        total = event.data.contentLength
        downloaded = 0
        break
      case "Progress":
        downloaded += event.data.chunkLength
        if (total !== undefined) downloaded = Math.min(downloaded, total)
        break
      case "Finished":
        downloaded = total ?? downloaded
        break
    }
    onProgress?.({ downloaded, total })
  }
}

export interface UpdateTargetOptions {
  /** Exact version the caller offered; another release requires a new offer. */
  expectedVersion?: string
  /** Reviewed channel/rollout policy to verify against cache & re-check with (HU-06). */
  expectedPolicy?: UpdateCheckOptions
  /** Reviewed detached minisign signature from the signed catalog, when present (HU-06). */
  expectedSignature?: string
  /** Reviewed artifact download URL from the signed catalog, when present (HU-06). */
  expectedUrl?: string
}

export type DownloadUpdateResult = "downloaded" | "noLongerAvailable" | "versionMismatch" | "web"

/** Download and verify the pending package without installing it. */
export function downloadUpdate(
  onProgress?: UpdateProgressHandler,
  options: UpdateTargetOptions = {}
): Promise<DownloadUpdateResult> {
  if (!isTauri()) return Promise.resolve("web")
  if (installedVersionAwaitingRestart) return Promise.resolve("noLongerAvailable")
  if (downloadInFlight)
    return downloadInFlight.then((result) =>
      result === "downloaded" &&
      !artifactMatches(
        pendingUpdate?.version ?? installedVersionAwaitingRestart,
        options,
        pendingUpdate
          ? { policy: pendingPolicy, signature: pendingSignature, downloadUrl: pendingUrl }
          : (installedArtifact ?? {})
      )
        ? "versionMismatch"
        : result
    )

  const task = (async () => {
    try {
      const handle = await ensurePendingUpdate(options)
      if (!handle) return "noLongerAvailable" as const
      if (
        !artifactMatches(handle.version, options, {
          policy: pendingPolicy,
          signature: pendingSignature,
          downloadUrl: pendingUrl,
        })
      ) {
        return "versionMismatch" as const
      }
      if (pendingDownloaded) return "downloaded" as const
      await handle.download(progressListener(onProgress), requestOptions().download)
      if (pendingUpdate === handle) pendingDownloaded = true
      return "downloaded" as const
    } catch (error) {
      throw classifyError(error, "download")
    } finally {
      downloadInFlight = null
    }
  })()
  downloadInFlight = task
  return task
}

export type InstallUpdateResult =
  "relaunching" | "installed" | "noLongerAvailable" | "versionMismatch" | "web"

export interface InstallUpdateOptions extends UpdateTargetOptions {
  /** Defaults to the persisted `updates.relaunchAfterInstall` preference. */
  relaunch?: boolean
  /** The live chats, terminals or unsaved drafts the user agreed to interrupt (HU-05). */
  confirmedActiveWork?: DesktopActiveWorkSummary
}

/**
 * Restart the app, saving window geometry first so it comes back where it was.
 *
 * Not update-specific despite living here: a plugin runtime left dirty can
 * only be cleared by a restart, and DevTools offers that as an action rather
 * than as a sentence telling the user to do it themselves.
 */
export async function relaunchApp(
  options: { confirmedActiveWork?: DesktopActiveWorkSummary } = {}
): Promise<void> {
  if (!isTauri()) return
  assertNoBlockingActiveWork(options.confirmedActiveWork)
  try {
    await flushPendingDraftsBestEffort()
    try {
      const { saveWindowState, StateFlags } = await import("@tauri-apps/plugin-window-state")
      await saveWindowState(
        StateFlags.SIZE | StateFlags.POSITION | StateFlags.MAXIMIZED | StateFlags.DECORATIONS
      )
    } catch (error) {
      loggers.app.warn("window state save failed before updater relaunch", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    const { relaunch } = await import("@tauri-apps/plugin-process")
    const { relaunchKeepingProcesses } = await import("./process-handover")
    await relaunchKeepingProcesses(relaunch)
  } catch (error) {
    throw classifyError(error, "relaunch")
  }
}

/** Install an already-downloaded update, downloading first when necessary. */
export function installUpdate(options: InstallUpdateOptions = {}): Promise<InstallUpdateResult> {
  if (!isTauri()) return Promise.resolve("web")
  if (installInFlight)
    return installInFlight.then((result) =>
      (result === "installed" || result === "relaunching") &&
      !artifactMatches(installedVersionAwaitingRestart, options, installedArtifact ?? {})
        ? "versionMismatch"
        : result
    )
  if (installedVersionAwaitingRestart)
    return Promise.resolve(
      artifactMatches(installedVersionAwaitingRestart, options, installedArtifact ?? {})
        ? "installed"
        : "versionMismatch"
    )

  const task = (async () => {
    if (checkInFlight) await checkInFlight
    const downloadResult = await downloadUpdate(undefined, options)
    if (downloadResult !== "downloaded") return downloadResult
    if (checkInFlight) await checkInFlight
    const handle = pendingUpdate
    if (!handle) return "noLongerAvailable" as const
    if (
      !artifactMatches(handle.version, options, {
        policy: pendingPolicy,
        signature: pendingSignature,
        downloadUrl: pendingUrl,
      })
    ) {
      return "versionMismatch" as const
    }
    // Guard against cutting off live chats, terminals, or unsaved edits before
    // handing control to an installer that may terminate this process (HU-05).
    assertNoBlockingActiveWork(options.confirmedActiveWork)
    if (pendingDraftFlusher) await flushPendingDraftsBestEffort()

    // The Windows NSIS installer terminates this process as part of the
    // install, so anything after `await install()` may simply never run. Mark
    // the version as installed-pending-restart BEFORE handing control to the
    // installer and roll the marker back only if the call actually returns an
    // error. Relying on the post-await line is how a successful Windows
    // install came back looking like it never happened.
    const previousMarker = installedVersionAwaitingRestart
    const previousArtifact = installedArtifact
    installedArtifact = {
      policy: pendingPolicy,
      signature: pendingSignature,
      downloadUrl: pendingUrl,
    }
    setInstalledVersionAwaitingRestart(handle.version)
    try {
      await handle.install()
    } catch (error) {
      installedArtifact = previousArtifact
      setInstalledVersionAwaitingRestart(previousMarker)
      throw classifyError(error, "install")
    }

    pendingUpdate = null
    pendingPolicy = null
    pendingUrl = null
    pendingSignature = null
    pendingUpdateAt = 0
    pendingDownloaded = false
    await closeHandle(handle)

    const shouldRelaunch = options.relaunch ?? currentUpdateSettings().relaunchAfterInstall
    if (!shouldRelaunch) return "installed" as const
    try {
      await relaunchAfterUpdate({ confirmedActiveWork: options.confirmedActiveWork })
    } catch (error) {
      if (error instanceof DesktopActiveWorkError) {
        // Installation already completed; rest in awaiting-restart instead of reporting install failure (HU-05).
        return "installed" as const
      }
      throw error
    }
    return "relaunching" as const
  })().finally(() => {
    installInFlight = null
  })
  installInFlight = task
  return task
}

/** Complete the common manual flow through the same separate download/install APIs. */
export async function downloadAndInstallUpdate(
  onProgress?: UpdateProgressHandler,
  options: InstallUpdateOptions = {}
): Promise<InstallUpdateResult> {
  if (installInFlight) return installUpdate(options)
  if (installedVersionAwaitingRestart)
    return artifactMatches(installedVersionAwaitingRestart, options, installedArtifact ?? {})
      ? "installed"
      : "versionMismatch"
  const downloadResult = await downloadUpdate(onProgress, options)
  if (downloadResult !== "downloaded") return downloadResult
  return installUpdate(options)
}

/** Test-only reset for native resource and in-flight state. */
export function __resetPendingUpdate(): void {
  const handle = pendingUpdate
  pendingUpdate = null
  pendingPolicy = null
  pendingUrl = null
  pendingSignature = null
  pendingUpdateAt = 0
  pendingDownloaded = false
  installedArtifact = null
  setInstalledVersionAwaitingRestart(null)
  checkInFlight = null
  checkPolicy = null
  lastCheckOptions = undefined
  downloadInFlight = null
  installInFlight = null
  void closeHandle(handle)
}

/** Relaunch after a previously installed update. */
export async function relaunchAfterUpdate(
  options: { confirmedActiveWork?: DesktopActiveWorkSummary } = {}
): Promise<void> {
  return relaunchApp(options)
}
