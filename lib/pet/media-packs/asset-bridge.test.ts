import { MediaAssetClient, startMainMediaAssets, type MediaChannel } from "./asset-bridge"
import { getPetSkinRuntime, resetPetSkinRuntimeForTests } from "@/lib/pet/skin-runtime"
import type { PetMediaPackInfo, PetMediaPackRow } from "@/lib/db/pet-media-packs"
class Wire implements MediaChannel {
  onmessage: MediaChannel["onmessage"] = null
  peer?: Wire
  messages: unknown[] = []
  closed = false
  postMessage(data: unknown) {
    this.messages.push(data)
    const listener = this.peer?.onmessage
    if (listener) queueMicrotask(() => listener({ data }))
  }
  close() {
    this.closed = true
    this.onmessage = null
  }
  deliver(data: unknown) {
    this.onmessage?.({ data })
  }
}
const asset: PetMediaPackRow = {
  id: "mp_test",
  displayName: "Whale",
  manifest: {
    version: 1,
    displayName: "Whale",
    source: "dsh-frames",
    width: 412,
    height: 344,
    clips: {
      idle: { kind: "frames", frames: ["idle.webp", "idle.webp"], frameMs: 42, loop: true },
      pet: { kind: "video", file: "pet.webm", loop: false },
    },
    states: { idle: ["idle"] },
    ambient: [],
  },
  entries: [
    { path: "idle.webp", blob: new Blob(["frame"]) },
    { path: "pet.webm", blob: new Blob(["video"]) },
  ],
  totalBytes: 10,
  createdAt: 0,
}
const { entries, ...info } = asset
const cleanups: Array<() => void> = []
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
beforeEach(resetPetSkinRuntimeForTests)
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop()
})
function setup(read = jest.fn(async () => info)) {
  const main = new Wire(),
    wire = new Wire()
  main.peer = wire
  wire.peer = main
  let selected: string | undefined = asset.id
  const readEntries = jest.fn(async (_id: string, paths: readonly string[]) =>
    entries.filter((entry) => paths.includes(entry.path))
  )
  const server = startMainMediaAssets({
    channel: main,
    selectedPack: () => selected,
    readInfo: read,
    readEntries,
  })
  const client = new MediaAssetClient(wire, 25)
  cleanups.push(() => {
    client.dispose()
    server.dispose()
  })
  return {
    main,
    wire,
    client,
    server,
    read,
    readEntries,
    select(id?: string) {
      selected = id
      server.sync()
    },
  }
}
it("serves only the selected account pack, once despite ready/request catch-up", async () => {
  const { client, read, readEntries, main } = setup()
  const pack = await client.request(asset.id)
  expect(pack).toMatchObject(info)
  expect(pack).not.toHaveProperty("entries")
  expect(readEntries).not.toHaveBeenCalled()
  expect(JSON.stringify(main.messages)).not.toContain('"entries"')
  expect(await pack!.loadClip("idle")).toEqual([entries[0]])
  expect(readEntries).toHaveBeenCalledWith(asset.id, ["idle.webp"])
  expect(await pack!.loadClip("idle")).toEqual([entries[0]])
  expect(readEntries).toHaveBeenCalledTimes(1)
  expect(await pack!.loadClip("pet")).toEqual([entries[1]])
  expect(readEntries).toHaveBeenLastCalledWith(asset.id, ["pet.webm"])
  await expect(pack!.loadClip("unknown")).rejects.toThrow()
  expect(readEntries).toHaveBeenCalledTimes(2)
  expect(read).toHaveBeenCalledTimes(1)
  expect(await client.request("mp_foreign")).toBeUndefined()
  expect(read).toHaveBeenCalledTimes(1)
})

