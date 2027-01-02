import {
  getPetMediaPackInfo,
  getPetMediaPackEntries,
  type PetMediaPackInfo,
} from "@/lib/db/pet-media-packs"
import { getPetSkinRuntime, petAssetBlob } from "@/lib/pet/skin-runtime"
import { getWindowRole } from "@/lib/platform/window-role"
import {
  clipFiles,
  mediaManifestSchema,
  MAX_MEDIA_PACK_BYTES,
  MAX_MEDIA_PACK_FILES,
  type MediaFileEntry,
  type MediaPackAsset,
} from "./manifest"

export interface MediaChannel {
  onmessage: ((event: { data: unknown }) => void) | null
  postMessage(data: unknown): void
  close(): void
}
function openChannel(): MediaChannel | undefined {
  if (typeof BroadcastChannel === "undefined") return undefined
  const channel = new BroadcastChannel("cognia:pet:media-assets:v1")
  const wire: MediaChannel = {
    onmessage: null,
    postMessage: (data) => channel.postMessage(data),
    close: () => channel.close(),
  }
  channel.onmessage = (event) => wire.onmessage?.({ data: event.data })
  return wire
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object"
}

export interface MediaSkinAsset extends Omit<MediaPackAsset, "entries"> {
  loadClip(clipId: string): Promise<MediaFileEntry[]>
}

function decodeInfo(value: unknown, id: string): PetMediaPackInfo | undefined {
  if (
    !record(value) ||
    value.id !== id ||
    !/^mp_[a-zA-Z0-9_-]{1,100}$/.test(id) ||
    "entries" in value ||
    typeof value.createdAt !== "number" ||
    !Number.isFinite(value.createdAt) ||
    typeof value.totalBytes !== "number" ||
    !Number.isSafeInteger(value.totalBytes) ||
    value.totalBytes < 0 ||
    value.totalBytes > MAX_MEDIA_PACK_BYTES
  )
    return undefined
  const result = mediaManifestSchema.safeParse(value.manifest)
  if (!result.success) return undefined
  return {
    id,
    displayName: result.data.displayName,
    manifest: result.data,
    createdAt: value.createdAt,
    totalBytes: value.totalBytes,
  }
}

function pathsForClip(info: PetMediaPackInfo, clipId: string): string[] {
  if (!Object.hasOwn(info.manifest.clips, clipId)) throw new Error("Unknown media clip")
  return [...new Set(clipFiles(info.manifest.clips[clipId]))]
}

function decodeFiles(value: unknown, paths: string[], maxBytes: number): MediaFileEntry[] {
  if (!Array.isArray(value) || value.length !== paths.length || value.length > MAX_MEDIA_PACK_FILES)
    throw new Error("Missing media clip files")
  let bytes = 0
  const expected = new Set(paths)
  for (const entry of value) {
    if (!entry || !expected.delete(entry.path) || !(entry.blob instanceof Blob))
      throw new Error("Invalid media clip file")
    bytes += entry.blob.size
    if (bytes > maxBytes) throw new Error("Media clip exceeds pack size")
  }
  return value
}

function mediaAsset(
  info: PetMediaPackInfo,
  current: () => boolean,
  read: (clipId: string, paths: string[]) => Promise<unknown>
): MediaSkinAsset {
  let last: { id: string; files: Promise<MediaFileEntry[]> } | undefined
  return {
    ...info,
    async loadClip(clipId) {
      if (!current()) throw new Error("Media pack was replaced")
      if (last?.id === clipId) return last.files
      const paths = pathsForClip(info, clipId)
      const files = read(clipId, paths).then((value) => {
        if (!current()) throw new Error("Media pack was replaced")
        return decodeFiles(value, paths, info.totalBytes)
      })
      last = { id: clipId, files }
      try {
        return await files
      } catch (error) {
        if (last?.files === files) last = undefined
        throw error
      }
    },
  }
}

