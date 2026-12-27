/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
}))

const sendMock = jest.fn()
const finishMock = jest.fn()
const copyMock = jest.fn()
const storedMock = jest.fn()
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  ...jest.requireActual("@/lib/tauri/selection-toolbar"),
  sendSelectionControl: (...args: unknown[]) => sendMock(...args),
  finishSelectionToolbar: (...args: unknown[]) => finishMock(...args),
  copySelectionActionResult: (...args: unknown[]) => copyMock(...args),
  selectionActionResult: (...args: unknown[]) => storedMock(...args),
}))

import type {
  ExternalSelectionCandidate,
  SelectionActionExecutionPayload,
} from "@/lib/tauri/selection-toolbar"
import {
  COPY_RESULT_ACTION_ID,
  OPEN_RESULT_ACTION_ID,
  useSelectionToolbarRequests,
} from "./use-selection-toolbar-requests"

const candidate = {
  id: "one",
  text: "selected",
  sourceApp: "TextEdit",
  origin: "accessibility",
  capturedAt: 1,
  truncated: false,
  editable: true,
  replaceCapability: "none",
} satisfies ExternalSelectionCandidate

const setup = (over: Partial<ExternalSelectionCandidate> = {}) =>
  renderHook((props: ExternalSelectionCandidate | null) => useSelectionToolbarRequests(props), {
    initialProps: { ...candidate, ...over } as ExternalSelectionCandidate | null,
  })
type View = ReturnType<typeof setup>
const now = (view: View) => view.result.current
const phase = (view: View) => now(view).phase
const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms))
const cancels = () => sendMock.mock.calls.filter(([event]) => event === "selection://action-cancel")

/** Start `action` with a host that takes it, and return its id. */
async function start(view: View, action = "remember", send = jest.fn().mockResolvedValue(null)) {
  await act(async () => now(view).start(action, send))
  return send.mock.calls[0]?.[0] as string
}
const hear = (
  view: View,
  name: keyof ReturnType<typeof useSelectionToolbarRequests>["handlers"],
  payload: object
) =>
  // Not awaited: an event does not wait for what handles it.
  act(async () => {
    void (now(view).handlers[name] as (value: unknown) => unknown)(payload)
  })
const accept = (view: View, requestId: string, reached: "received" | "committed" = "received") =>
  hear(view, "onAccepted", { candidateId: "one", requestId, phase: reached })
const executed = (
  view: View,
  requestId: string,
  over: Partial<SelectionActionExecutionPayload> & { stored?: boolean } = {}
) =>
  hear(view, "onExecution", {
    requestId,
    candidateId: "one",
    actionId: "acme:run",
    ok: true,
    output: "preview",
    result: { kind: "text", text: "generated" },
    ...over,
  })

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  sendMock.mockResolvedValue(undefined)
  finishMock.mockResolvedValue(undefined)
  copyMock.mockResolvedValue(undefined)
})
afterEach(() => jest.useRealTimers())

describe("one request at a time", () => {
  it("runs the first and drops a second until it is over", async () => {
    const view = setup()
    await start(view)
    expect(phase(view)).toMatchObject({ kind: "pending", action: "remember" })
    const second = jest.fn()
    await start(view, "speak", second)
    expect(second).not.toHaveBeenCalled()
  })

  it("does nothing without a selection", async () => {
    const view = setup()
    view.rerender(null)
    const send = jest.fn()
    await start(view, "copy", send)
    expect(send).not.toHaveBeenCalled()
    expect(phase(view)).toEqual({ kind: "idle" })
  })

  it("says it is waiting only when that has taken a moment", async () => {
    const view = setup()
    await start(view)
    await pass(299)
    expect(phase(view)).toMatchObject({ waiting: false })
    await pass(1)
    expect(phase(view)).toMatchObject({ waiting: true, committed: false, slow: false })
  })

  it("ignores whatever arrives for a request that is over (ST46)", async () => {
    const view = setup()
    const first = await start(view)
    act(() => void now(view).cancel())
    const second = await start(view, "acme:run")
    await hear(view, "onResult", {
      candidateId: "one",
      requestId: first,
      ok: true,
      outcome: "added",
    })
    await executed(view, first)
    await hear(view, "onOpened", { candidateId: "one", requestId: first, ok: true })
    await hear(view, "onSpeech", { candidateId: "one", requestId: first, playing: true })
    await accept(view, first, "committed")
    expect(phase(view)).toMatchObject({ kind: "pending", action: "acme:run", committed: false })
    expect(now(view).generated).toBeNull()
    await executed(view, second)
    expect(now(view).generated).toMatchObject({ result: { text: "generated" } })
  })
})