it("cannot load previous account clips after a same-id restore or lock", async () => {
  const { client, readEntries, select } = setup()
  const old = await client.request(asset.id)
  let finish!: (value: typeof entries) => void
  readEntries.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const stale = old!.loadClip("idle")
  await flush()
  getPetSkinRuntime().replaceAsset(`media:${asset.id}`)
  await flush()
  finish([entries[0]])
  await expect(stale).rejects.toThrow()
  await expect(old!.loadClip("pet")).rejects.toThrow()
  const current = await client.request(asset.id)
  expect(await current!.loadClip("idle")).toEqual([entries[0]])
  select(undefined)
  await flush()
  await expect(current!.loadClip("idle")).rejects.toThrow()
  expect(readEntries).toHaveBeenCalledTimes(2)
})

it("rejects missing, wrong and oversized files at the clip boundary", async () => {
  const { client, readEntries } = setup()
  const pack = await client.request(asset.id)
  for (const files of [
    [],
    [entries[1]],
    [{ path: "idle.webp", blob: new Blob(["over the limit"]) }],
  ]) {
    readEntries.mockResolvedValueOnce(files)
    await expect(pack!.loadClip("idle")).rejects.toThrow()
  }
})

it("sends only active failures to settings and clears them on a successful draw", async () => {
  const { client, select } = setup()
  const runtime = getPetSkinRuntime()
  const key = `media:${asset.id}`
  await client.request(asset.id)
  runtime.recordAssetFailure(key, "modelMissing")
  await flush()
  expect(runtime.overlayDiagnostic(key)?.code).toBe("assetMissing")
  runtime.retryAssetEverywhere(key)
  await flush()
  await client.request(asset.id)
  runtime.markAssetRendered(key)
  await flush()
  expect(runtime.overlayDiagnostic(key)).toBeUndefined()
  select(undefined)
  runtime.recordAssetFailure(key, "renderFailed")
  await flush()
  expect(runtime.overlayDiagnostic(key)).toBeUndefined()
})
it("withdraws a successful result when the overlay releases its last media consumer", async () => {
  const { client } = setup()
  const key = `media:${asset.id}`
  const runtime = getPetSkinRuntime()
  await client.request(asset.id)
  runtime.markAssetRendered(key)
  await flush()
  expect(runtime.hasOverlayRenderedAsset(key)).toBe(true)
  client.dispose()
  await flush()
  expect(runtime.hasOverlayRenderedAsset(key)).toBe(false)
})

it("catches up a client that started before main", async () => {
  const wire = new Wire(),
    main = new Wire()
  wire.peer = main
  main.peer = wire
  const client = new MediaAssetClient(wire, 100),
    pending = client.request(asset.id)
  const read = jest.fn(async () => info)
  const server = startMainMediaAssets({
    channel: main,
    selectedPack: () => asset.id,
    readInfo: read,
  })
  cleanups.push(() => {
    client.dispose()
    server.dispose()
  })
  expect(await pending).toMatchObject(info)
  expect(read).toHaveBeenCalledTimes(1)
})
it("revokes a pending read on account lock and ignores its late completion", async () => {
  let finish!: (value: PetMediaPackInfo) => void
  const { client, select } = setup(
    jest.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
  )
  const pending = client.request(asset.id)
  await flush()
  select(undefined)
  expect(await pending).toBeUndefined()
  finish(info)
  await flush()
  expect(getPetSkinRuntime().assetDiagnostic(`media:${asset.id}`)).toBeUndefined()
})
it("replaces an epoch even if old main's revoke was missed, fencing stale responses and cached bytes", async () => {
  const { wire, client } = setup()
  await client.request(asset.id)
  const loader = jest.fn(async () => "old bytes")
  await getPetSkinRuntime().loadAsset(`media:${asset.id}`, loader)
  const oldRequest = client.request(asset.id)
  const nonce = (wire.messages.at(-1) as { requestId: string }).requestId
  wire.deliver({ v: 1, t: "ready", id: asset.id, session: "replacement" })
  wire.deliver({ v: 1, t: "asset", id: asset.id, session: "retired", requestId: nonce, asset })
  expect(await oldRequest).toBeUndefined()
  await getPetSkinRuntime().loadAsset(`media:${asset.id}`, loader)
  expect(loader).toHaveBeenCalledTimes(2)
  expect(getPetSkinRuntime().retryGeneration(`media:${asset.id}`)).toBe(1)
})
it("does not bind an old manifest to a new session between request and await", async () => {
  const wire = new Wire()
  const client = new MediaAssetClient(wire, 100)
  cleanups.push(() => client.dispose())
  const pending = client.request(asset.id)
  const requestId = (wire.messages.at(-1) as { requestId: string }).requestId
  wire.deliver({ v: 1, t: "asset", id: asset.id, session: "original", requestId, asset: info })
  wire.deliver({ v: 1, t: "ready", id: asset.id, session: "replacement" })
  expect(await pending).toBeUndefined()
})

