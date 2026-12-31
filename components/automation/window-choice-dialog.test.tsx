/** @jest-environment jsdom */
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: object) =>
    [key, ...Object.values(values ?? {})].join(" "),
}))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
const listTargets = jest.fn()
const preflight = jest.fn()
jest.mock("@/lib/skills/recording/recorder-client", () => ({
  recordListCaptureTargets: () => listTargets(),
  recordPreflight: () => preflight(),
}))
const showMain = jest.fn(async () => true)
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: () => showMain() }))
const repair = jest.fn(async (_permission: string) => undefined)
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  repairSelectionToolbarPermission: (permission: string) => repair(permission),
}))

import { askForWindow, type WindowPurpose } from "@/lib/automation/window-choice"
import { preflightReport } from "@/lib/skills/recording/test-support"
import { WindowChoiceDialog } from "./window-choice-dialog"

const notes = { processId: 1, windowId: 2, appName: "Notes", title: "Groceries" }
const mail = { processId: 3, windowId: 4, appName: "Mail", title: "Inbox" }
/** Ask, and hold on to what became of it. */
const ask = async (purpose: WindowPurpose = { kind: "call", window: null }) => {
  const answered = jest.fn()
  await act(async () => void askForWindow(purpose).then(answered))
  return answered
}
const closed = () => waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())

beforeEach(() => {
  jest.clearAllMocks()
  preflight.mockResolvedValue(preflightReport())
  listTargets.mockResolvedValue([
    { ...notes, focused: true, minimized: false },
    { ...mail, focused: false, minimized: false },
  ])
})

it("opens when it is asked for, in front of the person, and gives the focus back", async () => {
  const user = userEvent.setup()
  render(
    <>
      <button>Choose</button>
      <WindowChoiceDialog />
    </>
  )
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  expect(listTargets).not.toHaveBeenCalled()
  screen.getByRole("button", { name: "Choose" }).focus()
  const answered = await ask()
  expect(screen.getByRole("dialog", { name: "callTitle" })).toHaveFocus()
  expect(showMain).toHaveBeenCalledTimes(1)
  await user.keyboard("{Escape}")
  await closed()
  expect(answered).toHaveBeenCalledWith(undefined)
  expect(screen.getByRole("button", { name: "Choose" })).toHaveFocus()
})

it("gives the window the person picked, and no more than that", async () => {
  const user = userEvent.setup()
  render(<WindowChoiceDialog />)
  const answered = await ask()
  // None is picked for them, also not the one in front.
  await screen.findByRole("radio", { name: /Notes/ })
  expect(screen.queryByRole("radio", { checked: true })).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: "use" })).toBeDisabled()
  await user.click(screen.getByText("Mail"))
  expect(answered).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "use" }))
  expect(answered).toHaveBeenCalledWith(mail)
  await closed()
})

it("keeps the window of the call when it is closed, and gives it up when told to", async () => {
  const user = userEvent.setup()
  render(<WindowChoiceDialog />)
  const kept = await ask({ kind: "call", window: mail })
  expect(await screen.findByRole("radio", { name: /Mail/ })).toBeChecked()
  await user.click(screen.getByRole("button", { name: "cancel" }))
  expect(kept).toHaveBeenCalledWith(undefined)
  await closed()

  const none = await ask({ kind: "call", window: mail })
  await user.click(screen.getByRole("button", { name: "chooseNone" }))
  expect(none).toHaveBeenCalledWith(null)
})

it("says which task goes on, and begins anew for it", async () => {
  const user = userEvent.setup()
  render(<WindowChoiceDialog />)
  await ask({ kind: "call", window: mail })
  expect(await screen.findByRole("radio", { name: /Mail/ })).toBeChecked()
  const answered = await ask({ kind: "task", title: "Fill the form", appName: "Pages" })
  expect(screen.getByRole("dialog", { name: "taskTitle Fill the form" })).toBeInTheDocument()
  expect(screen.getByText("taskDescription Pages")).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "chooseNone" })).not.toBeInTheDocument()
  await screen.findByRole("radio", { name: /Notes/ })
  expect(screen.queryByRole("radio", { checked: true })).not.toBeInTheDocument()
  await user.click(screen.getByText("Notes"))
  await user.click(screen.getByRole("button", { name: "use" }))
  expect(answered).toHaveBeenCalledWith(notes)
})

it("offers nothing to use when no window is open", async () => {
  listTargets.mockResolvedValue([])
  render(<WindowChoiceDialog />)
  await ask()
  await screen.findByText("empty")
  expect(screen.getByRole("button", { name: "use" })).toBeDisabled()
  expect(screen.queryByRole("button", { name: "chooseNone" })).not.toBeInTheDocument()
})

describe("what the system does not allow yet", () => {
  it("is told before a task starts, with the way to allow it", async () => {
    const user = userEvent.setup()
    preflight.mockResolvedValue(
      preflightReport({
        ready: false,
        accessibility: "missing",
        inputMonitoring: "missing",
        // Of no concern to a desktop task.
        pluginEnabled: false,
      })
    )
    render(<WindowChoiceDialog />)
    await ask()
    const missing = within(await screen.findByTestId("desktop-window-missing"))
    expect(missing.getAllByRole("listitem").map(({ textContent }) => textContent)).toEqual([
      "missing.accessibilityopenSystemSettings",
      "missing.inputMonitoringopenSystemSettings",
    ])
    await user.click(missing.getAllByRole("button", { name: "openSystemSettings" })[1])
    expect(repair).toHaveBeenCalledWith("inputMonitoring")

    preflight.mockResolvedValue(preflightReport())
    await user.click(missing.getByRole("button", { name: "recheck" }))
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-window-missing")).not.toBeInTheDocument()
    )
  })

  it.each([
    ["automation is off", { automationEnabled: false }],
    ["automation was stopped", { killSwitchEngaged: true }],
  ])("says that %s", async (_name, report) => {
    preflight.mockResolvedValue(preflightReport(report))
    render(<WindowChoiceDialog />)
    await ask()
    expect(await screen.findByText("automationOff")).toBeInTheDocument()
  })

  it("is not taken for granted when it cannot be read", async () => {
    preflight.mockRejectedValue(new Error("ipc down"))
    render(<WindowChoiceDialog />)
    await ask()
    expect(await screen.findByText("probeFailed")).toBeInTheDocument()
  })
})
