jest.mock("@/lib/tauri", () => ({
  localTransport: { call: jest.fn() },
  isTauri: jest.fn(() => true),
}))
jest.mock("@/lib/tauri/transport-routing", () => ({
  isRemoteHostActive: jest.fn(() => false),
  onBeforeRemoteTransportChange: jest.fn(),
}))

import { isTauri, localTransport } from "@/lib/tauri"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"
import {
  beginBackgroundWindowActivity,
  beginComputerUsePipRun,
  clearComputerUsePipState,
  getComputerUsePipSnapshot,
  getComputerUsePipPresentationIds,
  publishComputerUseActivity,
  publishComputerUsePipFrame,
} from "./computer-use-pip"
import { backgroundWindow as windows, validWindowInsertion } from "./background-window"
import { captureWindowTurn } from "./window-tools"

it("bounds document insertion in UTF-8 bytes without trimming the inserted text", () => {
  expect(validWindowInsertion("  ")).toBe(true)
  expect(validWindowInsertion("🔎".repeat(64))).toBe(true)
  for (const value of ["", "🔎".repeat(65), "\n", "abc\u0085", "\ud800"]) {
    expect(validWindowInsertion(value)).toBe(false)
  }
})

it("requires a same-control effect goal and an action ID to verify native edits", async () => {
  call.mockResolvedValueOnce(binding)
  await windows.bind(scope, "candidate")
  const rev = { revision: 1, turnToken: "t", controls: [] }
  const action = { alias: "doc", kind: "insertText", value: "a" } as const
  const goal = { alias: "doc", kind: "actionEffect" } as const
  await expect(windows.act(turn, rev, action, undefined, "a")).rejects.toThrow()
  await expect(windows.act(turn, rev, action, { ...goal, alias: "b" }, "a")).rejects.toThrow()
  await expect(windows.wait(turn, goal, undefined, 500)).rejects.toThrow()
  expect(call).toHaveBeenCalledTimes(1)
  await windows.act(turn, rev, action, goal, "a")
  expect(call).toHaveBeenLastCalledWith("desktop_perform_window_action", {
    args: expect.objectContaining({ action, goal, operationId: "a" }),
  })
})

const call = localTransport.call as jest.Mock

beforeEach(() => {
  call.mockResolvedValue(undefined)
})
const scope = { source: "chat", sessionId: "conversation" } as const
const turn = { ...scope, turnId: "turn" }
const binding = { windowRef: "only-b", appName: "Example" }

afterEach(async () => {
  call.mockReset()
  jest.mocked(isTauri).mockReturnValue(true)
  jest.mocked(isRemoteHostActive).mockReturnValue(false)
  await windows.unbindAll(scope)
  clearComputerUsePipState()
  call.mockReset()
})

it("requires local macOS and the exact version of the window capability", async () => {
  for (const version of [undefined, 2, 1]) {
    call.mockResolvedValueOnce({
      platform: "macos",
      operations: { strictBackgroundWindow: version },
    })
    expect(await windows.supported()).toBe(version === 1)
  }
  call.mockClear()
  jest.mocked(isRemoteHostActive).mockReturnValue(true)
  await expect(windows.list(scope, 123)).rejects.toThrow()
  jest.mocked(isRemoteHostActive).mockReturnValue(false)
  jest.mocked(isTauri).mockReturnValue(false)
  expect(await windows.supported()).toBe(false)
  expect(call).not.toHaveBeenCalled()
})

it("isolates selection, requires an actual chat turn and drops a late observation", async () => {
  call.mockResolvedValueOnce(binding)
  await windows.bind(scope, "candidate")
  expect(windows.selected({ ...scope, source: "inspector" })).toBeUndefined()
  await expect(windows.read(scope)).rejects.toThrow()
  await expect(windows.read({ ...turn, sessionId: "another" })).rejects.toThrow()
  let resolve!: (value: unknown) => void
  call.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  const late = windows.read(turn)
  await windows.unbind(scope)
  resolve({ turnToken: "late" })
  await expect(late).rejects.toThrow()
  expect(windows.selected(scope)).toBeUndefined()
})

