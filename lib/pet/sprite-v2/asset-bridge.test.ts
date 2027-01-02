import type { PetSpritePackRow } from "@/lib/db/pet-sprite-packs"
import { getPetSkinRuntime, resetPetSkinRuntimeForTests } from "@/lib/pet/skin-runtime"
import { SpriteAssetMirror, startMainSpriteAssets, type SpriteAssetChannel } from "./asset-bridge"

function pairChannels(): [SpriteAssetChannel, SpriteAssetChannel] {
  const left: SpriteAssetChannel = {
    onmessage: null,
    postMessage: (data) => right.onmessage?.({ data }),
    close: () => {
      left.onmessage = null
    },
  }
  const right: SpriteAssetChannel = {
    onmessage: null,
    postMessage: (data) => left.onmessage?.({ data }),
    close: () => {
      right.onmessage = null
    },
  }
  return [left, right]
}

function makePack(id: string, bytes = "webp-atlas"): PetSpritePackRow {
  const spritesheet = new Blob([bytes], { type: "image/webp" })
  return {
    id,
    displayName: `Pack ${id}`,
    description: "Test sprite pack",
    spriteVersionNumber: 2,
    spritesheet,
    totalBytes: spritesheet.size,
    createdAt: 1000,
  }
}

beforeEach(() => {
  resetPetSkinRuntimeForTests()
})

describe("sprite-v2 asset bridge (F28)", () => {
  it("replaces same-id atlas bytes and rejects a reply from the previous generation", async () => {
    const [main, wire] = pairChannels()
    const before = makePack("cloud", "old")
    let pack = before
    let settle!: (pack: PetSpritePackRow) => void
    const readPack = jest.fn(async () => pack)
    const server = startMainSpriteAssets({
      channel: main,
      selectedPack: () => "cloud",
      readPack,
      watchRow: (_, next) => {
        next(pack)
        return () => {}
      },
    })
    const mirror = new SpriteAssetMirror(wire)
    const runtime = getPetSkinRuntime()
    const key = "sprite-v2:cloud"
    const read = () => runtime.loadAsset(key, () => mirror.request("cloud"))
    expect((await read())?.spritesheet).toBe(before.spritesheet)
    readPack.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve
        })
    )
    const stale = mirror.request("cloud")
    pack = makePack("cloud", "new")
    runtime.replaceAsset(key)
    settle(before)
    expect(await stale).toBeUndefined()
    expect((await read())?.spritesheet).toBe(pack.spritesheet)
    mirror.dispose()
    server.dispose()
  })

  it("projects selected sprite metadata and atlas bytes from main to secondary windows", async () => {
    const [mainWire, overlayWire] = pairChannels()
    const momo = makePack("momo", "atlas-bytes")
    let selected: string | undefined = "momo"
    let publishRow: ((row: PetSpritePackRow | undefined) => void) | undefined

    const host = startMainSpriteAssets({
      channel: mainWire,
      selectedPack: () => selected,
      readPack: async (id) => (id === "momo" ? momo : undefined),
      watchRow: (_id, next) => {
        publishRow = next
        next(momo)
        return () => {}
      },
    })

    const mirror = new SpriteAssetMirror(overlayWire)
    const onChange = jest.fn()
    mirror.subscribe(onChange)

    // Overlay immediately sees the mirrored metadata after hello handshake.
    expect(mirror.metas.get("momo")).toEqual({
      id: "momo",
      displayName: "Pack momo",
      description: "Test sprite pack",
      spriteVersionNumber: 2,
      totalBytes: momo.totalBytes,
      createdAt: 1000,
    })

    // On-demand asset fetch transfers the atlas Blob cleanly.
    const fetched = await mirror.request("momo")
    expect(fetched).toMatchObject({ id: "momo", displayName: "Pack momo" })
    expect(fetched?.spritesheet).toBe(momo.spritesheet)

    // Deleting the pack in main clears mirrored metadata immediately.
    publishRow?.(undefined)
    expect(mirror.metas.get("momo")).toBeUndefined()
    expect(onChange).toHaveBeenCalled()

    // Revoking on account switch / deselect cleans up and refuses unselected requests.
    selected = undefined
    host.sync()
    expect(mirror.metas.size).toBe(0)

    mirror.dispose()
    host.dispose()
  })

  it("ignores requests for packs that are not currently selected and revokes on switch", async () => {
    const [mainWire, overlayWire] = pairChannels()
    const a = makePack("pack-a", "aaa")
    const b = makePack("pack-b", "bbb")
    let selected: string | undefined = "pack-a"

    const readPack = jest.fn(async (id: string) =>
      id === "pack-a" ? a : id === "pack-b" ? b : undefined
    )
    const host = startMainSpriteAssets({
      channel: mainWire,
      selectedPack: () => selected,
      readPack,
      watchRow: (id, next) => {
        next(id === "pack-a" ? a : id === "pack-b" ? b : undefined)
        return () => {}
      },
    })
    const mirror = new SpriteAssetMirror(overlayWire, 50)

    // Requesting an unselected pack times out without reading it on main.
    await expect(mirror.request("pack-b")).resolves.toBeUndefined()
    expect(readPack).not.toHaveBeenCalledWith("pack-b")

    // Switching selection revokes pack-a and exposes pack-b.
    selected = "pack-b"
    host.sync()
    expect(mirror.metas.get("pack-a")).toBeUndefined()
    expect(mirror.metas.get("pack-b")?.id).toBe("pack-b")
    const loaded = await mirror.request("pack-b")
    expect(loaded?.id).toBe("pack-b")

    mirror.dispose()
    host.dispose()
  })

  it("mirrors 9-row v1 packs to secondary windows with their version (F36)", async () => {
    const [mainWire, overlayWire] = pairChannels()
    const webPack: PetSpritePackRow = {
      ...makePack("chatgpt-pet", "atlas-9row"),
      spriteVersionNumber: 1,
    }
    const host = startMainSpriteAssets({
      channel: mainWire,
      selectedPack: () => "chatgpt-pet",
      readPack: async () => webPack,
      watchRow: (_id, next) => {
        next(webPack)
        return () => {}
      },
    })
    const mirror = new SpriteAssetMirror(overlayWire)

    expect(mirror.metas.get("chatgpt-pet")).toMatchObject({
      id: "chatgpt-pet",
      spriteVersionNumber: 1,
    })
    const fetched = await mirror.request("chatgpt-pet")
    expect(fetched).toMatchObject({ id: "chatgpt-pet", spriteVersionNumber: 1 })

    mirror.dispose()
    host.dispose()
  })
})

it("projects the picked sheet as plain Blob bytes for WKWebView", async () => {
  const [main, wire] = pairChannels()
  const pack = makePack("cloud")
  pack.spritesheet = new File([pack.spritesheet], "spritesheet.webp", { type: "image/webp" })
  const server = startMainSpriteAssets({
    channel: main,
    selectedPack: () => "cloud",
    readPack: async () => pack,
    watchRow: (_, next) => {
      next(pack)
      return () => {}
    },
  })
  const mirror = new SpriteAssetMirror(wire)
  const result = await mirror.request("cloud")
  mirror.dispose()
  server.dispose()
  expect(result?.spritesheet).toBeInstanceOf(Blob)
  expect(result?.spritesheet).not.toBeInstanceOf(File)
  expect(result?.spritesheet.type).toBe("image/webp")
  expect(result?.spritesheet.size).toBe(pack.spritesheet.size)
})
