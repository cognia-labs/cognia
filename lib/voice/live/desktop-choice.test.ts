let mockIsDesktop = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockIsDesktop }))
const support = jest.fn()
jest.mock("@/lib/automation/client", () => ({ localComputerUseToolSupport: () => support() }))

import { acquireLiveVoiceFocus } from "@/lib/runtime/audio-focus"
import { useWindowQuestion } from "@/lib/automation/window-choice"
import { desktopTasksPossible, useDesktopChoice } from "./desktop-choice"

const window = { processId: 1, windowId: 2, appName: "Notes", title: "" }
const state = () => useDesktopChoice.getState()
const list = () => useWindowQuestion.getState().question
const answer = async (chosen: typeof window | null | undefined) => {
  state().ask()
  list()!.answer(chosen)
  await Promise.resolve()
}

let hangUp: () => void
beforeEach(() => {
  state().reset()
  hangUp = acquireLiveVoiceFocus("call")
})
afterEach(() => hangUp())

it("keeps the chosen window when the list is only closed, and gives it up when told to", async () => {
  await answer(window)
  expect(state().window).toBe(window)
  state().ask()
  expect(list()?.purpose).toEqual({ kind: "call", window })
  await answer(undefined)
  expect(state().window).toBe(window)
  await answer(null)
  expect(state().window).toBeNull()
})

it("ends with the call, with the list that is still open", async () => {
  await answer(window)
  state().ask()
  state().reset()
  expect(list()).toBeNull()
  await Promise.resolve()
  expect(state().window).toBeNull()
  // The next call asks anew.
  await answer(window)
  expect(state().window).toBe(window)
})

it("opens no list for a call that is over", () => {
  hangUp()
  state().ask()
  expect(list()).toBeNull()
})

describe("whether the desktop can be used", () => {
  beforeEach(() => {
    mockIsDesktop = true
    support.mockReset().mockResolvedValue((tool: string) => tool === "perform_action")
  })

  it("is what the engine of this computer can do", async () => {
    await expect(desktopTasksPossible()).resolves.toBe(true)
    support.mockResolvedValue(() => false)
    await expect(desktopTasksPossible()).resolves.toBe(false)
    support.mockRejectedValue(new Error("no engine"))
    await expect(desktopTasksPossible()).resolves.toBe(false)
  })

  it("is never so outside the desktop app", async () => {
    mockIsDesktop = false
    await expect(desktopTasksPossible()).resolves.toBe(false)
    expect(support).not.toHaveBeenCalled()
  })
})