it("sends a framed area for the selected window only, with no turn and no session id", async () => {
  const picked = {
    sessionId: "picker",
    area: { x: 120, y: 60, width: 40, height: 20 },
    processId: 7,
    window: { x: 100, y: 50, width: 400, height: 300 },
  }
  await expect(windows.frame(scope, picked)).rejects.toThrow("WINDOW_INVALIDATED")
  call.mockResolvedValueOnce(binding)
  await windows.bind(scope, "candidate")
  await windows.frame(turn, picked)
  expect(call).toHaveBeenLastCalledWith("desktop_frame_window_area", {
    args: {
      scope,
      windowRef: "only-b",
      framed: { area: picked.area, processId: 7, window: picked.window },
    },
  })
  await expect(windows.frame({ ...scope, slot: 2 }, picked)).rejects.toThrow("WINDOW_INVALIDATED")
  jest.mocked(isRemoteHostActive).mockReturnValue(true)
  await expect(windows.frame(scope, picked)).rejects.toThrow("WINDOW_LOCAL_ONLY")
  expect(call).toHaveBeenCalledTimes(2)
})

it("expires a chat slot at consumption even if the timer was suspended, keeping strict mode until disconnect", async () => {
  jest.useFakeTimers()
  try {
    call.mockResolvedValueOnce(binding)
    await windows.bind(scope, "candidate")
    jest.setSystemTime(Date.now() + 600_000)
    expect(windows.targets(scope)).toEqual([])
    expect(windows.selected(scope)).toBeUndefined()
    await expect(windows.read(turn)).rejects.toThrow("WINDOW_INVALIDATED")
    expect(call).toHaveBeenCalledTimes(1)
    const finalize = captureWindowTurn(scope.sessionId, turn.turnId, "run")
    expect(finalize).toBeDefined()
    const options = {
      pluginTools: ["cognia-computer-use", "cognia-screenshot"].map((pluginId) => ({
        pluginId,
        name: "capture",
        description: "capture",
        jsonSchema: {},
      })),
    }
    finalize!(options)
    expect(options.pluginTools).toEqual([])
    await windows.unbind(scope)
    expect(captureWindowTurn(scope.sessionId, turn.turnId, "next")).toBeUndefined()
  } finally {
    jest.useRealTimers()
  }
})

it("expires only the stale read binding and never replaces a live sibling or newer selection", async () => {
  const stale = JSON.stringify({ code: "STALE_ELEMENT" })
  const other = { ...binding, windowRef: "other" }
  const newer = { ...binding, windowRef: "newer" }
  call
    .mockResolvedValueOnce(binding)
    .mockResolvedValueOnce(capabilities(4))
    .mockResolvedValueOnce(other)
  await windows.bind(scope, "candidate")
  await windows.bind(second, "second")
  call.mockRejectedValueOnce(stale)
  await expect(windows.read(turn)).rejects.toBe(stale)
  expect(windows.targets(scope)).toEqual([{ slot: 2, binding: other }])
  const pending = Promise.withResolvers<unknown>()
  call.mockReturnValueOnce(pending.promise)
  const late = windows.read({ ...turn, slot: 2 })
  call
    .mockResolvedValueOnce(capabilities(4))
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(newer)
  await windows.bind(second, "another")
  pending.reject(stale)
  await expect(late).rejects.toBe(stale)
  expect(windows.selected(second)).toBe(newer)
})

it("keeps the chat selection on a temporary loss or stale action observation", async () => {
  call.mockResolvedValueOnce(binding)
  await windows.bind(scope, "candidate")
  const temporary = JSON.stringify({
    code: "PERMISSION_DENIED",
    reason: "Strict window temporarily unavailable",
  })
  call.mockRejectedValueOnce(temporary)
  await expect(windows.read(turn)).rejects.toBe(temporary)
  const stale = JSON.stringify({ code: "STALE_ELEMENT" })
  call.mockRejectedValueOnce(stale)
  await expect(
    windows.act(
      turn,
      { revision: 1, turnToken: "t", controls: [] },
      { kind: "click", alias: "a" },
      undefined,
      "op"
    )
  ).rejects.toBe(stale)
  expect(windows.selected(scope)).toBe(binding)
})