it("rejects malformed payloads and settles outstanding requests on disposal", async () => {
  const wire = new Wire(),
    client = new MediaAssetClient(wire, 20)
  cleanups.push(() => client.dispose())
  const pending = client.request(asset.id),
    requestId = (wire.messages.at(-1) as { requestId: string }).requestId
  wire.deliver({
    v: 1,
    t: "asset",
    id: asset.id,
    session: "s",
    requestId,
    asset: { ...asset, entries: [{ path: "https://evil/frame", blob: new Blob(["frame"]) }] },
  })
  expect(await pending).toBeUndefined()
  const next = client.request(asset.id)
  client.dispose()
  expect(await next).toBeUndefined()
  expect(wire.closed).toBe(true)
})

it("does not rewind to a retired main when ready messages arrive late", async () => {
  const wire = new Wire(),
    client = new MediaAssetClient(wire, 50)
  cleanups.push(() => client.dispose())
  wire.deliver({ v: 1, t: "ready", session: "old" })
  wire.deliver({ v: 1, t: "ready", session: "new" })
  wire.deliver({ v: 1, t: "ready", session: "old" })
  const pending = client.request(asset.id)
  const requestId = (wire.messages.at(-1) as { requestId: string }).requestId
  wire.deliver({ v: 1, t: "asset", session: "new", id: asset.id, requestId, asset: info })
  expect(await pending).toMatchObject(info)
})

it("immediately revokes cached bytes and pending requests without waiting for timeout", async () => {
  const wire = new Wire(),
    client = new MediaAssetClient(wire, 60_000)
  cleanups.push(() => client.dispose())
  wire.deliver({ v: 1, t: "ready", session: "old" })
  const load = jest.fn(async () => asset)
  await getPetSkinRuntime().loadAsset(`media:${asset.id}`, load)
  let settled = false
  const pending = client.request(asset.id).then((value) => {
    settled = true
    return value
  })
  const requestId = (wire.messages.at(-1) as { requestId: string }).requestId
  wire.deliver({ v: 1, t: "revoke", session: "old", id: asset.id })
  await flush()
  expect(settled).toBe(true)
  expect(await pending).toBeUndefined()
  wire.deliver({ v: 1, t: "asset", session: "old", id: asset.id, requestId, asset })
  await getPetSkinRuntime().loadAsset(`media:${asset.id}`, load)
  expect(load).toHaveBeenCalledTimes(2)
})

it("retries a failed renderer when main starts after the request timed out", async () => {
  const wire = new Wire(),
    client = new MediaAssetClient(wire, 1)
  cleanups.push(() => client.dispose())
  await getPetSkinRuntime().loadAsset(`media:${asset.id}`, () => client.request(asset.id))
  expect(getPetSkinRuntime().retryGeneration(`media:${asset.id}`)).toBe(0)
  wire.deliver({ v: 1, t: "ready", session: "new", id: asset.id })
  expect(getPetSkinRuntime().retryGeneration(`media:${asset.id}`)).toBe(1)
})

it("projects picked media files as plain Blob bytes", async () => {
  const { client, readEntries } = setup()
  readEntries.mockResolvedValueOnce([
    { path: "idle.webp", blob: new File(["frame"], "idle.webp", { type: "image/webp" }) },
  ])
  const pack = await client.request(asset.id)
  const [entry] = await pack!.loadClip("idle")
  expect(entry.blob).not.toBeInstanceOf(File)
  expect(entry.blob).toMatchObject({ type: "image/webp", size: 5 })
})
