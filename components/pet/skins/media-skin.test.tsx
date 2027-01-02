import { generateBones } from "@/lib/pet/bones/generate"
import { act, render, waitFor } from "@testing-library/react"
import { MediaCanvas, mediaSkin } from "./media-skin"
import { getPetSkinRuntime, resetPetSkinRuntimeForTests } from "@/lib/pet/skin-runtime"
import { loadMediaSkinAsset } from "@/lib/pet/media-packs/asset-bridge"
import type { MediaPackAsset } from "@/lib/pet/media-packs/manifest"
import type { PetSkinRenderProps } from "@cognia/plugin-contract/types/pet/index"
import { getWindowRole } from "@/lib/platform/window-role"
jest.mock("@/lib/platform/window-role", () => ({ getWindowRole: jest.fn(() => "web") }))
jest.mock("@/lib/pet/media-packs/asset-bridge", () => ({
  ...jest.requireActual("@/lib/pet/media-packs/asset-bridge"),
  loadMediaSkinAsset: jest.fn(),
}))
jest.mock("./svg-skin", () => ({
  svgSkin: { render: () => <div role="img" aria-label="fallback" /> },
}))
const asset: MediaPackAsset = {
  id: "mp_test",
  manifest: {
    version: 1,
    displayName: "Whale",
    source: "dsh-frames",
    width: 2,
    height: 2,
    clips: {
      idle: {
        kind: "atlas",
        file: "sheet.png",
        frameWidth: 2,
        frameHeight: 2,
        columns: 2,
        frameCount: 3,
        frameMs: 42,
        loop: true,
      },
    },
    states: { idle: ["idle"] },
    ambient: [],
  },
  entries: [{ path: "sheet.png", blob: new Blob(["png"]) }],
  totalBytes: 3,
  createdAt: 0,
}
const clip = asset.manifest.clips.idle as Exclude<
  typeof asset.manifest.clips.idle,
  { kind: "video" }
>
const skinAsset = (input: MediaPackAsset) => ({
  ...input,
  loadClip: jest.fn(async () => input.entries),
})
const drawImage = jest.fn(),
  callbacks = new Map<number, FrameRequestCallback>()
let next = 0
const originals = {
  Image: globalThis.Image,
  raf: globalThis.requestAnimationFrame,
  cancel: globalThis.cancelAnimationFrame,
  create: URL.createObjectURL,
  revoke: URL.revokeObjectURL,
}
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask"] })
  URL.revokeObjectURL = jest.fn()
  resetPetSkinRuntimeForTests()
  callbacks.clear()
  next = 0
  drawImage.mockClear()
  jest
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ clearRect: jest.fn(), drawImage } as never)
  jest
    .spyOn(HTMLCanvasElement.prototype, "toDataURL")
    .mockReturnValue("data:image/png;base64,frame")
  globalThis.Image = class {
    onload?: () => void
    onerror?: () => void
    complete = true
    naturalWidth = 4
    naturalHeight = 4
    set src(_value: string) {
      queueMicrotask(() => this.onload?.())
    }
  } as unknown as typeof Image
  globalThis.requestAnimationFrame = jest.fn((callback) => {
    callbacks.set(++next, callback)
    return next
  })
  globalThis.cancelAnimationFrame = jest.fn((id) => callbacks.delete(id))
  URL.createObjectURL = jest.fn(() => "blob:frame")
  URL.revokeObjectURL = jest.fn()
  jest.mocked(loadMediaSkinAsset).mockResolvedValue(skinAsset(asset))
})
afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
  globalThis.Image = originals.Image
  globalThis.requestAnimationFrame = originals.raf
  globalThis.cancelAnimationFrame = originals.cancel
  URL.createObjectURL = originals.create
  URL.revokeObjectURL = originals.revoke
})
async function tick(milliseconds: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(milliseconds)
  })
}