it("cancels the exact Host wait and never replays an interrupted action", async () => {
  call.mockResolvedValueOnce(binding)
  await windows.bind(scope, "candidate")
  const controller = new AbortController()
  let resolve!: (value: unknown) => void
  call.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  const wait = windows.wait(turn, { alias: "label", kind: "exists" }, "a", 2000, controller.signal)
  const [, { args }] = call.mock.calls[1]
  controller.abort()
  expect(call).toHaveBeenLastCalledWith("desktop_cancel_window_wait", {
    args: { scope: turn, windowRef: binding.windowRef, waitId: args.waitId },
  })
  resolve({ status: "matched", verified: true })
  await expect(wait).rejects.toMatchObject({ name: "AbortError" })
  call.mockRejectedValueOnce(new Error("lost reply"))
  await expect(
    windows.act(
      turn,
      { turnToken: "t", revision: 2, controls: [] },
      { alias: "b", kind: "click" },
      undefined,
      "once"
    )
  ).rejects.toThrow()
  expect(call.mock.calls.filter(([name]) => name === "desktop_perform_window_action")).toHaveLength(
    1
  )
})

it("revokes an action that is waiting for the local approval panel", async () => {
  call.mockResolvedValueOnce(binding)
  await windows.bind(scope, "candidate")
  const controller = new AbortController()
  let finish!: (value: unknown) => void
  call.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    })
  )
  const request = windows.act(
    turn,
    { revision: 1, turnToken: "t", controls: [] },
    { kind: "click", alias: "a" },
    undefined,
    "op",
    controller.signal
  )
  controller.abort()
  expect(call).toHaveBeenLastCalledWith("desktop_cancel_window_wait", {
    args: { scope: turn, windowRef: binding.windowRef, waitId: "op" },
  })
  finish({ disposition: "notDelivered", actionId: "cancelled" })
  await expect(request).rejects.toMatchObject({ name: "AbortError" })
})

const second = { ...scope, slot: 2 }
const capabilities = (slots?: number) => ({
  platform: "macos",
  operations: { strictBackgroundWindow: 1, strictBackgroundWindowSlots: slots },
})
it("limits older hosts to W1, rejects bad slots, and negotiates four targets only on a local Mac", async () => {
  for (const slots of [undefined, 0, 1.5, 17, 4]) {
    call.mockResolvedValueOnce(capabilities(slots))
    expect(await windows.slotLimit()).toBe(slots === 4 ? 4 : 1)
  }
  call.mockClear()
  for (const slot of [0, -1, 5, 1.1, NaN]) {
    await expect(windows.list({ ...scope, slot }, 22)).rejects.toThrow()
    await expect(windows.bind({ ...scope, slot }, "bad")).rejects.toThrow()
  }
  expect(call).not.toHaveBeenCalled()
  call.mockResolvedValue(capabilities())
  await expect(windows.bind(second, "too-new")).rejects.toThrow()
  expect(call.mock.calls.some(([name]) => name === "desktop_bind_window")).toBe(false)
})

