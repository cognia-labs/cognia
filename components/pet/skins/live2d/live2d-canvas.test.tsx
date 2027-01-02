import { render, waitFor, act } from "@testing-library/react"
import { useLiveQuery } from "dexie-react-hooks"
import type { PetBones } from "@cognia/plugin-contract/types/pet/index"

jest.mock("dexie-react-hooks", () => ({ useLiveQuery: jest.fn() }))

const quiescenceArgs = jest.fn()
jest.mock("@/hooks/pet/use-idle-quiescence", () => {
  const actual = jest.requireActual<typeof import("@/hooks/pet/use-idle-quiescence")>(
    "@/hooks/pet/use-idle-quiescence"
  )
  return {
    useIdleQuiescence: (...args: Parameters<typeof actual.useIdleQuiescence>) => {
      quiescenceArgs(...args)
      return actual.useIdleQuiescence(...args)
    },
  }
})
jest.mock("@/lib/db/pet-models", () => ({ getPetModel: jest.fn() }))

// pixi.js and the engine loader are WebGL/Cubism runtimes jsdom can't host.
// Mock the loader module and the DB; pixi.js is mocked inline with shared
// jest.fn handles so each lifecycle call can be asserted directly.
const addChild = jest.fn()
const resize = jest.fn()
const tickerStop = jest.fn()
const tickerStart = jest.fn()
const tickerAdd = jest.fn()
const tickerRemove = jest.fn()
const appDestroy = jest.fn()
const appInit = jest.fn(() => Promise.resolve())
const appRender = jest.fn()
const readPixels = jest.fn()

const tickerState: { maxFPS?: number } = {}
jest.mock("pixi.js", () => ({
  Application: class {
    stage = { addChild }
    renderer = {
      resize,
      gl: {
        drawingBufferWidth: 192,
        drawingBufferHeight: 192,
        RGBA: 6408,
        UNSIGNED_BYTE: 5121,
        readPixels,
      },
    }
    ticker = Object.assign(tickerState, {
      stop: tickerStop,
      start: tickerStart,
      add: tickerAdd,
      remove: tickerRemove,
    })
    init = appInit
    destroy = appDestroy
    render = appRender
  },
}))

/** Invoke the guarded render listener the canvas registered on the ticker. */
function runGuardedRender() {
  const cb = tickerAdd.mock.calls.at(-1)?.[0] as (() => void) | undefined
  cb?.()
}

const ensureCubismCore = jest.fn(async () => true)
jest.mock("@/lib/pet/live2d/core-loader", () => ({
  ensureCubismCore: () => ensureCubismCore(),
}))

const load = jest.fn()
jest.mock("@/lib/pet/live2d/loader", () => ({
  createLive2dLoader: () => ({ load }),
}))

const loadLive2dSkinAsset = jest.fn()
jest.mock("@/lib/pet/skin-assets", () => ({
  loadLive2dSkinAsset: (...a: unknown[]) => loadLive2dSkinAsset(...a),
}))

// The canvas registers the Live2D render pipe before building the renderer; the
// registrar imports pixi + the engine, both unavailable in jsdom. Stub it and
// keep a handle so the "registers before init" ordering can be asserted.
const ensureLive2dPluginRegistered = jest.fn((..._args: unknown[]) => Promise.resolve())
jest.mock("@/lib/pet/live2d/register-plugin", () => ({
  ensureLive2dPluginRegistered: (...a: unknown[]) => ensureLive2dPluginRegistered(...a),
}))

import Live2dCanvas from "./live2d-canvas"

const bones = {} as PetBones

function makeLoadedModel() {
  return {
    width: 200,
    height: 400,
    anchor: { set: jest.fn() },
    position: { set: jest.fn() },
    scale: { set: jest.fn() },
    motion: jest.fn(),
    expression: jest.fn(),
    internalModel: {
      motionManager: { stopAllMotions: jest.fn() },
      on: jest.fn(),
      off: jest.fn(),
      coreModel: { setParameterValueById: jest.fn() },
    },
  }
}

const row = {
  id: "m1",
  name: "Hiyori",
  source: "import" as const,
  settingsPath: "Hiyori.model3.json",
  motionGroups: ["Idle", "Tap"],
  expressionIds: ["happy"],
  totalBytes: 1000,
  createdAt: 0,
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(useLiveQuery).mockReturnValue(undefined)
  tickerState.maxFPS = undefined
  loadLive2dSkinAsset.mockResolvedValue({
    row,
    entries: [{ path: "Hiyori.model3.json", blob: new Blob(["{}"]) }],
  })
  Object.defineProperty(HTMLCanvasElement.prototype, "toDataURL", {
    configurable: true,
    value: jest.fn(() => "data:image/png;base64,snapshot"),
  })
})

function renderCanvas(props: Partial<React.ComponentProps<typeof Live2dCanvas>> = {}) {
  return render(
    <Live2dCanvas
      modelId="m1"
      bones={bones}
      state="idle"
      oneShot={null}
      reducedMotion={false}
      size={96}
      {...props}
    />
  )
}

