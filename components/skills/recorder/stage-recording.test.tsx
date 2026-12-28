/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
}))

import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { useRecorderStore } from "@/stores/skills/recorder-store"
import { LIMITS, reachStarting, RECORDING, step } from "@/lib/skills/recording/test-support"
import type { LimitUsage } from "@/lib/skills/recording/types"

import { StageRecording } from "./stage-recording"

function store() {
  return useRecorderStore.getState()
}

/** Drive the store into a live, window-scoped recording. */
function live() {
  reachStarting()
  store().dispatch({
    type: "NATIVE_STARTED",
    recordingId: RECORDING,
    startedAt: Date.now(),
    scope: { kind: "window", windowId: 1, processId: 2, appName: "Safari", title: "Invoices" },
    limits: LIMITS,
  })
}

function caught(seq: number) {
  store().dispatch({ type: "STEP", recordingId: RECORDING, step: step(seq) })
}

function used(...usage: LimitUsage[]) {
  store().dispatch({ type: "USAGE", recordingId: RECORDING, usage })
}

function renderStage() {
  const handlers = {
    onPause: jest.fn(),
    onResume: jest.fn(),
    onUndo: jest.fn(),
    onFinish: jest.fn(),
    onHide: jest.fn(),
  }
  render(<StageRecording {...handlers} />)
  return handlers
}

beforeEach(() => {
  useRecorderStore.getState().reset()
})

describe("live status", () => {
  it("announces the step count politely, not assertively", () => {
    // A screen-reader user performing the workflow does not want every click
    // read back over what they are actually doing.
    live()
    caught(1)
    renderStage()
    const status = screen.getByText(/recording\.live/)
    expect(status).toHaveAttribute("aria-live", "polite")
    expect(status).toHaveTextContent('"count":1')
  })

  it("names the scope it is confined to", () => {
    live()
    renderStage()
    expect(screen.getByText(/Safari — Invoices/)).toBeInTheDocument()
  })

  it("switches to the paused wording", () => {
    live()
    store().dispatch({ type: "PAUSE", recordingId: RECORDING })
    renderStage()
    expect(screen.getByText(/recording\.paused/)).toBeInTheDocument()
    expect(screen.queryByText(/recording\.live/)).not.toBeInTheDocument()
  })
})

describe("controls", () => {
  it("offers pause while running", async () => {
    live()
    const { onPause } = renderStage()
    await userEvent.click(screen.getByRole("button", { name: /recording\.pause/ }))
    expect(onPause).toHaveBeenCalled()
  })

  it("offers resume while paused", async () => {
    live()
    store().dispatch({ type: "PAUSE", recordingId: RECORDING })
    const { onResume } = renderStage()
    await userEvent.click(screen.getByRole("button", { name: /recording\.resume/ }))
    expect(onResume).toHaveBeenCalled()
  })

  it("disables undo until there is something to undo", async () => {
    live()
    const { onUndo } = renderStage()
    expect(screen.getByRole("button", { name: /recording\.undo/ })).toBeDisabled()

    act(() => caught(1))
    await userEvent.click(screen.getByRole("button", { name: /recording\.undo/ }))
    expect(onUndo).toHaveBeenCalled()
  })

  it("finishes the recording", async () => {
    live()
    const { onFinish } = renderStage()
    await userEvent.click(screen.getByRole("button", { name: /recording\.finish/ }))
    expect(onFinish).toHaveBeenCalled()
  })

  it("hides the panel without stopping — and says so", async () => {
    live()
    const { onHide } = renderStage()
    await userEvent.click(screen.getByRole("button", { name: "recording.hideSheet" }))
    expect(onHide).toHaveBeenCalled()
    expect(screen.getByText("recording.hideSheetHint")).toBeInTheDocument()
  })

  it("says that it is still saving, and takes no more commands meanwhile", () => {
    live()
    caught(1)
    store().dispatch({ type: "STOP_REQUESTED" })
    renderStage()
    expect(screen.getByRole("button", { name: /recording\.stopping/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: /recording\.pause/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: /recording\.undo/ })).toBeDisabled()
  })

  it("names no shortcut, because none is bound", () => {
    live()
    renderStage()
    expect(screen.queryByText(/shortcut/i)).not.toBeInTheDocument()
  })
})

describe("limits", () => {
  it("stays quiet below the warning threshold", () => {
    live()
    used({ kind: "steps", used: 100, limit: 500 })
    renderStage()
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
  })

  it("shows the worst limit once it passes 80%", () => {
    live()
    // One warning at a time, the way they come.
    used({ kind: "bundleBytes", used: 240, limit: 250 })
    used({ kind: "steps", used: 410, limit: 500 })
    renderStage()
    expect(screen.getByRole("progressbar")).toBeInTheDocument()
    // 96% (bundle bytes) beats 82% (steps) — the one about to stop it.
    expect(screen.getByText(/"kind":"bundleBytes"/)).toBeInTheDocument()
  })

  it("ignores a limit reported with no ceiling", () => {
    live()
    used({ kind: "steps", used: 400, limit: 0 })
    renderStage()
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
  })
})

describe("out-of-scope actions", () => {
  it("reports only a count — never what was ignored", () => {
    live()
    for (const seq of [1, 2, 3, 4]) {
      store().dispatch({
        type: "STEP",
        recordingId: RECORDING,
        step: { seq, tsMs: seq, kind: "outOfScope" },
      })
    }
    renderStage()
    expect(screen.getByText(/recording\.ignored.*"count":4/)).toBeInTheDocument()
  })

  it("says nothing when everything was in scope", () => {
    live()
    renderStage()
    expect(screen.queryByText(/recording\.ignored/)).not.toBeInTheDocument()
  })
})
