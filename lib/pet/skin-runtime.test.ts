/** @jest-environment jsdom */

import {
  petAssetBlob,
  getPetSkinRuntime,
  PetSkinRuntime,
  resetPetSkinRuntimeForTests,
} from "./skin-runtime"

describe("PetSkinRuntime", () => {
  it("preserves immutable blobs and only projects file data for transport", () => {
    const blob = new Blob(["abc"], { type: "image/webp" })
    expect(petAssetBlob(blob)).toBe(blob)
    const result = petAssetBlob(new File([blob], "puppy.webp", { type: blob.type }))
    expect(result).not.toBeInstanceOf(File)
    expect(result).toMatchObject({ size: blob.size, type: blob.type })
  })
  it("publishes independent local and overlay results only after a first frame", () => {
    const runtime = new PetSkinRuntime()
    const key = "live2d:m1"
    const update = jest.fn()
    runtime.subscribe(update)
    runtime.markAssetLoaded(key)
    expect(runtime.hasRenderedAsset(key)).toBe(false)
    expect(runtime.hasOverlayRenderedAsset(key)).toBe(false)
    runtime.markAssetRendered(key)
    runtime.markAssetRendered(key)
    expect(update).toHaveBeenCalledTimes(1)
    expect(runtime.hasRenderedAsset(key)).toBe(true)
    expect(runtime.hasOverlayRenderedAsset(key)).toBe(false)
    runtime.acceptOverlayOutcome(key, "rendered")
    runtime.acceptOverlayOutcome(key, "rendered")
    expect(update).toHaveBeenCalledTimes(2)
    expect(runtime.hasOverlayRenderedAsset(key)).toBe(true)
    runtime.acceptOverlayOutcome(key, "runtimeUnavailable")
    expect(runtime.hasOverlayRenderedAsset(key)).toBe(false)
    expect(runtime.hasRenderedAsset(key)).toBe(true)
    runtime.retryAssetEverywhere(key)
    expect(runtime.hasRenderedAsset(key)).toBe(false)
    expect(runtime.overlayDiagnostic(key)?.code).toBe("runtimeUnavailable")
    runtime.acceptOverlayOutcome(key, "rendered")
    expect(runtime.overlayDiagnostic(key)).toBeUndefined()
    runtime.replaceAsset(key)
    expect(runtime.hasOverlayRenderedAsset(key)).toBe(false)
    runtime.markAssetRendered(key)
    runtime.recordContextLoss(key)
    expect(runtime.hasRenderedAsset(key)).toBe(false)
  })

  it("withdraws active frame and failure results when a WebView closes", () => {
    const runtime = new PetSkinRuntime()
    const notify = jest.fn()
    runtime.onAssetOutcome(notify)
    runtime.markAssetRendered("sprite-v2:cloud")
    runtime.recordAssetFailure("live2d:m1", "engineFailed")
    runtime.destroy()
    expect(notify).toHaveBeenCalledWith("sprite-v2:cloud", "released")
    expect(notify).toHaveBeenCalledWith("live2d:m1", "released")
  })

  it("attempts a thumbnail once per asset without publishing a failed capture", () => {
    const runtime = new PetSkinRuntime()
    const key = "media:mp_demo"
    runtime.acquireLease("desktop", "interactive")
    const preview = runtime.acquireLease("preview", "thumbnail", key)
    const capture = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("encode")
      })
      .mockReturnValue("data:image/png;base64,frame")
    runtime.captureSnapshotOnce(key, capture)
    runtime.captureSnapshotOnce(key, capture)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(preview.mode()).toBe("placeholder")
    expect(runtime.hasSnapshot(key)).toBe(false)
    runtime.replaceAsset(key)
    runtime.captureSnapshotOnce(key, capture)
    expect(preview.mode()).toBe("snapshot")
    expect(preview.snapshot()).toBe("data:image/png;base64,frame")
  })

  it("drops cached snapshots when the same media id gets new bytes", () => {
    const runtime = new PetSkinRuntime()
    const key = "media:mp_demo"
    expect(runtime.hasSnapshot(key)).toBe(false)
    runtime.publishSnapshot(key, "data:image/png;base64,abc")
    expect(runtime.hasSnapshot(key)).toBe(true)
    runtime.replaceAsset(key)
    expect(runtime.hasSnapshot(key)).toBe(false)
  })

  it("discards a successful stale load after replacing the same asset id", async () => {
    const runtime = new PetSkinRuntime()
    const key = "sprite-v2:cloud"
    let settle!: (value: string) => void
    const first = runtime.loadAsset(
      key,
      () =>
        new Promise<string>((resolve) => {
          settle = resolve
        })
    )
    runtime.replaceAsset(key)
    const fresh = jest.fn(async () => "new")
    expect(await runtime.loadAsset(key, fresh)).toBe("new")
    settle("old")
    expect(await first).toBeUndefined()
    expect(await runtime.loadAsset(key, fresh)).toBe("new")
    expect(fresh).toHaveBeenCalledTimes(1)
    expect(runtime.retryGeneration(key)).toBe(1)
  })

  it("releases a single frame without revoking a different pack or frame", () => {
    const revokeObjectURL = jest.fn()
    const createObjectURL = jest
      .fn()
      .mockReturnValueOnce("blob:first")
      .mockReturnValueOnce("blob:second")
    const runtime = new PetSkinRuntime({ createObjectURL, revokeObjectURL })
    const blob = new Blob(["frame"])
    runtime.objectUrl("media:mp_a", blob, "first")
    runtime.objectUrl("media:mp_a", blob, "second")
    runtime.releaseObjectUrl("media:mp_a", "first")
    runtime.releaseObjectUrl("media:mp_a", "first")
    expect(revokeObjectURL.mock.calls).toEqual([["blob:first"]])
    expect(runtime.diagnostics().objectUrls).toBe(1)
    expect(runtime.objectUrl("media:mp_a", blob, "second")).toBe("blob:second")
  })

  it("grants one live lease using the documented priority order", () => {
    const runtime = new PetSkinRuntime()
    const card = runtime.acquireLease("card", "thumbnail")
    const widget = runtime.acquireLease("widget", "interactive")
    const editor = runtime.acquireLease("editor", "configuration")

    expect(card.mode()).toBe("placeholder")
    expect(widget.mode()).toBe("placeholder")
    expect(editor.mode()).toBe("live")
    expect(runtime.diagnostics().activeLiveRenderers).toBe(1)

    editor.release()
    expect(widget.mode()).toBe("live")
    expect(runtime.diagnostics().activeLiveRenderers).toBe(1)
  })

  it("uses a neutral snapshot for non-owning previews when one exists", () => {
    const runtime = new PetSkinRuntime()
    runtime.publishSnapshot("live2d:m1", "data:image/png;base64,abc")
    runtime.acquireLease("widget", "interactive")
    const preview = runtime.acquireLease("card", "thumbnail", "live2d:m1")
    expect(preview.mode()).toBe("snapshot")
    expect(preview.snapshot()).toBe("data:image/png;base64,abc")
  })

  it("caches one object URL per asset and revokes it on invalidation", () => {
    const createObjectURL = jest.fn(() => "blob:atlas")
    const revokeObjectURL = jest.fn()
    const runtime = new PetSkinRuntime({ createObjectURL, revokeObjectURL })
    const blob = new Blob(["atlas"])

    expect(runtime.objectUrl("sprite:momo", blob)).toBe("blob:atlas")
    expect(runtime.objectUrl("sprite:momo", blob)).toBe("blob:atlas")
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(runtime.diagnostics()).toMatchObject({ objectUrls: 1, assetLoads: 1 })

    runtime.invalidateAsset("sprite:momo")
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:atlas")
    expect(runtime.diagnostics().objectUrls).toBe(0)
  })

  it("invalidates a switched asset after its final renderer lease releases", () => {
    const revokeObjectURL = jest.fn()
    const runtime = new PetSkinRuntime({
      createObjectURL: () => "blob:atlas",
      revokeObjectURL,
    })
    const first = runtime.acquireLease("widget", "interactive", "sprite-v2:momo")
    const preview = runtime.acquireLease("preview", "thumbnail", "sprite-v2:momo")
    runtime.objectUrl("sprite-v2:momo", new Blob(["atlas"]))

    first.release()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    preview.release()

    expect(revokeObjectURL).toHaveBeenCalledWith("blob:atlas")
    expect(runtime.diagnostics()).toMatchObject({ activeLiveRenderers: 0, objectUrls: 0 })
  })

  it("owns frame URLs under their pack and releases them together", () => {
    const createObjectURL = jest
      .fn()
      .mockReturnValueOnce("blob:a")
      .mockReturnValueOnce("blob:b")
      .mockReturnValueOnce("blob:other")
    const revokeObjectURL = jest.fn()
    const runtime = new PetSkinRuntime({ createObjectURL, revokeObjectURL })
    const blob = new Blob(["frame"])
    expect(runtime.objectUrl("media:mp_whale", blob, "a.webp")).toBe("blob:a")
    expect(runtime.objectUrl("media:mp_whale", blob, "a.webp")).toBe("blob:a")
    expect(runtime.objectUrl("media:mp_whale", blob, "b.webp")).toBe("blob:b")
    runtime.objectUrl("media:mp_other", blob, "a.webp")
    runtime.invalidateAsset("media:mp_whale")
    expect(revokeObjectURL.mock.calls).toEqual([["blob:a"], ["blob:b"]])
    expect(runtime.diagnostics().objectUrls).toBe(1)
  })

  it("permits one automatic context recovery before degrading", () => {
    const runtime = new PetSkinRuntime()
    expect(runtime.recordContextLoss("live2d:m1")).toEqual({ action: "retry", delayMs: 250 })
    expect(runtime.recordContextLoss("live2d:m1")).toEqual({ action: "degraded" })
    expect(runtime.assetDiagnostic("live2d:m1")).toMatchObject({
      code: "contextLost",
      severity: "error",
      recoverable: true,
    })
    expect(runtime.diagnostics()).toMatchObject({ contextLosses: 2, fallbacks: 1 })
    const retryGeneration = runtime.retryGeneration("live2d:m1")
    runtime.retryAsset("live2d:m1")
    expect(runtime.assetDiagnostic("live2d:m1")).toBeUndefined()
    expect(runtime.retryGeneration("live2d:m1")).toBe(retryGeneration + 1)
    expect(runtime.recordContextLoss("live2d:m1")).toEqual({ action: "retry", delayMs: 250 })
  })

  it("publishes load and render failures as actionable asset diagnostics", () => {
    const runtime = new PetSkinRuntime()
    runtime.recordAssetFailure("live2d:m1", "renderFailed")
    expect(runtime.assetDiagnostic("live2d:m1")).toMatchObject({
      code: "renderFailed",
      detail: "renderFailed",
      recoverable: true,
    })
    runtime.retryAsset("live2d:m1")
    expect(runtime.assetDiagnostic("live2d:m1")).toBeUndefined()

    runtime.recordAssetFailure("live2d:m1", "coreMissing")
    expect(runtime.assetDiagnostic("live2d:m1")?.code).toBe("runtimeUnavailable")
  })

  it("drops cached load state and object URLs before retrying an asset", async () => {
    const revokeObjectURL = jest.fn()
    const runtime = new PetSkinRuntime({
      createObjectURL: () => "blob:atlas",
      revokeObjectURL,
    })
    const loader = jest.fn().mockResolvedValue({ id: "momo" })

    await runtime.loadAsset("sprite-v2:momo", loader)
    runtime.objectUrl("sprite-v2:momo", new Blob(["atlas"]))
    runtime.retryAsset("sprite-v2:momo")
    await runtime.loadAsset("sprite-v2:momo", loader)

    expect(loader).toHaveBeenCalledTimes(2)
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:atlas")
  })

  it("retries missing assets instead of retaining a fulfilled absent value", async () => {
    const runtime = new PetSkinRuntime()
    const load = jest.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce("ready")
    expect(await runtime.loadAsset("live2d:m1", load)).toBeUndefined()
    expect(await runtime.loadAsset("live2d:m1", load)).toBe("ready")
    expect(load).toHaveBeenCalledTimes(2)
  })

  it.each(["missing", "rejected"])(
    "does not evict replacement bytes when a superseded load is %s",
    async (outcome) => {
      const runtime = new PetSkinRuntime()
      let resolve!: (value: undefined) => void, reject!: (error: Error) => void
      const old = runtime.loadAsset(
        "live2d:m1",
        () =>
          new Promise<undefined>((yes, no) => {
            resolve = yes
            reject = no
          })
      )
      const settled = old.catch(() => undefined)
      runtime.retryAsset("live2d:m1")
      const fresh = jest.fn(async () => "new-account-blob")
      await runtime.loadAsset("live2d:m1", fresh)
      if (outcome === "missing") resolve(undefined)
      else reject(new Error("old request failed"))
      await settled
      expect(await runtime.loadAsset("live2d:m1", fresh)).toBe("new-account-blob")
      expect(fresh).toHaveBeenCalledTimes(1)
      expect(runtime.retryGeneration("live2d:m1")).toBe(1)
    }
  )

  it("returns every active resource counter to baseline after repeated cycles", () => {
    const runtime = new PetSkinRuntime({
      createObjectURL: (_blob) => `blob:${Math.random()}`,
      revokeObjectURL: () => {},
    })
    for (let index = 0; index < 20; index += 1) {
      const lease = runtime.acquireLease(`owner-${index}`, "interactive")
      const ticker = runtime.track("tickers")
      const timer = runtime.track("timers")
      const context = runtime.track("webglContexts")
      runtime.objectUrl(`sprite:${index}`, new Blob([String(index)]))
      ticker()
      timer()
      context()
      lease.release()
      runtime.invalidateAsset(`sprite:${index}`)
    }
    expect(runtime.diagnostics()).toMatchObject({
      activeLiveRenderers: 0,
      webglContexts: 0,
      tickers: 0,
      timers: 0,
      objectUrls: 0,
    })
  })

  it("destroys cached WebView resources on pagehide", () => {
    resetPetSkinRuntimeForTests()
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    const createObjectURL = jest.fn(() => "blob:cached")
    const revokeObjectURL = jest.fn()
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL })
    try {
      const runtime = getPetSkinRuntime()
      runtime.objectUrl("sprite-v2:momo", new Blob(["atlas"]))
      const releaseTimer = runtime.track("timers")
      window.dispatchEvent(new Event("pagehide"))

      expect(revokeObjectURL).toHaveBeenCalledWith("blob:cached")
      expect(runtime.diagnostics()).toEqual({
        activeLiveRenderers: 0,
        webglContexts: 0,
        tickers: 0,
        timers: 0,
        objectUrls: 0,
        assetLoads: 0,
        contextLosses: 0,
        fallbacks: 0,
      })
      expect(getPetSkinRuntime()).not.toBe(runtime)
      releaseTimer()
    } finally {
      Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreate })
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: originalRevoke })
      resetPetSkinRuntimeForTests()
    }
  })
})