it("keeps distinct app targets, cancels the exact pending read, and never reassigns W2 to W1", async () => {
  const other = { ...binding, windowRef: "another" }
  const read = Promise.withResolvers<unknown>()
  call.mockImplementation((name, input) => {
    if (name === "desktop_capabilities") return Promise.resolve(capabilities(4))
    if (name === "desktop_bind_window")
      return Promise.resolve(input.args.scope.slot === 2 ? other : binding)
    if (name === "desktop_read_window") return read.promise
    return Promise.resolve()
  })
  await windows.bind(scope, "first")
  await windows.bind(second, "second")
  expect(windows.selected({ ...scope, slot: 1 })).toBe(binding)
  expect(windows.selected(second)).toBe(other)
  expect(call.mock.calls.filter(([name]) => name === "desktop_unbind_window")).toHaveLength(0)
  const abort = new AbortController()
  const secondTurn = { ...turn, slot: 2 }
  const pending = windows.read(secondTurn, abort.signal)
  const request = call.mock.calls.find(([name]) => name === "desktop_read_window")?.[1].args
  expect(request).toEqual({
    scope: secondTurn,
    windowRef: other.windowRef,
    operationId: expect.any(String),
  })
  abort.abort()
  expect(call).toHaveBeenLastCalledWith("desktop_cancel_window_wait", {
    args: { scope: secondTurn, windowRef: other.windowRef, waitId: request.operationId },
  })
  read.resolve({})
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  await windows.unbind(scope)
  expect(windows.selected(scope)).toBeUndefined()
  expect(windows.selected(second)).toBe(other)
  expect(windows.targets(scope).map(({ slot }) => slot)).toEqual([2])
  await expect(windows.read(turn)).rejects.toThrow()
  await windows.unbindAll(scope)
  expect(windows.selected(second)).toBeUndefined()
  expect(call).toHaveBeenLastCalledWith("desktop_unbind_window", {
    args: { scope: second, windowRef: other.windowRef },
  })
})

it("releases a late multi-app binding when its whole session has closed", async () => {
  const pending = Promise.withResolvers<unknown>()
  const started = Promise.withResolvers<void>()
  call.mockImplementation((name) => {
    if (name === "desktop_capabilities") return Promise.resolve(capabilities(4))
    if (name === "desktop_bind_window") {
      started.resolve()
      return pending.promise
    }
    return Promise.resolve()
  })
  const request = windows.bind(second, "second")
  await started.promise
  await windows.unbindAll(scope)
  pending.resolve(binding)
  await expect(request).rejects.toThrow("WINDOW_INVALIDATED")
  expect(windows.selected(second)).toBeUndefined()
  expect(call).toHaveBeenLastCalledWith("desktop_unbind_window", {
    args: { scope: second, windowRef: binding.windowRef },
  })
})

it("does not erase a replacement's status when its predecessor finishes binding late", async () => {
  const previous = Promise.withResolvers<unknown>()
  call.mockReturnValueOnce(previous.promise).mockResolvedValueOnce(binding)
  const request = windows.bind(scope, "pending")
  await windows.bind(scope, "replacement")
  beginBackgroundWindowActivity(scope.sessionId, 1, "read")("observed")
  previous.resolve({ ...binding, windowRef: "old" })
  await expect(request).rejects.toThrow("WINDOW_INVALIDATED")
  expect(windows.selected(scope)).toBe(binding)
  expect(getComputerUsePipSnapshot(scope.sessionId, "strict-window:1").windowActivity?.result).toBe(
    "observed"
  )
  await windows.unbind(scope)
  expect(
    getComputerUsePipSnapshot(scope.sessionId, "strict-window:1").windowActivity
  ).toBeUndefined()
})

it("recovers from a synchronous probe failure without advertising unsupported targets", async () => {
  call
    .mockImplementationOnce(() => {
      throw new Error("IPC unavailable")
    })
    .mockResolvedValueOnce(capabilities(4))
  await expect(windows.supported()).resolves.toBe(false)
  await expect(windows.slotLimit()).resolves.toBe(4)
})

it("retires desktop media at bind time and keeps it blocked between runs until the last slot disconnects", async () => {
  const id = scope.sessionId
  beginComputerUsePipRun(id, 1)
  const old = publishComputerUseActivity(id, "screenshot")
  const frame = { output: "prior desktop", width: 100, height: 100 }
  publishComputerUsePipFrame(id, frame, old)
  expect(getComputerUsePipSnapshot(id).frame).not.toBeNull()
  call.mockResolvedValueOnce(binding)
  await windows.bind(scope, "first")
  expect(getComputerUsePipPresentationIds(id)).toEqual([])
  expect(getComputerUsePipSnapshot(id).frame).toBeNull()
  call
    .mockResolvedValueOnce(capabilities(4))
    .mockResolvedValueOnce({ ...binding, windowRef: "sibling" })
  await windows.bind(second, "second")
  await windows.unbind(scope)
  beginComputerUsePipRun(id, 2)
  publishComputerUseActivity(id, "screenshot")
  publishComputerUsePipFrame(id, frame)
  expect(getComputerUsePipPresentationIds(id)).toEqual([])
  expect(getComputerUsePipSnapshot(id).frame).toBeNull()
  beginBackgroundWindowActivity(id, 2, "read")("observed")
  expect(getComputerUsePipSnapshot(id)).toMatchObject({ runId: 2, windowActivity: { slot: 2 } })
  await windows.unbind(second)
  publishComputerUsePipFrame(id, frame, old)
  expect(getComputerUsePipSnapshot(id).frame).toBeNull()
  const current = publishComputerUseActivity(id, "screenshot")
  publishComputerUsePipFrame(id, frame, current)
  expect(getComputerUsePipSnapshot(id).frame).not.toBeNull()
})