describe("when no answer comes", () => {
  it("gives up quickly on an app that never took it, and tells it not to start (ST47)", async () => {
    const view = setup()
    const id = await start(view)
    await pass(8_000)
    expect(phase(view)).toEqual({
      kind: "error",
      action: "remember",
      reason: "errors.undelivered",
      retry: true,
    })
    expect(cancels()).toEqual([["selection://action-cancel", { requestId: id }]])
  })

  it("lets an app that took it report its own timeout first", async () => {
    const view = setup()
    const id = await start(view)
    await accept(view, id)
    await pass(60_000)
    expect(phase(view)).toMatchObject({ kind: "pending" })
    await pass(5_000)
    expect(phase(view)).toMatchObject({ kind: "error", reason: "errors.timeout" })
    expect(cancels()).toHaveLength(1)
  })

  it("never calls something past undoing a failure, only slow (ST48)", async () => {
    const view = setup()
    const id = await start(view)
    await accept(view, id)
    await accept(view, id, "committed")
    act(() => expect(now(view).cancel()).toBe(false))
    await pass(120_000)
    expect(phase(view)).toMatchObject({ kind: "pending", committed: true, slow: true })
    expect(cancels()).toEqual([])
    await hear(view, "onResult", { candidateId: "one", requestId: id, ok: true, outcome: "added" })
    expect(phase(view)).toMatchObject({ kind: "status", message: "rememberStatus.added" })
  })

  it("explains a host that refused, in the caller's words when it has any", async () => {
    const view = setup()
    await start(view, "copy", jest.fn().mockRejectedValue(new Error("gone")))
    expect(phase(view)).toMatchObject({ reason: "errors.generic" })
    await act(async () =>
      now(view).start("cognia:capture-region", () => Promise.reject(new Error("busy")), {
        explain: () => "errors.captureRegionBusy",
      })
    )
    expect(phase(view)).toMatchObject({ reason: "errors.captureRegionBusy" })
  })
})

describe("cancelling", () => {
  it("returns to the buttons at once and tells the app (ST44)", async () => {
    const view = setup()
    const id = await start(view)
    act(() => expect(now(view).cancel()).toBe(true))
    expect(phase(view)).toEqual({ kind: "idle" })
    expect(cancels()).toEqual([["selection://action-cancel", { requestId: id }]])
    act(() => expect(now(view).cancel()).toBe(false))
    await pass(120_000)
    expect(phase(view)).toEqual({ kind: "idle" })
  })

  it("happens by itself when the selection goes, or the window does", async () => {
    const view = setup()
    await start(view)
    act(() => now(view).reset())
    expect(cancels()).toHaveLength(1)
    await start(view)
    view.unmount()
    expect(cancels()).toHaveLength(2)
  })

  it("does not claim to have stopped what was already committed", async () => {
    const view = setup()
    const id = await start(view)
    await accept(view, id, "committed")
    act(() => now(view).reset())
    expect(phase(view)).toEqual({ kind: "idle" })
    expect(cancels()).toEqual([])
  })
})

