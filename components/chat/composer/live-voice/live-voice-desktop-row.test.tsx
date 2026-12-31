/** @jest-environment jsdom */
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

let mockWorks = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("@/lib/automation/client", () => ({
  localComputerUseToolSupport: async () => () => mockWorks,
}))

import { useWindowQuestion } from "@/lib/automation/window-choice"
import { acquireLiveVoiceFocus } from "@/lib/runtime/audio-focus"
import { useDesktopChoice } from "@/lib/voice/live/desktop-choice"
import { LiveVoiceDesktopRow } from "./live-voice-desktop-row"

const show = async () => {
  await act(async () => void render(<LiveVoiceDesktopRow t={(key: string) => key} />))
}

beforeEach(() => {
  mockWorks = true
  useDesktopChoice.getState().reset()
})

it("has the person choose a window, and names the one they chose", async () => {
  await show()
  expect(screen.getByText("desktop.none", { exact: false })).toBeInTheDocument()
  const hangUp = acquireLiveVoiceFocus("call")
  await userEvent.click(screen.getByRole("button", { name: "desktop.choose desktop.title" }))
  expect(useWindowQuestion.getState().question).not.toBeNull()
  hangUp()
  act(() =>
    useDesktopChoice
      .getState()
      .choose({ processId: 1, windowId: 2, appName: "Notes", title: "Groceries" })
  )
  expect(screen.getByText("Notes: Groceries", { exact: false })).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "desktop.change desktop.title" })).toBeInTheDocument()
})

it("is not there where nothing can use the desktop", async () => {
  mockWorks = false
  await show()
  expect(screen.queryByTestId("live-voice-desktop")).not.toBeInTheDocument()
})