/** Main alone reads account storage. The selected, immutable pack is projected in memory. */
export function startMainMediaAssets(deps: {
  selectedPack(): string | undefined
  readInfo?: typeof getPetMediaPackInfo
  readEntries?: typeof getPetMediaPackEntries
  channel?: MediaChannel
}) {
  const wire = deps.channel ?? openChannel()
  const runtime = getPetSkinRuntime()
  const readInfo = deps.readInfo ?? getPetMediaPackInfo
  const readEntries = deps.readEntries ?? getPetMediaPackEntries
  let info: Promise<PetMediaPackInfo | undefined> | undefined
  let disposed = false,
    id: string | undefined,
    session = ""
  const seen = new Set<string>()
  const post = (value: Record<string, unknown>) => wire?.postMessage({ v: 1, ...value })
  const revoke = () => {
    if (id) {
      runtime.clearOverlayAsset(`media:${id}`)
      runtime.invalidateAsset(`media:${id}`)
      post({ t: "revoke", id, session })
    }
    id = undefined
    info = undefined
    seen.clear()
  }
  const sync = (reload = false) => {
    if (disposed || !wire) return
    const next = deps.selectedPack()
    if (next === id) {
      if (!reload) return
      seen.clear()
      info = undefined
    } else revoke()
    id = next
    session = crypto.randomUUID()
    post({ t: "ready", session, id })
  }
  const stopReload = runtime.onAssetReload((key) => {
    if (id && key === `media:${id}`) sync(true)
  })
  if (wire)
    wire.onmessage = (event) => {
      const msg = event.data
      if (!record(msg) || msg.v !== 1 || disposed) return
      sync()
      if (msg.t === "hello") {
        post({ t: "ready", session, id })
        return
      }
      if (msg.t === "outcome") {
        if (id && msg.id === id && msg.session === session)
          runtime.acceptOverlayOutcome(`media:${id}`, msg.outcome)
        return
      }
      if (
        msg.t !== "request" ||
        !id ||
        msg.id !== id ||
        (msg.clipId !== undefined &&
          (typeof msg.clipId !== "string" || msg.clipId.length > 256 || msg.session !== session)) ||
        typeof msg.requestId !== "string" ||
        !msg.requestId ||
        msg.requestId.length > 128 ||
        seen.has(msg.requestId)
      )
        return
      seen.add(msg.requestId)
      if (seen.size > 64) seen.delete(seen.values().next().value!)
      const currentId = id,
        currentSession = session,
        clipId = msg.clipId
      const current = () =>
        !disposed && currentSession === session && deps.selectedPack() === currentId
      const reply = (asset: unknown) => {
        if (current()) post({ t: "asset", session, id: currentId, requestId: msg.requestId, asset })
      }
      info ??= readInfo(currentId).then((row) => decodeInfo(row, currentId))
      void info
        .then(async (metadata) => {
          if (!current() || !metadata || clipId === undefined) return metadata ?? null
          const paths = pathsForClip(metadata, clipId)
          return decodeFiles(await readEntries(currentId, paths), paths, metadata.totalBytes).map(
            ({ path, blob }) => ({ path, blob: petAssetBlob(blob) })
          )
        })
        .then(reply, () => reply(null))
    }
  sync()
  post({ t: "ready", session, id })
  return {
    sync,
    dispose() {
      if (disposed) return
      disposed = true
      stopReload()
      revoke()
      if (wire) {
        wire.onmessage = null
        wire.close()
      }
    },
  }
}