describe("an action the host runs itself", () => {
  it("shows a ✓, then leaves", async () => {
    const view = setup()
    await act(async () =>
      now(view).start("copy", async () => {}, { onSent: () => now(view).finishLocal("copy") })
    )
    expect(phase(view)).toEqual({ kind: "ok", action: "copy" })
    await pass(419)
    expect(finishMock).not.toHaveBeenCalled()
    await pass(1)
    expect(finishMock).toHaveBeenCalledWith("one")
  })

  it("says so when only part of the text could be copied (ST14)", async () => {
    const view = setup({ truncated: true })
    act(() => now(view).finishLocal("copy"))
    expect(phase(view)).toMatchObject({ kind: "status", message: "partial:copied" })
    await pass(3_000)
    expect(finishMock).toHaveBeenCalledWith("one")
  })
})

describe("what the app reports", () => {
  it("says what Remember did, and whether that was all of the text", async () => {
    const view = setup({ truncated: true })
    const id = await start(view)
    await hear(view, "onResult", {
      candidateId: "one",
      requestId: id,
      ok: true,
      outcome: "replaced",
    })
    expect(phase(view)).toEqual({
      kind: "status",
      action: "remember",
      message: "partial:rememberStatus.replaced",
      memory: true,
    })
    await pass(3_000)
    expect(finishMock).toHaveBeenCalledWith("one")
  })

  it("leaves when something was handed over and has nothing to say", async () => {
    const view = setup()
    const id = await start(view, "ask")
    await hear(view, "onResult", { candidateId: "one", requestId: id, ok: true })
    expect(finishMock).toHaveBeenCalledWith("one")
  })

  it.each([
    ["pii_blocked", "errors.piiBlocked", false],
    ["disabled", "errors.memoryDisabled", false],
    ["policy_denied", "errors.memoryDenied", false],
    ["destinationUnavailable", "errors.destinationUnavailable", true],
    ["timeout", "errors.timeout", true],
    ["something new", "errors.generic", true],
  ])("explains %s, and offers another try only if one could help", async (reason, key, retry) => {
    const view = setup()
    const id = await start(view)
    await hear(view, "onResult", { candidateId: "one", requestId: id, ok: false, reason })
    expect(phase(view)).toEqual({ kind: "error", action: "remember", reason: key, retry })
    await pass(6_000)
    expect(phase(view)).toEqual({ kind: "idle" })
    expect(finishMock).not.toHaveBeenCalled()
  })

  it("does not take a message away while the pointer is on it (ST70)", async () => {
    const view = setup()
    act(() => now(view).showError("copy", "errors.generic"))
    await pass(5_000)
    act(() => now(view).setEngaged(true))
    await pass(60_000)
    expect(phase(view)).toMatchObject({ kind: "error" })
    act(() => now(view).setEngaged(false))
    await pass(6_000)
    expect(phase(view)).toEqual({ kind: "idle" })
  })
})