const withFind = {
  ...capabilities(4),
  operations: { ...capabilities(4).operations, strictBackgroundWindowFind: 1 },
}
it("only enables content matching on an exact local capability and sends a cancellable read", async () => {
  call.mockResolvedValueOnce(binding)
  await windows.bind(scope, "first")
  call.mockResolvedValueOnce(capabilities(4))
  await expect(windows.find(turn, "Blue")).rejects.toThrow("WINDOW_FIND_UNAVAILABLE")
  for (const findText of ["", "  ", "x\n", "x\u0000", "蓝".repeat(86)]) {
    await expect(windows.find(turn, findText)).rejects.toThrow("WINDOW_INVALID_QUERY")
  }
  expect(call.mock.calls.filter(([cmd]) => cmd === "desktop_read_window")).toHaveLength(0)
  const started = Promise.withResolvers<void>()
  const done = Promise.withResolvers<unknown>()
  call.mockImplementation((cmd) => {
    if (cmd === "desktop_capabilities") return Promise.resolve(withFind)
    if (cmd === "desktop_read_window") {
      started.resolve()
      return done.promise
    }
    return Promise.resolve()
  })
  const signal = new AbortController()
  const request = windows.find(turn, "Blue", signal.signal)
  await started.promise
  const args = call.mock.calls.at(-1)[1].args
  expect(args).toEqual({
    scope: turn,
    windowRef: binding.windowRef,
    findText: "Blue",
    operationId: expect.any(String),
  })
  signal.abort()
  expect(call).toHaveBeenLastCalledWith("desktop_cancel_window_wait", {
    args: { scope: turn, windowRef: binding.windowRef, waitId: args.operationId },
  })
  done.resolve({ status: "matched", matchCount: 1 })
  await expect(request).rejects.toMatchObject({ name: "AbortError" })
})
it("does not redirect a query during a capability probe or trust inconsistent counts", async () => {
  call.mockResolvedValueOnce(binding)
  await windows.bind(scope, "first")
  const late = Promise.withResolvers<unknown>()
  const started = Promise.withResolvers<void>()
  call.mockImplementationOnce((command) => {
    expect(command).toBe("desktop_capabilities")
    started.resolve()
    return late.promise
  })
  const request = windows.find(turn, "Blue")
  await started.promise
  await windows.unbind(scope)
  call.mockResolvedValueOnce({ ...binding, windowRef: "different" })
  await windows.bind(scope, "replacement")
  late.resolve(withFind)
  await expect(request).rejects.toThrow("WINDOW_INVALIDATED")
  for (const result of [
    { status: "matched", matchCount: 0 },
    { status: "noMatch", matchCount: 2 },
    { status: "matched", matchCount: 0.5 },
    { status: "other", matchCount: 0 },
  ]) {
    call.mockResolvedValueOnce(withFind).mockResolvedValueOnce(result)
    await expect(windows.find(turn, "Blue")).rejects.toThrow("WINDOW_INVALID_RESULT")
  }
  call
    .mockResolvedValueOnce(withFind)
    .mockResolvedValueOnce({ status: "matched", matchCount: 2, raw: "secret" })
  await expect(windows.find(turn, "Blue")).resolves.toEqual({ status: "matched", matchCount: 2 })
})