export class MediaAssetClient {
  private pending = new Map<string, { id: string; send(): void; finish(value: unknown): void }>()
  private session: string | undefined
  private ids = new Set<string>()
  private failedIds = new Set<string>()
  private retiredSessions = new Set<string>()
  private disposed = false
  private selectedId: string | undefined
  private readonly stopOutcomes: () => void
  constructor(
    private wire = openChannel(),
    private timeoutMs = 15_000
  ) {
    this.stopOutcomes = getPetSkinRuntime().onAssetOutcome((key, outcome) => {
      if (this.selectedId && this.session && key === `media:${this.selectedId}`)
        wire?.postMessage({
          v: 1,
          t: "outcome",
          id: this.selectedId,
          session: this.session,
          outcome,
        })
    })
    if (wire) {
      wire.onmessage = (event) => this.receive(event.data)
      wire.postMessage({ v: 1, t: "hello" })
    }
  }
  async request(id: string): Promise<MediaSkinAsset | undefined> {
    const reply = await this.send(id)
    if (!reply) return undefined
    const current = () => !this.disposed && reply.session === this.session && this.selectedId === id
    if (!current()) return undefined
    const info = decodeInfo(reply.asset, id)
    if (!info) return undefined
    return mediaAsset(info, current, async (clipId) => (await this.send(id, clipId))?.asset)
  }
  private send(
    id: string,
    clipId?: string
  ): Promise<{ session: string; asset: unknown } | undefined> {
    if (!this.wire || this.disposed) return Promise.resolve(undefined)
    const requestId = crypto.randomUUID()
    return new Promise((resolve) => {
      const finish = (value: unknown) => {
        clearTimeout(timer)
        this.pending.delete(requestId)
        if (value) this.failedIds.delete(id)
        else this.failedIds.add(id)
        resolve(this.session && value ? { session: this.session, asset: value } : undefined)
      }
      const timer = setTimeout(() => finish(undefined), this.timeoutMs)
      const send = () =>
        this.wire!.postMessage({ v: 1, t: "request", id, requestId, clipId, session: this.session })
      this.pending.set(requestId, { id, send, finish })
      send()
    })
  }
  private receive(value: unknown) {
    if (
      this.disposed ||
      !record(value) ||
      value.v !== 1 ||
      typeof value.session !== "string" ||
      !value.session ||
      this.retiredSessions.has(value.session)
    )
      return
    const runtime = getPetSkinRuntime()
    if (value.t === "ready") {
      const replacement = this.session !== undefined && this.session !== value.session
      if (replacement) this.retiredSessions.add(this.session!)
      this.session = value.session
      this.selectedId = typeof value.id === "string" ? value.id : undefined
      if (replacement) {
        for (const request of [...this.pending.values()]) {
          this.ids.add(request.id)
          request.finish(undefined)
        }
        for (const id of this.ids) this.failedIds.add(id)
        this.ids.clear()
      }
      for (const id of this.failedIds) runtime.retryAsset(`media:${id}`)
      this.failedIds.clear()
      for (const request of this.pending.values()) request.send()
      return
    }
    if (this.session !== undefined && value.session !== this.session) return
    if (value.t === "revoke" && typeof value.id === "string") {
      this.selectedId = undefined
      this.retiredSessions.add(value.session)
      runtime.invalidateAsset(`media:${value.id}`)
      this.ids.add(value.id)
      for (const request of [...this.pending.values()])
        if (request.id === value.id) request.finish(undefined)
      return
    }
    if (value.t !== "asset" || typeof value.requestId !== "string") return
    const request = this.pending.get(value.requestId)
    if (!request || request.id !== value.id) return
    this.session = value.session
    this.selectedId = request.id
    this.ids.add(request.id)
    request.finish(value.asset)
  }
  dispose() {
    this.disposed = true
    for (const request of [...this.pending.values()]) request.finish(undefined)
    for (const id of this.ids) getPetSkinRuntime().invalidateAsset(`media:${id}`)
    this.stopOutcomes()
    this.ids.clear()
    this.failedIds.clear()
    this.retiredSessions.clear()
    this.wire?.close()
    if (this.wire) this.wire.onmessage = null
  }
}
let mirror: MediaAssetClient | undefined
let subscribers = 0

function client(): MediaAssetClient {
  return (mirror ??= new MediaAssetClient())
}

export function subscribeMediaMirror(): () => void {
  if (getWindowRole() !== "overlay") return () => {}
  const current = client()
  subscribers++
  return () => {
    subscribers--
    queueMicrotask(() => {
      if (subscribers === 0 && mirror === current) {
        current.dispose()
        mirror = undefined
      }
    })
  }
}
export function loadMediaSkinAsset(id: string): Promise<MediaSkinAsset | undefined> {
  const runtime = getPetSkinRuntime()
  const key = `media:${id}`
  const generation = runtime.retryGeneration(key)
  return runtime.loadAsset(key, async () => {
    if (getWindowRole() === "overlay") return client().request(id)
    const info = decodeInfo(await getPetMediaPackInfo(id), id)
    return (
      info &&
      mediaAsset(
        info,
        () => runtime.retryGeneration(key) === generation,
        (_, paths) => getPetMediaPackEntries(id, paths)
      )
    )
  })
}