describe("Live2dCanvas", () => {
  it("advertises exactly the gestures implemented by the loaded model and its draft", async () => {
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    loadLive2dSkinAsset.mockResolvedValue({
      row: { ...row, motionGroups: ["Idle", "TapHead"], expressionIds: [] },
      entries: [],
    })
    const report = jest.fn()
    const props = {
      modelId: "m1",
      bones,
      state: "idle" as const,
      oneShot: null,
      reducedMotion: false,
      size: 96,
      onCapabilitiesChange: report,
    }
    const { rerender } = renderCanvas(props)
    await waitFor(() =>
      expect(report).toHaveBeenLastCalledWith(
        expect.objectContaining({ oneShots: true, actions: ["happy", "petted", "love"] })
      )
    )
    rerender(
      <Live2dCanvas
        {...props}
        motionOverrides={{ "shot:love": {}, "shot:wave": { motionGroup: "TapHead" } }}
      />
    )
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ actions: ["wave", "happy", "petted"] })
    )
  })

  it("uses the same authored movement groups for playback and capabilities, and releases them on change", async () => {
    const loaded = makeLoadedModel()
    loaded.motion.mockResolvedValue(true)
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    loadLive2dSkinAsset.mockResolvedValue({
      row: { ...row, motionGroups: ["Idle", "Tap", "Dragging", "Falling"] },
      entries: [],
    })
    const props = {
      modelId: "m1",
      bones,
      state: "thinking" as const,
      oneShot: null,
      reducedMotion: false,
      size: 96,
      onActionEnd: jest.fn(),
      onPlaybackChange: jest.fn(),
      onCapabilitiesChange: jest.fn(),
    }
    const { container, rerender } = renderCanvas({ ...props, held: true })
    await waitFor(() =>
      expect(props.onPlaybackChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ clip: "Dragging", substitute: false })
      )
    )
    expect(props.onCapabilitiesChange).toHaveBeenCalledWith(
      expect.objectContaining({ heldPose: true, locomotion: true, walking: false })
    )
    expect(loaded.motion).toHaveBeenLastCalledWith("Dragging", 0, 3, { loop: true })
    expect(tickerStart).toHaveBeenCalled()
    expect(container.querySelector("canvas")?.style.transform).toBe("")
    rerender(<Live2dCanvas {...props} state="waiting" held />)
    expect(loaded.motion).toHaveBeenCalledTimes(1)
    rerender(<Live2dCanvas {...props} locomotion={{ mode: "falling", facing: "left" }} />)
    expect(loaded.internalModel.motionManager.stopAllMotions).toHaveBeenCalledTimes(1)
    expect(loaded.motion).toHaveBeenLastCalledWith("Falling", 0, 3, { loop: true })
    await waitFor(() =>
      expect(props.onPlaybackChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ clip: "Falling", substitute: false })
      )
    )
    expect(props.onActionEnd).not.toHaveBeenCalled()
    rerender(<Live2dCanvas {...props} />)
    expect(loaded.internalModel.motionManager.stopAllMotions).toHaveBeenCalledTimes(2)
    expect(loaded.motion).toHaveBeenLastCalledWith("Idle", 0, 2)
    expect(tickerStop).not.toHaveBeenCalled()
  })

  it("pauses and identifies substitutes for unsupported poses but lets direct auditions play", async () => {
    const loaded = makeLoadedModel()
    loaded.motion.mockResolvedValue(true)
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    const props = {
      modelId: "m1",
      bones,
      state: "waiting" as const,
      oneShot: null,
      reducedMotion: false,
      size: 96,
      onCapabilitiesChange: jest.fn(),
      onPlaybackChange: jest.fn(),
    }
    const { container, rerender } = renderCanvas({ ...props, held: true })
    await waitFor(() => expect(props.onCapabilitiesChange).toHaveBeenCalled())
    expect(props.onCapabilitiesChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ heldPose: false, locomotion: false, walking: false })
    )
    expect(tickerStart).not.toHaveBeenCalled()
    expect(tickerStop).toHaveBeenCalled()
    expect(loaded.motion).not.toHaveBeenCalled()
    expect(props.onPlaybackChange).toHaveBeenLastCalledWith({
      clip: "waiting",
      clipKind: "pose",
      stillFrame: 0,
      substitute: true,
    })
    expect(container.querySelector("canvas")?.style.transform).toContain("rotate")
    rerender(<Live2dCanvas {...props} held previewClip="Tap" />)
    expect(container.querySelector("canvas")?.style.transform).toBe("")
    expect(loaded.motion).toHaveBeenLastCalledWith("Tap", 0, 3, { loop: false })
    expect(tickerStart).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(props.onPlaybackChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ clip: "Tap", substitute: false })
      )
    )
    const locomotion = { mode: "falling", facing: "left" } as const
    rerender(<Live2dCanvas {...props} locomotion={locomotion} previewClip="Tap" />)
    expect(loaded.motion).toHaveBeenCalledTimes(1)
    rerender(<Live2dCanvas {...props} locomotion={locomotion} />)
    expect(tickerStop).toHaveBeenCalledTimes(2)
    expect(props.onPlaybackChange).toHaveBeenLastCalledWith({
      clip: "waiting",
      clipKind: "pose",
      stillFrame: 0,
      substitute: true,
    })
    expect(container.querySelector("canvas")?.style.transform).toBe("")
    rerender(<Live2dCanvas {...props} />)
    expect(tickerStart).toHaveBeenCalledTimes(2)
    expect(loaded.motion).toHaveBeenLastCalledWith("Idle", 0, 2)
  })

  it("plays an authored walk once until Cubism signals completion", async () => {
    const loaded = makeLoadedModel()
    loaded.motion.mockResolvedValue(true)
    const handlers = new Set<() => void>()
    Object.assign(loaded.internalModel.motionManager, {
      on: (_event: string, handle: () => void) => handlers.add(handle),
      off: (_event: string, handle: () => void) => handlers.delete(handle),
    })
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    loadLive2dSkinAsset.mockResolvedValue({
      row: { ...row, motionGroups: ["Idle", "Walk"] },
      entries: [],
    })
    const props = {
      modelId: "m1",
      bones,
      state: "idle" as const,
      oneShot: null,
      reducedMotion: false,
      size: 96,
      locomotion: { mode: "walking", facing: "left" } as const,
      onCapabilitiesChange: jest.fn(),
      onActionEnd: jest.fn(),
      onPlaybackChange: jest.fn(),
    }
    const { rerender } = renderCanvas(props)
    await waitFor(() =>
      expect(props.onPlaybackChange).toHaveBeenCalledWith(
        expect.objectContaining({ clip: "Walk", substitute: false })
      )
    )
    expect(props.onCapabilitiesChange).toHaveBeenCalledWith(
      expect.objectContaining({ heldPose: false, walking: true, locomotion: true })
    )
    expect(loaded.motion).toHaveBeenCalledWith("Walk", 0, 3, { loop: false })
    expect(props.onActionEnd).not.toHaveBeenCalled()
    for (const finish of handlers) {
      finish()
      finish()
    }
    expect(props.onActionEnd).toHaveBeenCalledTimes(1)
    const next = jest.fn()
    rerender(<Live2dCanvas {...props} onActionEnd={next} />)
    expect(loaded.motion).toHaveBeenCalledTimes(2)
    rerender(<Live2dCanvas {...props} held onActionEnd={next} />)
    for (const finish of handlers) finish()
    expect(next).not.toHaveBeenCalled()
  })

  it("retires an unplayable authored group and stops the ticker for its substitute", async () => {
    const loaded = makeLoadedModel()
    loaded.motion.mockResolvedValue(false)
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    loadLive2dSkinAsset.mockResolvedValue({
      row: { ...row, motionGroups: ["Idle", "Held", "Falling"] },
      entries: [
        {
          path: row.settingsPath,
          blob: new Blob(['{"FileReferences":{"Motions":{"Falling":[]}}}']),
        },
      ],
    })
    const onCapabilitiesChange = jest.fn(),
      onPlaybackChange = jest.fn()
    const { container } = renderCanvas({ held: true, onCapabilitiesChange, onPlaybackChange })
    await waitFor(() =>
      expect(onCapabilitiesChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ heldPose: false, locomotion: false })
      )
    )
    expect(loaded.motion).toHaveBeenCalledTimes(1)
    expect(loaded.motion).toHaveBeenCalledWith("Held", 0, 3, { loop: true })
    expect(tickerStop).toHaveBeenCalled()
    expect(container.querySelector("canvas")?.style.transform).toContain("rotate")
    expect(onPlaybackChange).toHaveBeenLastCalledWith({
      clip: "idle",
      clipKind: "pose",
      stillFrame: 0,
      substitute: true,
    })
  })

  it("commits a single still pose for paused and reduced states without changing the base rig", async () => {
    const loaded = makeLoadedModel()
    const ids = ["HeadPitch", "ParamEyeLOpen", "ParamEyeROpen"]
    const values = [0, 1, 1]
    const poses: number[][] = []
    Object.assign(loaded.internalModel.coreModel, {
      getParameterCount: () => ids.length,
      getParameterId: (index: number) => ids[index],
      getParameterValueByIndex: (index: number) => values[index],
      setParameterValueByIndex: (index: number, value: number) => {
        values[index] = value
      },
      update: () => poses.push([...values]),
    })
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    const props = {
      modelId: "m1",
      bones,
      oneShot: null,
      size: 128,
      parameterMappingOverrides: { headY: "HeadPitch" },
    }
    const { rerender } = renderCanvas({ ...props, state: "sleeping", reducedMotion: true })
    await waitFor(() => expect(poses).toHaveLength(1))
    expect(poses[0][0]).toBeLessThan(0)
    expect(poses[0].slice(1)).toEqual([0, 0])
    expect(values).toEqual([0, 1, 1])
    rerender(<Live2dCanvas {...props} state="waiting" paused reducedMotion={false} />)
    expect(poses[1][0]).toBeGreaterThan(0)
    expect(poses[1].slice(1)).toEqual([1, 1])
    rerender(<Live2dCanvas {...props} state="idle" paused reducedMotion={false} />)
    expect(poses[2]).toEqual([0, 1, 1])
    expect(appRender).toHaveBeenCalledTimes(3)
    expect(loaded.motion).not.toHaveBeenCalled()
    expect(tickerStart).not.toHaveBeenCalled()
  })

  it("auditions the chosen group in the loaded model and reports its completion", async () => {
    const model = makeLoadedModel()
    model.motion.mockResolvedValue(true)
    const handlers = new Set<() => void>()
    Object.assign(model.internalModel.motionManager, {
      on: (event: string, handle: () => void) => {
        if (event === "motionFinish") handlers.add(handle)
      },
      off: (_event: string, handle: () => void) => handlers.delete(handle),
    })
    load.mockResolvedValue({ ok: true, model, dispose: jest.fn() })
    const onActionEnd = jest.fn()
    renderCanvas({ previewClip: "Tap", onActionEnd })
    await waitFor(() => expect(model.motion).toHaveBeenCalledWith("Tap", 0, 3, { loop: false }))
    for (const finish of handlers) finish()
    expect(onActionEnd).toHaveBeenCalledTimes(1)
  })

  it("leaves the engine import untouched when the local Cubism Core fails", async () => {
    const onError = jest.fn()
    ensureCubismCore.mockResolvedValueOnce(false)
    renderCanvas({ onError })
    await waitFor(() => expect(onError).toHaveBeenCalledWith("coreMissing"))
    expect(ensureLive2dPluginRegistered).not.toHaveBeenCalled()
    expect(appInit).not.toHaveBeenCalled()
  })

  it("writes real Cubism indices and advertises only mapped parameters", async () => {
    const loaded = makeLoadedModel()
    const setParameterValueByIndex = jest.fn()
    const onCapabilitiesChange = jest.fn()
    Object.assign(loaded.internalModel.coreModel, {
      getParameterCount: () => 2,
      getParameterId: (index: number) => ({
        getString: () => ({ s: ["ParamMouthOpenY", "ParamAngleX"][index] }),
      }),
      setParameterValueByIndex,
    })
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    const { rerender } = renderCanvas({
      onCapabilitiesChange,
      lookTarget: { x: 0.5, y: 0, updatedAt: 1, source: "window" },
    })
    await waitFor(() =>
      expect(onCapabilitiesChange).toHaveBeenCalledWith(
        expect.objectContaining({ gaze: true, speaking: true, oneShots: true })
      )
    )
    loaded.internalModel.on.mock.calls.find(([name]) => name === "beforeModelUpdate")![1]()
    expect(setParameterValueByIndex).toHaveBeenCalledWith(1, 6)
    expect(loaded.internalModel.coreModel.setParameterValueById).not.toHaveBeenCalled()
    rerender(
      <Live2dCanvas
        modelId="m1"
        bones={bones}
        state="idle"
        oneShot={null}
        reducedMotion={false}
        size={96}
        parameterMappingOverrides={{ headX: null, mouthOpen: null }}
        onCapabilitiesChange={onCapabilitiesChange}
      />
    )
    await waitFor(() =>
      expect(onCapabilitiesChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ gaze: false, speaking: false })
      )
    )
    expect(appInit).toHaveBeenCalledTimes(1)
  })

  it("checks the actual render buffer before resolving normalized model hit areas", async () => {
    const loaded = makeLoadedModel()
    const onHitTestChange = jest.fn()
    const hitTest = jest.fn().mockReturnValue(["Body", "Tap@Belly"])
    Object.assign(loaded, { hitTest })
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    const { unmount } = renderCanvas({ onHitTestChange, reducedMotion: true })
    await waitFor(() => expect(onHitTestChange).toHaveBeenCalledWith(expect.any(Function)))
    const probe = onHitTestChange.mock.calls[0][0]
    expect(probe(-0.1, 0)).toBeNull()
    expect(readPixels).not.toHaveBeenCalled()
    expect(probe(0.5, 0.25)).toBeNull()
    expect(readPixels).toHaveBeenCalledWith(96, 143, 1, 1, 6408, 5121, expect.any(Uint8Array))
    expect(hitTest).not.toHaveBeenCalled()
    readPixels.mockImplementation((_x, _y, _w, _h, _format, _type, pixel) => {
      pixel[3] = 255
    })
    expect(probe(0.5, 0.25)).toBe("belly")
    expect(hitTest).toHaveBeenCalledWith(48, 24)
    hitTest.mockReturnValue(["Head"])
    expect(probe(0.5, 0.25)).toBe("head")
    hitTest.mockReturnValue(["tail"])
    expect(probe(0.5, 0.25)).toBe("tail")
    hitTest.mockReturnValue([])
    expect(probe(0.5, 0.25)).toBe("body")
    expect(tickerStart).not.toHaveBeenCalled()
    unmount()
    expect(onHitTestChange).toHaveBeenLastCalledWith(null)
  })

  it.each(["reducedMotion", "paused"] as const)(
    "draws a still frame on load and refit with %s",
    async (pause) => {
      const model = makeLoadedModel()
      load.mockResolvedValue({ ok: true, model, dispose: jest.fn() })
      const props = {
        modelId: "m1",
        bones,
        state: "idle" as const,
        oneShot: null,
        reducedMotion: false,
        size: 96,
        [pause]: true,
      }
      const view = renderCanvas(props)
      await waitFor(() => expect(addChild).toHaveBeenCalledWith(model))
      expect(appInit).toHaveBeenCalledWith(expect.objectContaining({ autoStart: false }))
      expect(appRender).toHaveBeenCalled()
      expect(appRender.mock.invocationCallOrder[0]).toBeGreaterThan(
        addChild.mock.invocationCallOrder[0]
      )
      appRender.mockClear()
      view.rerender(<Live2dCanvas {...props} size={128} />)
      expect(resize).toHaveBeenLastCalledWith(128, 128)
      expect(appRender).toHaveBeenCalledTimes(1)
      appRender.mockClear()
      view.rerender(
        <Live2dCanvas {...props} size={128} transform={{ scale: 1.25, offsetX: 0, offsetY: 0 }} />
      )
      expect(appRender).toHaveBeenCalledTimes(1)
      expect(tickerStart).not.toHaveBeenCalled()
    }
  )

  it("captures a snapshot in the same turn as a successful draw", async () => {
    let pixels = false
    appRender.mockImplementationOnce(() => {
      pixels = true
      queueMicrotask(() => {
        pixels = false
      })
    })
    const capture = jest.mocked(HTMLCanvasElement.prototype.toDataURL)
    capture.mockImplementation(() => (pixels ? "opaque" : "transparent"))
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    renderCanvas()
    await waitFor(() => expect(capture).toHaveBeenCalled())
    expect(capture).toHaveReturnedWith("opaque")
    act(() => runGuardedRender())
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it("mounts the model and adds it to the pixi stage on success", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas()
    await waitFor(() => expect(addChild).toHaveBeenCalledWith(loaded))
    expect(appInit).toHaveBeenCalled()
    // The render pipe must be registered BEFORE the renderer is built, else the
    // engine lazily self-registers and warns every frame (the dev-server OOM).
    expect(ensureLive2dPluginRegistered).toHaveBeenCalled()
    expect(ensureCubismCore.mock.invocationCallOrder[0]).toBeLessThan(
      ensureLive2dPluginRegistered.mock.invocationCallOrder[0]
    )
    expect(ensureLive2dPluginRegistered.mock.invocationCallOrder[0]).toBeLessThan(
      appInit.mock.invocationCallOrder[0]
    )
    // fitModel centers + scales the model (after a reset-to-1 measurement pass).
    expect(loaded.anchor.set).toHaveBeenCalledWith(0.5, 0.5)
    expect(loaded.position.set).toHaveBeenCalledWith(48, 48)
    expect(loaded.scale.set).toHaveBeenCalledWith(96 / 400, 96 / 400)
  })

  it("registers the lip-sync frame handler while speaking", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas({ speaking: true })
    await waitFor(() =>
      expect(loaded.internalModel.on).toHaveBeenCalledWith(
        "beforeModelUpdate",
        expect.any(Function)
      )
    )
  })

  it("keeps the full frame rate while speaking, so the lip sync never quiesces", () => {
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    renderCanvas({ speaking: true })
    expect(quiescenceArgs).toHaveBeenLastCalledWith("idle", null, false, true)
  })

  it("does not register lip-sync while paused even when speaking", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas({ speaking: true, paused: true })
    await waitFor(() => expect(addChild).toHaveBeenCalledWith(loaded))
    expect(loaded.internalModel.on).not.toHaveBeenCalled()
  })

  it("does not drive a mouth role disabled in the parameter mapping", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas({ speaking: true, parameterMappingOverrides: { mouthOpen: null } })
    await waitFor(() => expect(addChild).toHaveBeenCalledWith(loaded))
    expect(loaded.internalModel.on).not.toHaveBeenCalled()
  })

  it("does not drive a mouth parameter absent from the model's enumerated parameters", async () => {
    const loaded = makeLoadedModel()
    Object.assign(loaded.internalModel.coreModel, {
      getParameterCount: () => 1,
      getParameterId: () => "ParamAngleX",
    })
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas({ speaking: true })
    await waitFor(() => expect(addChild).toHaveBeenCalledWith(loaded))
    expect(loaded.internalModel.on).not.toHaveBeenCalled()
  })

  it("keeps empty draft mappings and transforms ahead of saved customization", async () => {
    const loaded = makeLoadedModel()
    jest.mocked(useLiveQuery).mockReturnValue({
      ...row,
      transform: { scale: 2, offsetX: 0.2, offsetY: 0.2 },
      motionOverrides: { idle: { motionGroup: "Tap" } },
      parameterMapping: { mouthOpen: null },
    })
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas({
      speaking: true,
      transform: { scale: 1, offsetX: 0, offsetY: 0 },
      motionOverrides: {},
      parameterMappingOverrides: {},
    })
    await waitFor(() => expect(loaded.motion).toHaveBeenCalledWith("Idle", 0, 1))
    expect(loaded.scale.set).toHaveBeenLastCalledWith(0.24, 0.24)
    expect(loaded.position.set).toHaveBeenLastCalledWith(48, 48)
    expect(loaded.internalModel.on).toHaveBeenCalledWith("beforeModelUpdate", expect.any(Function))
  })

  it("applies saved transform, motion and parameter changes without rebuilding the model", async () => {
    const loaded = makeLoadedModel()
    const initial = {
      ...row,
      transform: { scale: 1, offsetX: 0, offsetY: 0 },
      motionOverrides: {},
      parameterMapping: {},
    }
    jest.mocked(useLiveQuery).mockReturnValue(initial)
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    const view = renderCanvas({ speaking: true })
    await waitFor(() => expect(addChild).toHaveBeenCalledWith(loaded))
    const saved = {
      ...initial,
      transform: { scale: 2, offsetX: 0.1, offsetY: -0.1 },
      motionOverrides: { idle: { motionGroup: "Tap" } },
      parameterMapping: { mouthOpen: null },
    }
    jest.mocked(useLiveQuery).mockReturnValue(saved)
    view.rerender(
      <Live2dCanvas
        modelId="m1"
        bones={bones}
        state="idle"
        oneShot={null}
        reducedMotion={false}
        size={96}
        speaking
      />
    )
    await waitFor(() => expect(loaded.scale.set).toHaveBeenLastCalledWith(0.48, 0.48))
    expect(loaded.position.set).toHaveBeenLastCalledWith(57.6, 38.4)
    expect(loaded.motion).toHaveBeenLastCalledWith("Tap", 0, 1)
    expect(loaded.internalModel.off).toHaveBeenCalledWith("beforeModelUpdate", expect.any(Function))
    expect(load).toHaveBeenCalledTimes(1)
    expect(appInit).toHaveBeenCalledTimes(1)
  })

  it("falls back to scale 1 for a zero-sized model", async () => {
    const loaded = makeLoadedModel()
    loaded.width = 0
    loaded.height = 0
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas()
    await waitFor(() => expect(loaded.scale.set).toHaveBeenCalledWith(1, 1))
  })

  it("mirrors the model horizontally when facing left", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas({ locomotion: { mode: "falling", facing: "left" } })
    await waitFor(() => expect(loaded.scale.set).toHaveBeenCalledWith(-(96 / 400), 96 / 400))
  })

  it("aims at the screen cursor after a left-facing landing", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas({
      locomotion: { mode: "resting", facing: "left" },
      lookTarget: { x: 0.5, y: -0.5, updatedAt: 1, source: "window" },
    })
    await waitFor(() => expect(loaded.scale.set).toHaveBeenCalledWith(-(96 / 400), 96 / 400))
    loaded.internalModel.on.mock.calls.find(([name]) => name === "beforeModelUpdate")![1]()
    const write = loaded.internalModel.coreModel.setParameterValueById
    expect(write).toHaveBeenCalledWith("ParamAngleX", -6)
    expect(write).toHaveBeenCalledWith("ParamEyeBallX", -0.5)
    expect(write).toHaveBeenCalledWith("ParamEyeBallY", 0.5)
  })

  it("applies the per-model transform on top of the fit", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas({ transform: { scale: 1.5, offsetX: 0.1, offsetY: -0.1 } })
    // The transform effect lands once the model state commits.
    const expectedScale = (96 / 400) * 1.5
    await waitFor(() => expect(loaded.scale.set).toHaveBeenCalledWith(expectedScale, expectedScale))
    expect(loaded.position.set).toHaveBeenCalledWith(48 + 0.1 * 96, 48 - 0.1 * 96)
  })

  it("re-fits live when the transform prop changes (no model rebuild)", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    const view = renderCanvas()
    await waitFor(() => expect(addChild).toHaveBeenCalled())
    const initCalls = loadLive2dSkinAsset.mock.calls.length
    loaded.scale.set.mockClear()
    view.rerender(
      <Live2dCanvas
        modelId="m1"
        bones={bones}
        state="idle"
        oneShot={null}
        reducedMotion={false}
        size={96}
        transform={{ scale: 2, offsetX: 0, offsetY: 0 }}
      />
    )
    await waitFor(() =>
      expect(loaded.scale.set).toHaveBeenCalledWith((96 / 400) * 2, (96 / 400) * 2)
    )
    // The heavy init effect did not re-run.
    expect(loadLive2dSkinAsset.mock.calls.length).toBe(initCalls)
  })

  it("extracts motion-group counts from the stored settings and feeds random overrides", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    loadLive2dSkinAsset.mockResolvedValue({
      row: { ...row, motionGroups: ["Idle"] },
      entries: [
        {
          path: "Hiyori.model3.json",
          blob: new Blob([
            JSON.stringify({
              FileReferences: {
                Moc: "a.moc3",
                Motions: { Idle: [{ File: "a" }, { File: "b" }, { File: "c" }, { File: "d" }] },
              },
            }),
          ]),
        },
      ],
    })
    const rng = jest.spyOn(Math, "random").mockReturnValue(0.6)
    try {
      renderCanvas({ motionOverrides: { idle: { motionGroup: "Idle" } } })
      // 0.6 * 4 motions → index 2, idle priority (1).
      await waitFor(() => expect(loaded.motion).toHaveBeenCalledWith("Idle", 2, 1))
    } finally {
      rng.mockRestore()
    }
  })

  it("stops the ticker when paused (hidden window)", async () => {
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    renderCanvas({ paused: true })
    await waitFor(() => expect(tickerStop).toHaveBeenCalled())
  })

  it("initializes high-DPI aware with antialias on and a 60fps cap by default", async () => {
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    renderCanvas()
    // The FPS effect lands once the model state commits — wait for the value.
    await waitFor(() => expect(tickerState.maxFPS).toBe(60))
    expect(appInit).toHaveBeenCalledWith(
      expect.objectContaining({
        antialias: true,
        autoDensity: true,
        resolution: 1,
        powerPreference: "high-performance",
      })
    )
  })

  it("caps the render resolution at 2x on high-DPI displays", async () => {
    const original = window.devicePixelRatio
    Object.defineProperty(window, "devicePixelRatio", { value: 3, configurable: true })
    try {
      load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
      renderCanvas()
      await waitFor(() =>
        expect(appInit).toHaveBeenCalledWith(expect.objectContaining({ resolution: 2 }))
      )
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { value: original, configurable: true })
    }
  })

  it("low-power mode disables antialias at init and caps the ticker at 30fps", async () => {
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    renderCanvas({ lowPower: true })
    await waitFor(() => expect(tickerState.maxFPS).toBe(30))
    expect(appInit).toHaveBeenCalledWith(
      expect.objectContaining({ antialias: false, powerPreference: "low-power" })
    )
  })

  it("loads the model on the app ticker with pointer tracking off and texture LOD on", async () => {
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    renderCanvas()
    await waitFor(() => expect(load).toHaveBeenCalled())
    const args = load.mock.calls[0][0] as { modelOptions: Record<string, unknown> }
    expect(args.modelOptions).toMatchObject({
      // The app ticker (not Ticker.shared) must drive the Cubism update so
      // paused / low-power ticker controls govern the CPU work too.
      ticker: tickerState,
      autoHitTest: false,
      autoFocus: false,
      textureOptions: { lod: "single-auto", lodTextureSizeThreshold: 1024 },
    })
    // High-precision masks stay on 'auto' (engine default) outside low power.
    expect(args.modelOptions).not.toHaveProperty("useHighPrecisionMask")
  })

  it("low-power mode additionally forces low-precision masks", async () => {
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    renderCanvas({ lowPower: true })
    await waitFor(() => expect(load).toHaveBeenCalled())
    const args = load.mock.calls[0][0] as { modelOptions: Record<string, unknown> }
    expect(args.modelOptions).toMatchObject({ useHighPrecisionMask: false })
  })

  it("tolerates a loaded model that lacks anchor/position/scale setters", async () => {
    const loaded = {
      width: 100,
      height: 100,
      motion: jest.fn(),
      expression: jest.fn(),
      internalModel: { motionManager: { stopAllMotions: jest.fn() } },
    }
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas()
    await waitFor(() => expect(addChild).toHaveBeenCalledWith(loaded))
  })

  it("renders a canvas with the live2d skin root marker", async () => {
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    const { container } = renderCanvas()
    await waitFor(() => expect(addChild).toHaveBeenCalled())
    expect(container.querySelector('[data-pet-skin-root="live2d"]')).not.toBeNull()
  })

  it("reports onError and adds nothing when the loader fails", async () => {
    const onError = jest.fn()
    load.mockResolvedValue({ ok: false, code: "coreMissing" })
    renderCanvas({ onError })
    await waitFor(() => expect(onError).toHaveBeenCalledWith("coreMissing"))
    expect(addChild).not.toHaveBeenCalled()
  })

  it("reports modelMissing when the row is absent", async () => {
    const onError = jest.fn()
    loadLive2dSkinAsset.mockResolvedValue(undefined)
    renderCanvas({ onError })
    await waitFor(() => expect(onError).toHaveBeenCalledWith("modelMissing"))
  })

  it("reports modelFailed when init throws", async () => {
    const onError = jest.fn()
    appInit.mockRejectedValueOnce(new Error("webgl"))
    renderCanvas({ onError })
    await waitFor(() => expect(onError).toHaveBeenCalledWith("modelFailed"))
  })

  it("guards the render loop: removes pixi's default auto-render and adds its own", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas()
    await waitFor(() => expect(addChild).toHaveBeenCalled())
    // pixi auto-renders via ticker.add(app.render, app); the canvas swaps that
    // for a guarded listener so a render-loop throw can't escape uncaught. The
    // listener re-registers at LOW priority (-25) so it still runs AFTER the
    // model's ticker update (added at NORMAL by the engine's Automator).
    expect(tickerRemove).toHaveBeenCalledWith(appRender, expect.anything())
    expect(tickerAdd).toHaveBeenCalledWith(expect.any(Function), undefined, -25)
    // The guarded listener drives a normal frame through app.render().
    runGuardedRender()
    expect(appRender).toHaveBeenCalled()
  })

  it("degrades to the SVG skin when the render loop throws (texture.source null)", async () => {
    const onError = jest.fn()
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    renderCanvas({ onError })
    await waitFor(() => expect(tickerAdd).toHaveBeenCalled())
    // A texture whose GPU source was invalidated (WebGL context loss) throws
    // mid-frame inside the engine's renderLive2D — surfaced here via app.render.
    appRender.mockImplementationOnce(() => {
      throw new TypeError("null is not an object (evaluating 'texture.source')")
    })
    act(() => runGuardedRender())
    // The crash loop is halted and the typed code degrades to the SVG skin.
    expect(tickerStop).toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith("renderFailed")
  })

  it("disposes the model and destroys the app on unmount", async () => {
    const dispose = jest.fn()
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose })
    const view = renderCanvas()
    await waitFor(() => expect(addChild).toHaveBeenCalled())
    act(() => view.unmount())
    expect(dispose).toHaveBeenCalled()
    expect(appDestroy).toHaveBeenCalledWith(true, { children: true })
  })

  it("resizes the renderer and re-fits when size changes", async () => {
    const loaded = makeLoadedModel()
    load.mockResolvedValue({ ok: true, model: loaded, dispose: jest.fn() })
    const view = renderCanvas({ size: 96 })
    await waitFor(() => expect(addChild).toHaveBeenCalled())
    resize.mockClear()
    view.rerender(
      <Live2dCanvas
        modelId="m1"
        bones={bones}
        state="idle"
        oneShot={null}
        reducedMotion={false}
        size={120}
      />
    )
    await waitFor(() => expect(resize).toHaveBeenCalledWith(120, 120))
  })

  it("stops the ticker when reduced motion is on", async () => {
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    renderCanvas({ reducedMotion: true })
    await waitFor(() => expect(tickerStop).toHaveBeenCalled())
  })

  it("swallows dispose/destroy errors on unmount", async () => {
    const dispose = jest.fn(() => {
      throw new Error("dispose boom")
    })
    appDestroy.mockImplementationOnce(() => {
      throw new Error("destroy boom")
    })
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose })
    const view = renderCanvas()
    await waitFor(() => expect(addChild).toHaveBeenCalled())
    expect(() => act(() => view.unmount())).not.toThrow()
    expect(dispose).toHaveBeenCalled()
  })

  it("bails out cleanly when unmounted while the row fetch is in flight", async () => {
    let resolveAsset: (v: unknown) => void = () => {}
    loadLive2dSkinAsset.mockReturnValue(new Promise((r) => (resolveAsset = r)))
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    const view = renderCanvas()
    await waitFor(() => expect(loadLive2dSkinAsset).toHaveBeenCalled())
    act(() => view.unmount())
    await act(async () => {
      resolveAsset({ row, entries: [{ path: "Hiyori.model3.json", blob: new Blob(["{}"]) }] })
      await Promise.resolve()
    })
    // Cancelled after the row resolved → pixi init never runs.
    expect(appInit).not.toHaveBeenCalled()
    expect(addChild).not.toHaveBeenCalled()
  })

  it("bails out cleanly when unmounted while pixi is initializing", async () => {
    let resolveInit: () => void = () => {}
    appInit.mockReturnValueOnce(new Promise<void>((r) => (resolveInit = r)))
    load.mockResolvedValue({ ok: true, model: makeLoadedModel(), dispose: jest.fn() })
    const view = renderCanvas()
    await waitFor(() => expect(appInit).toHaveBeenCalled())
    act(() => view.unmount())
    expect(appDestroy).not.toHaveBeenCalled()
    await act(async () => {
      resolveInit()
      await Promise.resolve()
    })
    expect(addChild).not.toHaveBeenCalled()
    expect(appDestroy).toHaveBeenCalledTimes(1)
  })

  it("disposes a model that finished loading after the component was cancelled", async () => {
    const dispose = jest.fn()
    let resolveLoad: (v: unknown) => void = () => {}
    load.mockReturnValue(new Promise((r) => (resolveLoad = r)))
    const view = renderCanvas()
    await waitFor(() => expect(load).toHaveBeenCalled())
    act(() => view.unmount())
    await act(async () => {
      resolveLoad({ ok: true, model: makeLoadedModel(), dispose })
      await Promise.resolve()
    })
    expect(dispose).toHaveBeenCalled()
    expect(addChild).not.toHaveBeenCalled()
  })
})