describe("generated results", () => {
  it("fetches what was too private for the event", async () => {
    const view = setup()
    const id = await start(view, "acme:run")
    storedMock.mockResolvedValue({
      requestId: id,
      candidateId: "one",
      actionId: "acme:run",
      ok: true,
      output: "preview",
      result: { kind: "text", text: "from the store" },
    })
    await executed(view, id, { stored: true, result: undefined })
    expect(storedMock).toHaveBeenCalledWith("one", id)
    expect(now(view).generated?.result).toEqual({ kind: "text", text: "from the store" })
    expect(phase(view)).toEqual({ kind: "idle" })
  })

  it("does not show one that was cancelled while it was being fetched (ST46)", async () => {
    const view = setup()
    const id = await start(view, "acme:run")
    let release!: (value: unknown) => void
    storedMock.mockReturnValue(new Promise((done) => (release = done)))
    await executed(view, id, { stored: true })
    act(() => void now(view).cancel())
    await act(async () => release({ ok: true, result: { kind: "text", text: "late" } }))
    expect(now(view).generated).toBeNull()
    expect(phase(view)).toEqual({ kind: "idle" })
  })

  it.each([
    ["tooLong", "errors.tooLong"],
    ["noModel", "errors.noModel"],
    ["permissionDenied", "errors.permissionDenied"],
    [undefined, "errors.generic"],
  ] as const)("explains %s", async (error, key) => {
    const view = setup()
    const id = await start(view, "acme:run")
    await executed(view, id, { ok: false, result: undefined, error })
    expect(phase(view)).toMatchObject({ kind: "error", reason: key })
  })

  it("copies a quick result that is meant for the clipboard", async () => {
    const view = setup()
    const id = await start(view, "acme:run")
    await executed(view, id, { output: "copy" })
    expect(copyMock).toHaveBeenCalledWith("one", "generated")
    expect(phase(view)).toMatchObject({ kind: "status", message: "copied" })
    expect(now(view).generated).toBeNull()
  })

  it("asks first when the user may have copied something else since (ST54)", async () => {
    const view = setup()
    const id = await start(view, "acme:run")
    await accept(view, id)
    await pass(3_001)
    await executed(view, id, { output: "copy" })
    expect(copyMock).not.toHaveBeenCalled()
    expect(now(view).generated).toMatchObject({ copyHeldBack: true })
  })

  it("shows a status in the plugin's words, and a ✓ when it says nothing", async () => {
    const view = setup()
    const first = await start(view, "acme:run")
    await executed(view, first, { result: { kind: "status", message: "Filed it" } })
    expect(phase(view)).toMatchObject({ kind: "status", message: "Filed it" })
    const second = await start(view, "acme:run")
    await executed(view, second, { result: undefined })
    expect(phase(view)).toEqual({ kind: "ok", action: "acme:run" })
  })

  it("copies, and closes", async () => {
    const view = setup()
    await executed(view, await start(view, "acme:run"))
    await act(async () => now(view).copyResult("the shown variant"))
    expect(copyMock).toHaveBeenCalledWith("one", "the shown variant")
    expect(phase(view)).toEqual({ kind: "ok", action: COPY_RESULT_ACTION_ID })
    copyMock.mockRejectedValueOnce(new Error("clipboard"))
    await act(async () => now(view).copyResult("again"))
    expect(phase(view)).toMatchObject({ kind: "error", action: COPY_RESULT_ACTION_ID })
    act(() => now(view).closeResult())
    expect(now(view).generated).toBeNull()
    expect(phase(view)).toEqual({ kind: "idle" })
  })

  it("stays until the chat has it, and through a failure (ST52)", async () => {
    const view = setup()
    const resultId = await start(view, "acme:run")
    await executed(view, resultId)
    const open = async () => {
      await act(async () => now(view).openResult(2))
      const [event, payload] = sendMock.mock.calls.at(-1)!
      expect(event).toBe("selection://open-result")
      expect(payload).toMatchObject({ resultRequestId: resultId, variantIndex: 2 })
      expect(payload.requestId).not.toBe(resultId)
      return payload.requestId as string
    }
    const first = await open()
    expect(phase(view)).toMatchObject({ kind: "pending", action: OPEN_RESULT_ACTION_ID })
    await hear(view, "onOpened", {
      candidateId: "one",
      requestId: first,
      ok: false,
      reason: "windowUnavailable",
    })
    expect(phase(view)).toMatchObject({ kind: "error", reason: "errors.windowUnavailable" })
    expect(now(view).generated).not.toBeNull()
    expect(finishMock).not.toHaveBeenCalled()
    await hear(view, "onOpened", { candidateId: "one", requestId: await open(), ok: true })
    expect(finishMock).toHaveBeenCalledWith("one")
  })
})