it("retains a single overlay channel until the last media renderer unmounts", async () => {
  const original = globalThis.BroadcastChannel
  const channel = { onmessage: null, postMessage: jest.fn(), close: jest.fn() }
  globalThis.BroadcastChannel = jest.fn(() => channel) as unknown as typeof BroadcastChannel
  jest.mocked(getWindowRole).mockReturnValue("overlay")
  const props: PetSkinRenderProps = {
    bones: generateBones("lease"),
    state: "idle",
    oneShot: null,
    size: 64,
    reducedMotion: true,
    selection: { skinId: "media", packId: asset.id },
  }
  jest.mocked(loadMediaSkinAsset).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
  const first = render(<>{mediaSkin.render(props)}</>)
  const second = render(<>{mediaSkin.render(props)}</>)
  try {
    await act(async () => {
      await Promise.resolve()
    })
    expect(globalThis.BroadcastChannel).toHaveBeenCalledTimes(1)
    expect(channel.postMessage).toHaveBeenCalledWith({ v: 1, t: "hello" })
    expect(getPetSkinRuntime().assetDiagnostic("media:mp_test")?.code).toBe("assetMissing")
    first.unmount()
    await Promise.resolve()
    expect(channel.close).not.toHaveBeenCalled()
    second.unmount()
    await Promise.resolve()
    expect(channel.close).toHaveBeenCalledTimes(1)
  } finally {
    first.unmount()
    second.unmount()
    await Promise.resolve()
    jest.mocked(getWindowRole).mockReturnValue("web")
    globalThis.BroadcastChannel = original
  }
})

it("decodes ordered WebP frames through separate image URLs", async () => {
  const frames: MediaPackAsset = {
    ...asset,
    entries: ["a.webp", "b.webp"].map((path) => ({ path, blob: new Blob([path]) })),
    totalBytes: 12,
  }
  const ordered = { kind: "frames" as const, frames: ["b.webp", "a.webp"], frameMs: 42, loop: true }
  render(
    <MediaCanvas
      asset={frames}
      clip={ordered}
      size={256}
      reducedMotion={false}
      onEnded={jest.fn()}
      onError={jest.fn()}
    />
  )
  await act(async () => {
    await Promise.resolve()
  })
  await tick(0)
  await tick(42)
  expect(URL.createObjectURL).toHaveBeenCalledTimes(2)
  expect(jest.mocked(URL.createObjectURL).mock.calls[0][0]).toBe(frames.entries[1].blob)
  expect(jest.mocked(URL.createObjectURL).mock.calls[1][0]).toBe(frames.entries[0].blob)
  expect(drawImage).toHaveBeenCalledTimes(2)
})

it("plays both directions to completion when reversing a step without returning to idle", async () => {
  const sequence = skinAsset({
    ...asset,
    manifest: { ...asset.manifest, states: { idle: ["idle"], walking: ["idle"] } },
  })
  jest.mocked(loadMediaSkinAsset).mockResolvedValue(sequence)
  const step = (facing: "left" | "right", onActionEnd: () => void) => (
    <>
      {mediaSkin.render({
        bones: generateBones("walk"),
        state: "idle",
        oneShot: null,
        selection: { skinId: "media", packId: asset.id },
        locomotion: { mode: "walking", facing },
        size: 96,
        reducedMotion: false,
        onActionEnd,
      })}
    </>
  )
  const left = jest.fn()
  const right = jest.fn()
  const view = render(step("left", left))
  await tick(0)
  await tick(126)
  expect(left).toHaveBeenCalledTimes(1)
  view.rerender(step("right", right))
  await tick(125)
  expect(right).not.toHaveBeenCalled()
  await tick(1)
  expect(right).toHaveBeenCalledTimes(1)
  expect(left).toHaveBeenCalledTimes(1)
  expect(sequence.loadClip).toHaveBeenCalledTimes(1)
})

