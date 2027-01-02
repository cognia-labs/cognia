import type { PetAssetDiagnostic, PetRenderMode } from "@cognia/plugin-contract/types/pet/index"

export type PetRenderPriority = "thumbnail" | "interactive" | "configuration"
export type PetRuntimeResource = "webglContexts" | "tickers" | "timers"
type RenderOutcome =
  "rendered" | "released" | "assetMissing" | "runtimeUnavailable" | "renderFailed" | "contextLost"

const PRIORITY: Record<PetRenderPriority, number> = {
  thumbnail: 100,
  interactive: 300,
  configuration: 400,
}

/** WKWebView can reload the receiver when BroadcastChannel clones an IndexedDB-backed File. */
export function petAssetBlob(blob: Blob): Blob {
  return blob instanceof File ? blob.slice(0, blob.size, blob.type) : blob
}

export interface PetRendererDiagnostics {
  activeLiveRenderers: number
  webglContexts: number
  tickers: number
  timers: number
  objectUrls: number
  assetLoads: number
  contextLosses: number
  fallbacks: number
}

interface LeaseRecord {
  ownerId: string
  priority: PetRenderPriority
  sequence: number
  assetKey?: string
}

export interface PetRuntimeLease {
  mode(): PetRenderMode
  snapshot(): string | undefined
  release(): void
}

export interface PetSkinRuntimeDeps {
  createObjectURL?: (blob: Blob) => string
  revokeObjectURL?: (url: string) => void
}

const EMPTY_DIAGNOSTICS: PetRendererDiagnostics = {
  activeLiveRenderers: 0,
  webglContexts: 0,
  tickers: 0,
  timers: 0,
  objectUrls: 0,
  assetLoads: 0,
  contextLosses: 0,
  fallbacks: 0,
}

/**
 * Per-WebView owner of expensive renderer resources. The module singleton is
 * naturally isolated by each WebView's JavaScript realm while remaining shared
 * by every preview inside that realm.
 */
export class PetSkinRuntime {
  private readonly leases = new Map<string, LeaseRecord>()
  private readonly snapshots = new Map<string, string | undefined>()
  private readonly objectUrls = new Map<string, string>()
  private readonly contextLossCount = new Map<string, number>()
  private readonly degradedAssets = new Set<string>()
  private readonly failureDiagnostics = new Map<string, PetAssetDiagnostic>()
  private readonly overlayDiagnostics = new Map<string, PetAssetDiagnostic>()
  private readonly rendered = new Set<string>()
  private readonly overlayRendered = new Set<string>()
  private readonly reloadListeners = new Set<(key: string) => void>()
  private readonly outcomeListeners = new Set<(key: string, outcome: RenderOutcome) => void>()
  private coreAttempt = 0
  private readonly retryGenerations = new Map<string, number>()
  private readonly loadedAssets = new Set<string>()
  private readonly assetPromises = new Map<string, Promise<unknown>>()
  private readonly listeners = new Set<() => void>()
  private readonly counters: PetRendererDiagnostics = { ...EMPTY_DIAGNOSTICS }
  private sequence = 0
  private revision = 0
  private activeOwnerId: string | null = null
  private readonly createObjectURL: (blob: Blob) => string
  private readonly revokeObjectURL: (url: string) => void