describe("consent", () => {
  const ask = (id: string, promptId = "p1") => ({
    candidateId: "one",
    actionRequestId: id,
    promptId,
    pluginId: "acme",
    pluginName: "Acme",
    actionTitle: "Tidy",
    output: "copy",
  })

  it("is asked for the running action only, and answered once", async () => {
    const view = setup()
    const id = await start(view, "acme:run")
    await hear(view, "onConsent", ask("another"))
    expect(now(view).consent).toBeNull()
    await hear(view, "onConsent", ask(id))
    expect(now(view).consent).toMatchObject({ pluginName: "Acme" })
    await act(async () => now(view).answerConsent(true, false))
    await act(async () => now(view).answerConsent(false, true))
    expect(
      sendMock.mock.calls.filter(([event]) => event === "selection://consent-response")
    ).toEqual([
      [
        "selection://consent-response",
        { actionRequestId: id, promptId: "p1", allow: true, persist: false },
      ],
    ])
    expect(now(view).consent).toBeNull()
  })

  it("does not count the time it took to answer against the result (ST54)", async () => {
    const view = setup()
    const id = await start(view, "acme:run")
    await accept(view, id)
    await hear(view, "onConsent", ask(id))
    await pass(20_000)
    await act(async () => now(view).answerConsent(true, false))
    await executed(view, id, { output: "copy" })
    expect(copyMock).toHaveBeenCalled()
  })

  it("goes away with its action", async () => {
    const view = setup()
    await hear(view, "onConsent", ask(await start(view, "acme:run")))
    act(() => void now(view).cancel())
    expect(now(view).consent).toBeNull()
  })

  it("fails the action when the answer cannot be sent", async () => {
    const view = setup()
    const id = await start(view, "acme:run")
    await hear(view, "onConsent", ask(id))
    sendMock.mockRejectedValueOnce(new Error("ipc"))
    await act(async () => now(view).answerConsent(true, false))
    expect(phase(view)).toMatchObject({ kind: "error", reason: "errors.generic" })
  })
})

describe("playback", () => {
  const say = (view: View, requestId: string, over: object = {}) =>
    hear(view, "onSpeech", { candidateId: "one", requestId, playing: true, ...over })
  const stops = () => sendMock.mock.calls.filter(([event]) => event === "selection://speech-stop")

  it("follows the sound to its end, however long that is (ST49)", async () => {
    const view = setup()
    const id = await start(view, "speak")
    await accept(view, id)
    await say(view, id, { progress: 0.1 })
    for (let beat = 0; beat < 30; beat++) {
      await pass(5_000)
      await say(view, id, { progress: beat / 30 })
    }
    expect(phase(view)).toEqual({ kind: "speaking", progress: 29 / 30 })
    await say(view, id, { playing: false })
    expect(finishMock).toHaveBeenCalledWith("one")
    expect(phase(view)).toEqual({ kind: "idle" })
  })

  it("notices when it stops hearing about it", async () => {
    const view = setup()
    const id = await start(view, "speak")
    await say(view, id)
    await pass(15_000)
    expect(phase(view)).toMatchObject({ kind: "error", reason: "errors.speechFailed" })
    expect(stops()).toHaveLength(1)
  })

  it("stops at once, for this request, then leaves (ST50)", async () => {
    const view = setup()
    const id = await start(view, "speak")
    await say(view, id)
    sendMock.mockRejectedValueOnce(new Error("main window is gone"))
    await act(async () => now(view).stopSpeech())
    expect(stops()).toEqual([["selection://speech-stop", { candidateId: "one", requestId: id }]])
    expect(phase(view)).toEqual({ kind: "idle" })
    expect(finishMock).toHaveBeenCalledWith("one")
    await say(view, id, { progress: 0.9 })
    expect(phase(view)).toEqual({ kind: "idle" })
  })

  it("gives way to the next action, and its end does not end that one", async () => {
    const view = setup()
    const id = await start(view, "speak")
    await say(view, id)
    await start(view, "explain")
    expect(stops()).toHaveLength(1)
    await say(view, id, { playing: false })
    expect(phase(view)).toMatchObject({ kind: "pending", action: "explain" })
    expect(finishMock).not.toHaveBeenCalled()
  })

  it.each([
    ["disabled", "errors.speechDisabled"],
    ["noKey", "errors.speechNoKey"],
    ["piiBlocked", "errors.speechPiiBlocked"],
  ])("explains %s before a sound was made", async (errorCode, key) => {
    const view = setup()
    const id = await start(view, "speak")
    await say(view, id, { playing: false, errorCode })
    expect(phase(view)).toMatchObject({ kind: "error", action: "speak", reason: key })
  })
})