it("returns one-shots to idle, rotates ambient clips and respects noMirror", async () => {
  const single = { ...clip, frameCount: 1, frameMs: 42 }
  const sequence: MediaPackAsset = {
    ...asset,
    manifest: {
      ...asset.manifest,
      clips: {
        idle: single,
        touch: { ...single, loop: false, noMirror: true },
        stretch: { ...single, loop: false },
      },
      states: { idle: ["idle"], pet: ["touch"] },
      ambient: ["stretch"],
    },
  }
  jest.mocked(loadMediaSkinAsset).mockResolvedValue(skinAsset(sequence))
  const props = {
    bones: generateBones("media-test"),
    stage: "baby",
    state: "idle",
    oneShot: "petted",
    onActionEnd: jest.fn(),
    reducedMotion: false,
    size: 256,
    selection: { skinId: "media", packId: asset.id },
    locomotion: { mode: "resting", facing: "left" },
  } as PetSkinRenderProps
  const view = render(<>{mediaSkin.render(props)}</>)
  await waitFor(() =>
    expect(view.container.querySelector('[data-media-clip="touch"]')).toBeInTheDocument()
  )
  expect(
    (view.container.querySelector('[data-media-clip="touch"]') as HTMLElement).style.transform
  ).toBe("")
  await tick(0)
  await tick(42)
  expect(props.onActionEnd).toHaveBeenCalledTimes(1)
  view.rerender(<>{mediaSkin.render({ ...props, oneShot: null })}</>)
  await tick(0)
  expect(view.container.querySelector('[data-media-clip="idle"]')).toBeInTheDocument()
  expect(
    (view.container.querySelector('[data-media-clip="idle"]') as HTMLElement).style.transform
  ).toBe("scaleX(-1)")
  for (let i = 1; i <= 4; i++) {
    await tick(42)
  }
  expect(view.container.querySelector('[data-media-clip="stretch"]')).toBeInTheDocument()
  await tick(42)
  expect(view.container.querySelector('[data-media-clip="idle"]')).toBeInTheDocument()
})
it("draws actual atlas cells by elapsed time and completes without a leaked ticker", async () => {
  const ended = jest.fn(),
    error = jest.fn()
  const { unmount } = render(
    <MediaCanvas
      asset={asset}
      clip={clip}
      size={256}
      reducedMotion={false}
      onEnded={ended}
      onError={error}
    />
  )
  await act(async () => {
    await Promise.resolve()
  })
  await tick(0)
  await tick(84)
  expect(drawImage.mock.calls.at(-1)?.slice(1, 5)).toEqual([0, 2, 2, 2])
  await tick(42)
  expect(ended).toHaveBeenCalledTimes(1)
  expect(error).not.toHaveBeenCalled()
  expect(getPetSkinRuntime().diagnostics().tickers).toBe(0)
  unmount()
  expect(callbacks.size).toBe(0)
})
it("times a one-shot from the first visible cell when the image arrives late", async () => {
  let loaded!: () => void
  globalThis.Image = class {
    onload?: () => void
    complete = false
    naturalWidth = 4
    naturalHeight = 4
    set src(_value: string) {
      loaded = () => {
        this.complete = true
        this.onload?.()
      }
    }
  } as unknown as typeof Image
  const ended = jest.fn()
  render(
    <MediaCanvas
      asset={asset}
      clip={clip}
      size={128}
      reducedMotion={false}
      onEnded={ended}
      onError={jest.fn()}
    />
  )
  await tick(320)
  expect(ended).not.toHaveBeenCalled()
  expect(drawImage).not.toHaveBeenCalled()
  loaded()
  expect(drawImage.mock.calls[0]?.slice(1, 5)).toEqual([0, 0, 2, 2])
  await tick(125)
  expect(ended).not.toHaveBeenCalled()
  await tick(1)
  expect(ended).toHaveBeenCalledTimes(1)
})
it("keeps a large active atlas decoded until its clip unmounts", async () => {
  globalThis.Image = class {
    onload?: () => void
    complete = true
    naturalWidth = 3968
    naturalHeight = 4216
    set src(_value: string) {
      queueMicrotask(() => this.onload?.())
    }
  } as unknown as typeof Image
  const atlas = {
    kind: "atlas" as const,
    file: "sheet.png",
    frameWidth: 248,
    frameHeight: 248,
    columns: 16,
    frameCount: 257,
    frameMs: 10700 / 257,
    loop: false,
  }
  const view = render(
    <MediaCanvas
      asset={asset}
      clip={atlas}
      size={160}
      reducedMotion={false}
      onEnded={jest.fn()}
      onError={jest.fn()}
    />
  )
  await tick(0)
  await tick(420)
  expect(drawImage.mock.calls.length).toBeGreaterThanOrEqual(10)
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  view.unmount()
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
})
it("freezes on pause, resumes its frame clock, and renders a still without RAF for reduced motion", async () => {
  const props = {
    asset,
    clip,
    size: 256,
    reducedMotion: false,
    onEnded: jest.fn(),
    onError: jest.fn(),
  }
  const { rerender } = render(<MediaCanvas {...props} />)
  await act(async () => {
    await Promise.resolve()
  })
  await tick(0)
  await tick(84)
  rerender(<MediaCanvas {...props} paused />)
  await act(async () => {
    await Promise.resolve()
  })
  expect(callbacks.size).toBe(0)
  expect(drawImage.mock.calls.at(-1)?.slice(1, 5)).toEqual([0, 2, 2, 2])
  rerender(<MediaCanvas {...props} />)
  await tick(10)
  expect(getPetSkinRuntime().diagnostics().tickers).toBe(1)
  rerender(<MediaCanvas {...props} reducedMotion />)
  expect(callbacks.size).toBe(0)
  expect(getPetSkinRuntime().diagnostics().tickers).toBe(0)
})
it("loads the selected media through the registered skin and recovers after an explicit retry", async () => {
  jest.mocked(loadMediaSkinAsset).mockResolvedValueOnce(undefined)
  const props = {
    bones: generateBones("media-test"),
    stage: "baby",
    state: "idle",
    oneShot: null,
    reducedMotion: true,
    size: 256,
    selection: { skinId: "media", packId: asset.id },
  } as PetSkinRenderProps
  const view = render(<>{mediaSkin.render(props)}</>)
  await waitFor(() =>
    expect(getPetSkinRuntime().assetDiagnostic(`media:${asset.id}`)?.code).toBe("assetMissing")
  )
  expect(view.getByRole("img", { name: "fallback" })).toBeVisible()
  act(() => getPetSkinRuntime().retryAsset(`media:${asset.id}`))
  await waitFor(() => expect(view.container.querySelector("canvas")).toBeInTheDocument())
})

