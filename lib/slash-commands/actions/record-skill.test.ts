const isTauri = jest.fn(() => true)
jest.mock("@/lib/tauri", () => ({ isTauri: () => isTauri() }))

import {
  __resetRecorderAvailabilityForTesting,
  setRecorderAvailability,
} from "@/lib/skills/recording/recorder-availability"
import { reachRecording } from "@/lib/skills/recording/test-support"
import { useRecorderStore } from "@/stores/skills/recorder-store"

import { runRecordSkillCommand } from "./record-skill"

beforeEach(() => {
  isTauri.mockReturnValue(true)
  __resetRecorderAvailabilityForTesting()
  useRecorderStore.getState().reset()
})

describe("runRecordSkillCommand", () => {
  it("opens the same global recorder every other entry point uses", async () => {
    setRecorderAvailability({ available: true, pluginId: "cognia-skill-recorder" })
    await expect(runRecordSkillCommand()).resolves.toEqual({ opened: true })
    expect(useRecorderStore.getState().phase).toBe("setup")
    expect(useRecorderStore.getState().sheetOpen).toBe(true)
  })

  it("reattaches to a running session rather than starting a second one", async () => {
    setRecorderAvailability({ available: true, pluginId: "cognia-skill-recorder" })
    reachRecording()
    useRecorderStore.getState().setUi({ sheetOpen: false })

    await runRecordSkillCommand()
    expect(useRecorderStore.getState().phase).toBe("recording")
    expect(useRecorderStore.getState().sheetOpen).toBe(true)
  })

  it("reports the web shell separately from a disabled plugin", async () => {
    // The two call for different things from the user; collapsing them into one
    // message sends half of them to the wrong place.
    isTauri.mockReturnValue(false)
    setRecorderAvailability({ available: true, pluginId: "cognia-skill-recorder" })
    await expect(runRecordSkillCommand()).resolves.toEqual({
      opened: false,
      reason: "desktopOnly",
    })
    expect(useRecorderStore.getState().phase).toBe("idle")
  })

  it("reports a disabled plugin on desktop", async () => {
    await expect(runRecordSkillCommand()).resolves.toEqual({
      opened: false,
      reason: "pluginDisabled",
    })
    expect(useRecorderStore.getState().phase).toBe("idle")
  })

  it("checks the shell before the plugin, so the web answer is never wrong", async () => {
    isTauri.mockReturnValue(false)
    await expect(runRecordSkillCommand()).resolves.toMatchObject({ reason: "desktopOnly" })
  })
})
