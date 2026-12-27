/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import type { SelectionToolbarStatus } from "@/lib/tauri/selection-toolbar"
import { SelectionToolbarHealth, selectionToolbarRuntimeState } from "./selection-toolbar-health"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key,
}))

const repairMock = jest.fn()
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  repairSelectionToolbarPermission: (...args: unknown[]) => repairMock(...args),
}))

const STATUS: SelectionToolbarStatus = {
  supported: true,
  running: true,
  selectionEvents: "ok",
  cleanupPending: false,
  failedShortcuts: [],
  hasCandidate: false,
  mode: "automatic",
  accessibility: "ok",
  inputMonitoring: "ok",
  screenRecording: "missing",
  uia: "notApplicable",
  ocrAvailable: true,
  shortcutActivationActive: true,
  replaceAvailable: false,
}
const FAILED = [{ id: "selection.copy", chord: "alt+shift+1", error: "already registered" }]

function renderHealth(
  status: Partial<SelectionToolbarStatus>,
  mode: "off" | "automatic" = "automatic"
) {
  const handlers = { onRefresh: jest.fn(), onReapply: jest.fn(), onExcludeApp: jest.fn() }
  render(
    <SelectionToolbarHealth
      mode={mode}
      status={{ ...STATUS, ...status }}
      busy={false}
      {...handlers}
    />
  )
  return handlers
}

it.each([
  ["automatic", { supported: false, running: false }, "unsupported"],
  ["automatic", {}, "running"],
  ["automatic", { running: false }, "notRunning"],
  ["automatic", { selectionEvents: "unavailable" }, "shortcutsOnly"],
  ["manual", { selectionEvents: "off" }, "running"],
  ["automatic", { failedShortcuts: FAILED }, "degraded"],
  ["off", { running: false }, "off"],
  ["off", { running: true }, "stillRunning"],
  ["off", { running: false, cleanupPending: true }, "cleanupPending"],
] as const)("describes a saved %s mode with %j as %s", (mode, status, expected) => {
  expect(
    selectionToolbarRuntimeState(mode, { ...STATUS, ...status } as SelectionToolbarStatus)
  ).toBe(expected)
})

it("offers to start a toolbar that is on but not running", () => {
  const { onReapply } = renderHealth({ running: false })
  expect(screen.getByRole("status")).toHaveTextContent("states.notRunning")
  fireEvent.click(screen.getByRole("button", { name: "startAgain" }))
  expect(onReapply).toHaveBeenCalledTimes(1)
})

it("offers to stop a toolbar that kept running", () => {
  const { onReapply } = renderHealth({ running: true }, "off")
  fireEvent.click(screen.getByRole("button", { name: "stopNow" }))
  expect(onReapply).toHaveBeenCalledTimes(1)
})

it("lists every shortcut that could not be registered with its reason", () => {
  renderHealth({ failedShortcuts: FAILED })
  expect(screen.getByText('shortcutsFailed {"count":1}')).toBeInTheDocument()
  expect(screen.getByRole("listitem")).toHaveTextContent("Alt+Shift+1 already registered")
})

// The hint tells which drag starts recognition and what to use for one line (ST18).
it.each([
  [true, "ocrAvailable"],
  [false, "ocrUnavailable"],
])("explains screen recognition when it is available: %s", (ocrAvailable, hint) => {
  renderHealth({ ocrAvailable })
  expect(screen.getByText(hint)).toBeInTheDocument()
})

it("says when website rules cannot apply and offers the whole app instead", () => {
  const { onExcludeApp } = renderHealth({
    lastSource: { app: "Preview", siteAvailable: false },
  })
  expect(screen.getByText(/siteRulesUnavailable/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: /excludeApp/ }))
  expect(onExcludeApp).toHaveBeenCalledWith("Preview")
})

it("says which rule kept the last selection out", () => {
  renderHealth({ lastSource: { app: "1Password", siteAvailable: false, blockedBy: "builtin" } })
  expect(screen.getByText(/blockedBy.builtin/)).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: /excludeApp/ })).toBeNull()
})

it("shows the last native failure", () => {
  renderHealth({ lastFailure: { stage: "resize", reason: "window is gone", at: 0 } })
  expect(screen.getByText(/failures.resize .*window is gone/)).toBeInTheDocument()
})

it("says in the user's language why a selection could not be read", () => {
  renderHealth({ lastFailure: { stage: "capture", reason: "noText", at: 0 } })
  expect(screen.getByText(/failures.capture .*captureFailed.noText/)).toBeInTheDocument()
})

it("opens permission repair only after a click", () => {
  renderHealth({})
  expect(repairMock).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "openSettings" }))
  expect(repairMock).toHaveBeenCalledWith("screenRecording")
})