it("finishes a clip even when its optional thumbnail cannot be encoded", async () => {
  const onEnded = jest.fn(),
    onError = jest.fn()
  jest.mocked(HTMLCanvasElement.prototype.toDataURL).mockImplementation(() => {
    throw new Error("snapshot unavailable")
  })
  render(
    <MediaCanvas
      asset={asset}
      clip={{ ...clip, loop: false }}
      size={96}
      reducedMotion={false}
      onEnded={onEnded}
      onError={onError}
    />
  )
  await tick(0)
  await tick(126)
  expect(drawImage).toHaveBeenCalledTimes(3)
  expect(onEnded).toHaveBeenCalledTimes(1)
  expect(onError).not.toHaveBeenCalled()
  expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1)
  expect(getPetSkinRuntime().diagnostics().tickers).toBe(0)
})

it("shares clip decode and snapshot across cycles, then releases the cache", async () => {
  const load = skinAsset(asset)
  jest.mocked(loadMediaSkinAsset).mockResolvedValue(load)
  const props = {
    bones: generateBones("sample"),
    state: "idle",
    oneShot: null,
    reducedMotion: false,
    size: 96,
    selection: { skinId: "media", packId: asset.id },
  } as const
  const view = render(<>{mediaSkin.render(props)}</>)
  await tick(0)
  for (let i = 0; i < 4; i++) await tick(126)
  expect(drawImage.mock.calls.length).toBeGreaterThanOrEqual(12)
  expect(load.loadClip).toHaveBeenCalledTimes(1)
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1)
  view.unmount()
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
  expect(getPetSkinRuntime().diagnostics()).toMatchObject({ tickers: 0, objectUrls: 0 })
})