  constructor(deps: PetSkinRuntimeDeps = {}) {
    this.createObjectURL = deps.createObjectURL ?? ((blob) => URL.createObjectURL(blob))
    this.revokeObjectURL = deps.revokeObjectURL ?? ((url) => URL.revokeObjectURL(url))
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void {
    this.revision += 1
    for (const listener of this.listeners) listener()
  }

  snapshotRevision = (): number => this.revision
  coreRetryGeneration = (): number => this.coreAttempt

  onAssetReload(listener: (key: string) => void): () => void {
    this.reloadListeners.add(listener)
    return () => this.reloadListeners.delete(listener)
  }

  onAssetOutcome(listener: (key: string, outcome: RenderOutcome) => void): () => void {
    this.outcomeListeners.add(listener)
    return () => this.outcomeListeners.delete(listener)
  }

  private reportOutcome(assetKey: string, outcome: RenderOutcome): void {
    for (const listener of this.outcomeListeners) listener(assetKey, outcome)
  }

  markAssetRendered(assetKey: string): void {
    if (this.rendered.has(assetKey)) return
    this.rendered.add(assetKey)
    this.reportOutcome(assetKey, "rendered")
    this.emit()
  }

  hasRenderedAsset(assetKey: string): boolean {
    return this.rendered.has(assetKey)
  }

  hasOverlayRenderedAsset(assetKey: string): boolean {
    return this.overlayRendered.has(assetKey)
  }

  clearOverlayAsset(assetKey: string): void {
    if (this.overlayRendered.delete(assetKey) || this.overlayDiagnostics.delete(assetKey))
      this.emit()
  }

  acceptOverlayOutcome(assetKey: string, outcome: unknown): void {
    if (outcome === "released") return this.clearOverlayAsset(assetKey)
    if (outcome === "rendered") {
      if (this.overlayRendered.has(assetKey)) return
      this.overlayDiagnostics.delete(assetKey)
      this.overlayRendered.add(assetKey)
    } else if (
      outcome === "assetMissing" ||
      outcome === "runtimeUnavailable" ||
      outcome === "renderFailed" ||
      outcome === "contextLost"
    ) {
      this.overlayRendered.delete(assetKey)
      this.overlayDiagnostics.set(assetKey, { code: outcome, severity: "error", recoverable: true })
    } else return
    this.emit()
  }

  overlayDiagnostic(assetKey: string): PetAssetDiagnostic | undefined {
    return this.overlayDiagnostics.get(assetKey)
  }

  private recomputeOwner(): void {
    const previous = this.activeOwnerId
    let next: LeaseRecord | undefined
    for (const lease of this.leases.values()) {
      if (
        !next ||
        PRIORITY[lease.priority] > PRIORITY[next.priority] ||
        (PRIORITY[lease.priority] === PRIORITY[next.priority] && lease.sequence > next.sequence)
      ) {
        next = lease
      }
    }
    this.activeOwnerId = next?.ownerId ?? null
    this.counters.activeLiveRenderers = this.activeOwnerId ? 1 : 0
    if (previous !== this.activeOwnerId) this.emit()
  }

  acquireLease(ownerId: string, priority: PetRenderPriority, assetKey?: string): PetRuntimeLease {
    this.leases.set(ownerId, { ownerId, priority, assetKey, sequence: ++this.sequence })
    this.recomputeOwner()
    let released = false
    return {
      mode: () => {
        if (released) return "placeholder"
        if (this.activeOwnerId === ownerId) return "live"
        return assetKey && this.hasSnapshot(assetKey) ? "snapshot" : "placeholder"
      },
      snapshot: () => (assetKey ? this.snapshots.get(assetKey) : undefined),
      release: () => {
        if (released) return
        released = true
        this.leases.delete(ownerId)
        this.recomputeOwner()
        if (assetKey && assetKey !== "svg") this.releaseUnusedAsset(assetKey)
      },
    }
  }

  hasSnapshot(assetKey: string): boolean {
    return this.snapshots.get(assetKey) !== undefined
  }

  captureSnapshotOnce(assetKey: string, capture: () => string | undefined): void {
    if (this.snapshots.has(assetKey)) return
    let snapshot
    try {
      snapshot = capture()
    } catch {
      // A failed thumbnail must not interrupt playback or retry on every frame.
    }
    if (snapshot) this.publishSnapshot(assetKey, snapshot)
    else this.snapshots.set(assetKey, undefined)
  }

  publishSnapshot(assetKey: string, dataUrl: string): void {
    this.snapshots.set(assetKey, dataUrl)
    this.emit()
  }

  objectUrl(assetKey: string, blob: Blob, partKey?: string): string {
    const key = partKey === undefined ? assetKey : `${assetKey}\0${partKey}`
    const cached = this.objectUrls.get(key)
    if (cached) return cached
    const url = this.createObjectURL(blob)
    this.objectUrls.set(key, url)
    this.counters.objectUrls = this.objectUrls.size
    this.markAssetLoaded(assetKey)
    return url
  }

  releaseObjectUrl(assetKey: string, partKey?: string): void {
    const key = partKey === undefined ? assetKey : `${assetKey}\0${partKey}`
    const url = this.objectUrls.get(key)
    if (!url) return
    this.revokeObjectURL(url)
    this.objectUrls.delete(key)
    this.counters.objectUrls = this.objectUrls.size
  }

  markAssetLoaded(assetKey: string): void {
    if (this.loadedAssets.has(assetKey)) return
    this.loadedAssets.add(assetKey)
    this.counters.assetLoads += 1
  }

  loadAsset<T>(assetKey: string, loader: () => Promise<T>): Promise<T | undefined> {
    const cached = this.assetPromises.get(assetKey) as Promise<T> | undefined
    if (cached) return cached
    this.markAssetLoaded(assetKey)
    const forget = () => {
      this.assetPromises.delete(assetKey)
      this.loadedAssets.delete(assetKey)
    }
    const pending = loader().then(
      (value) => {
        if (this.assetPromises.get(assetKey) !== pending) return undefined
        if (value === undefined) forget()
        return value
      },
      (error) => {
        if (this.assetPromises.get(assetKey) !== pending) return undefined
        forget()
        throw error
      }
    )
    this.assetPromises.set(assetKey, pending)
    return pending
  }

  private clearCachedAsset(assetKey: string): void {
    for (const [key, url] of this.objectUrls) {
      if (key !== assetKey && !key.startsWith(`${assetKey}\0`)) continue
      this.revokeObjectURL(url)
      this.objectUrls.delete(key)
    }
    this.snapshots.delete(assetKey)
    this.rendered.delete(assetKey)
    this.loadedAssets.delete(assetKey)
    this.assetPromises.delete(assetKey)
    this.counters.objectUrls = this.objectUrls.size
  }

  releaseUnusedAsset(assetKey: string): void {
    if (![...this.leases.values()].some((lease) => lease.assetKey === assetKey))
      this.invalidateAsset(assetKey)
  }

  invalidateAsset(assetKey: string): void {
    if (this.rendered.has(assetKey) || this.assetDiagnostic(assetKey))
      this.reportOutcome(assetKey, "released")
    this.clearCachedAsset(assetKey)
    this.contextLossCount.delete(assetKey)
    this.degradedAssets.delete(assetKey)
    this.failureDiagnostics.delete(assetKey)
    if ([...this.leases.values()].some((lease) => lease.assetKey === assetKey))
      this.retryGenerations.set(assetKey, this.retryGeneration(assetKey) + 1)
    else this.retryGenerations.delete(assetKey)
    this.emit()
  }

  track(resource: PetRuntimeResource): () => void {
    this.counters[resource] += 1
    let active = true
    return () => {
      if (!active) return
      active = false
      this.counters[resource] = Math.max(0, this.counters[resource] - 1)
    }
  }

  recordContextLoss(
    assetKey: string
  ): { action: "retry"; delayMs: number } | { action: "degraded" } {
    const count = (this.contextLossCount.get(assetKey) ?? 0) + 1
    this.contextLossCount.set(assetKey, count)
    this.counters.contextLosses += 1
    this.rendered.delete(assetKey)
    if (count === 1) {
      this.reportOutcome(assetKey, "released")
      this.emit()
      return { action: "retry", delayMs: 250 }
    }
    this.degradedAssets.add(assetKey)
    this.reportOutcome(assetKey, "contextLost")
    this.counters.fallbacks += 1
    this.emit()
    return { action: "degraded" }
  }

  retryAsset(assetKey: string): void {
    // A retry must perform a real reload. Keeping a fulfilled promise or an
    // object URL here makes the retry control appear to work while serving the
    // exact same failed resource.
    this.clearCachedAsset(assetKey)
    this.contextLossCount.delete(assetKey)
    this.degradedAssets.delete(assetKey)
    this.failureDiagnostics.delete(assetKey)
    this.retryGenerations.set(assetKey, (this.retryGenerations.get(assetKey) ?? 0) + 1)
    if (assetKey.startsWith("live2d:")) this.coreAttempt++
    this.emit()
  }

  retryAssetEverywhere(assetKey: string): void {
    this.overlayRendered.delete(assetKey)
    this.retryAsset(assetKey)
    for (const listener of this.reloadListeners) listener(assetKey)
  }

  replaceAsset(assetKey: string): void {
    this.overlayDiagnostics.delete(assetKey)
    this.retryAssetEverywhere(assetKey)
  }

  assetDiagnostic(assetKey: string): PetAssetDiagnostic | undefined {
    const failure = this.failureDiagnostics.get(assetKey)
    if (failure) return failure
    if (!this.degradedAssets.has(assetKey)) return undefined
    return { code: "contextLost", severity: "error", recoverable: true }
  }

  retryGeneration(assetKey: string): number {
    return this.retryGenerations.get(assetKey) ?? 0
  }

  recordAssetFailure(assetKey: string, sourceCode: string): void {
    const code =
      sourceCode === "modelMissing"
        ? "assetMissing"
        : sourceCode === "coreMissing" || sourceCode === "engineFailed"
          ? "runtimeUnavailable"
          : "renderFailed"
    this.failureDiagnostics.set(assetKey, {
      code,
      severity: "error",
      detail: sourceCode,
      recoverable: true,
    })
    this.rendered.delete(assetKey)
    this.reportOutcome(assetKey, code)
    this.counters.fallbacks += 1
    this.emit()
  }

  diagnostics(): Readonly<PetRendererDiagnostics> {
    return { ...this.counters }
  }

  destroy(): void {
    for (const key of new Set([
      ...this.rendered,
      ...this.degradedAssets,
      ...this.failureDiagnostics.keys(),
    ]))
      this.reportOutcome(key, "released")
    for (const url of this.objectUrls.values()) this.revokeObjectURL(url)
    this.objectUrls.clear()
    this.leases.clear()
    this.snapshots.clear()
    this.contextLossCount.clear()
    this.degradedAssets.clear()
    this.failureDiagnostics.clear()
    this.overlayDiagnostics.clear()
    this.overlayRendered.clear()
    this.rendered.clear()
    this.reloadListeners.clear()
    this.outcomeListeners.clear()
    this.coreAttempt = 0
    this.retryGenerations.clear()
    this.loadedAssets.clear()
    this.assetPromises.clear()
    this.activeOwnerId = null
    Object.assign(this.counters, EMPTY_DIAGNOSTICS)
    this.listeners.clear()
  }
}

const RUNTIME_KEY = Symbol.for("cognia.pet.skin-runtime")
const RUNTIME_TEARDOWN_KEY = Symbol.for("cognia.pet.skin-runtime-teardown")

/** Get the one skin runtime in the current WebView realm. */
export function getPetSkinRuntime(): PetSkinRuntime {
  const root = globalThis as typeof globalThis & {
    [RUNTIME_KEY]?: PetSkinRuntime
    [RUNTIME_TEARDOWN_KEY]?: boolean
  }
  root[RUNTIME_KEY] ??= new PetSkinRuntime()
  if (typeof window !== "undefined" && !root[RUNTIME_TEARDOWN_KEY]) {
    root[RUNTIME_TEARDOWN_KEY] = true
    window.addEventListener("pagehide", () => {
      root[RUNTIME_KEY]?.destroy()
      delete root[RUNTIME_KEY]
    })
  }
  return root[RUNTIME_KEY]
}

export function resetPetSkinRuntimeForTests(): void {
  const root = globalThis as typeof globalThis & { [RUNTIME_KEY]?: PetSkinRuntime }
  root[RUNTIME_KEY]?.destroy()
  delete root[RUNTIME_KEY]
}
