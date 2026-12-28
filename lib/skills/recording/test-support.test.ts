import { useRecorderStore } from "@/stores/skills/recorder-store"

import {
  reachDraft,
  reachRecording,
  reachReview,
  reachStarting,
  RECORDING,
  typed,
} from "./test-support"

const store = () => useRecorderStore.getState()

beforeEach(() => store().reset())

describe("recorder test support", () => {
  it.each([
    ["starting", reachStarting],
    ["recording", reachRecording],
    ["review", reachReview],
    ["draft", reachDraft],
  ] as const)("takes the store to %s through real events", (phase, reach) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    reach()
    expect(store().phase).toBe(phase)
    expect(store().recordingId).toBe(RECORDING)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("carries typed text the way the recorder does", () => {
    reachReview([typed(1, "March", "Month")])
    expect(store().inputVariables).toMatchObject([{ name: "month", sample: "March" }])
  })
})