it("holds the last error frame until the real state changes", async () => {
  const error = { ...clip, loop: false }
  jest.mocked(loadMediaSkinAsset).mockResolvedValue(
    skinAsset({
      ...asset,
      manifest: {
        ...asset.manifest,
        states: { ...asset.manifest.states, error: ["oops"] },
        clips: { ...asset.manifest.clips, oops: error },
      },
    })
  )
  const props = {
    bones: generateBones("sample"),
    state: "error",
    oneShot: null,
    reducedMotion: false,
    size: 96,
    selection: { skinId: "media", packId: asset.id },
  } as const
  const view = render(<>{mediaSkin.render(props)}</>)
  await tick(0)
  await tick(1000)
  expect(view.container.querySelector('[data-media-clip="oops"]')).toBeInTheDocument()
  expect(drawImage.mock.calls.at(-1)?.slice(1, 5)).toEqual([0, 2, 2, 2])
  expect(getPetSkinRuntime().diagnostics().tickers).toBe(0)
  view.rerender(<>{mediaSkin.render({ ...props, state: "idle" })}</>)
  await tick(0)
  expect(view.container.querySelector('[data-media-clip="idle"]')).toBeInTheDocument()
})

it("wakes at most twelve times a second in low power with no continuous RAF", async () => {
  const fast = { ...clip, frameCount: 60, frameWidth: 1, frameHeight: 1, columns: 1, frameMs: 20 }
  const schedule = jest.spyOn(globalThis, "setTimeout")
  const view = render(
    <MediaCanvas
      asset={asset}
      clip={fast}
      lowPower
      reducedMotion={false}
      size={80}
      onEnded={jest.fn()}
      onError={jest.fn()}
    />
  )
  await tick(1000)
  expect(schedule.mock.calls.filter(([, ms]) => Number(ms) > 0).length).toBeLessThanOrEqual(13)
  expect(requestAnimationFrame).not.toHaveBeenCalled()
  view.unmount()
})

it("wakes from long idle without a continuous timer loop and advances the ambient pool", async () => {
  const long = { ...clip, frameCount: 1, frameMs: 4000 }
  const input = skinAsset({
    ...asset,
    manifest: {
      ...asset.manifest,
      clips: { idle: long, yawn: { ...long, loop: false }, blink: { ...long, loop: false } },
      ambient: ["yawn", "blink"],
    },
  })
  jest.mocked(loadMediaSkinAsset).mockResolvedValue(input)
  const view = render(
    <>
      {mediaSkin.render({
        bones: generateBones("sleepy"),
        state: "idle",
        oneShot: null,
        reducedMotion: false,
        size: 96,
        selection: { skinId: "media", packId: asset.id },
      })}
    </>
  )
  await tick(0)
  for (let i = 0; i < 3; i++) await tick(4000)
  expect(getPetSkinRuntime().diagnostics().tickers).toBe(0)
  await tick(4000)
  expect(view.container.querySelector('[data-media-clip="yawn"]')).toBeInTheDocument()
  await tick(4000)
  for (let i = 0; i < 4; i++) await tick(4000)
  expect(view.container.querySelector('[data-media-clip="blink"]')).toBeInTheDocument()
  view.unmount()
  expect(getPetSkinRuntime().diagnostics().tickers).toBe(0)
})
it.each([
  ["auto", false, 2000],
  ["full", false, 1000],
  ["full", true, 3000],
] as const)("uses the authored idle cadence for %s/%s", async (motionPreference, lowPower, at) => {
  const long = { ...clip, frameCount: 1, frameMs: 4000 }
  const input = skinAsset({
    ...asset,
    manifest: {
      ...asset.manifest,
      clips: { idle: long, stretch: { ...long, loop: false } },
      idleMicroIntervalsMs: { lively: [1000, 1000], normal: [2000, 2000], quiet: [3000, 3000] },
      ambient: ["stretch"],
    },
  })
  jest.mocked(loadMediaSkinAsset).mockResolvedValue(input)
  const view = render(
    <>
      {mediaSkin.render({
        bones: generateBones("awake"),
        state: "idle",
        oneShot: null,
        reducedMotion: false,
        motionPreference,
        lowPower,
        size: 96,
        selection: { skinId: "media", packId: asset.id },
      })}
    </>
  )
  await tick(0)
  await tick(at - 1)
  expect(view.container.querySelector('[data-media-clip="idle"]')).toBeInTheDocument()
  await tick(1)
  expect(view.container.querySelector('[data-media-clip="stretch"]')).toBeInTheDocument()
})
