/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

import { SelectionToolbarSettings } from "./selection-toolbar-settings"

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars?.reason ? `${key}: ${String(vars.reason)}` : key,
}))

let prefs: Record<string, unknown>
const readPrefMock = jest.fn()
const writePrefMock = jest.fn()
jest.mock("@/lib/tauri/store", () => ({
  readPref: (...args: unknown[]) => readPrefMock(...args),
  writePref: (...args: unknown[]) => writePrefMock(...args),
}))

const startMock = jest.fn()
const stopMock = jest.fn()
const statusMock = jest.fn()
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  SELECTION_TOOLBAR_MODE_PREF: "selectionToolbar.mode",
  SELECTION_TOOLBAR_ACTIVE_MODE_PREF: "selectionToolbar.activeMode",
  SELECTION_TOOLBAR_DISABLED_APPS_PREF: "selectionToolbar.disabledApps",
  SELECTION_TOOLBAR_DISABLED_SITES_PREF: "selectionToolbar.disabledSites",
  startSelectionToolbar: (...args: unknown[]) => startMock(...args),
  stopSelectionToolbar: () => stopMock(),
  getSelectionToolbarStatus: () => statusMock(),
}))

// Covered by its own suite; this page only tells it whether replacing exists.
jest.mock("./selection-action-manager", () => ({ SelectionActionManager: () => null }))

const toastErrorMock = jest.fn()
jest.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
}))

const STATUS = {
  supported: true,
  running: false,
  selectionEvents: "off",
  cleanupPending: false,
  failedShortcuts: [],
  hasCandidate: false,
  mode: "off",
  accessibility: "ok",
  inputMonitoring: "ok",
  screenRecording: "ok",
  uia: "notApplicable",
  ocrAvailable: true,
  shortcutActivationActive: false,
  replaceAvailable: false,
}
const RUNNING = { ...STATUS, running: true, mode: "automatic", selectionEvents: "ok" }

beforeEach(() => {
  jest.clearAllMocks()
  prefs = {
    "selectionToolbar.disabledApps": ["1Password"],
    "selectionToolbar.translateLocale": "ja",
  }
  readPrefMock.mockImplementation(async (key: string) => prefs[key] ?? null)
  writePrefMock.mockImplementation(async (key: string, value: unknown) => {
    prefs[key] = value
  })
  statusMock.mockResolvedValue(STATUS)
  startMock.mockResolvedValue(RUNNING)
  stopMock.mockResolvedValue(STATUS)
})

async function renderLoaded() {
  render(<SelectionToolbarSettings />)
  await screen.findByRole("status")
  return screen.findByRole("switch", { name: "toggle" })
}

async function choose(combobox: string, option: string) {
  // Radix Select needs a keyboard-driven open in jsdom (no pointer geometry).
  fireEvent.keyDown(screen.getByRole("combobox", { name: combobox }), { key: "Enter" })
  fireEvent.click(await screen.findByRole("option", { name: option }))
}

describe("mode", () => {
  it("starts only after explicit opt-in, with the saved lists", async () => {
    const toggle = await renderLoaded()
    expect(startMock).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith({
        mode: "automatic",
        disabledApps: ["1Password"],
        disabledSites: [],
      })
    )
    expect(prefs["selectionToolbar.mode"]).toBe("automatic")
    expect(await screen.findByText("states.running")).toBeInTheDocument()
  })

  it("comes back in the mode it was switched off from", async () => {
    prefs["selectionToolbar.mode"] = "manual"
    statusMock.mockResolvedValue(RUNNING)
    const toggle = await renderLoaded()
    fireEvent.click(toggle)
    await waitFor(() => expect(prefs["selectionToolbar.mode"]).toBe("off"))
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(expect.objectContaining({ mode: "manual" }))
    )
  })

  it("does not apply an exclusion draft that was never saved", async () => {
    await renderLoaded()
    fireEvent.change(screen.getByLabelText("disabledApps"), { target: { value: "Notes" } })
    expect(screen.getByText("unsaved")).toBeInTheDocument()
    await choose("mode", "modes.manual")
    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith({
        mode: "manual",
        disabledApps: ["1Password"],
        disabledSites: [],
      })
    )
  })

  it("keeps the choice on and shows the toolbar as stopped when it cannot start", async () => {
    startMock.mockRejectedValueOnce("accessibility permission denied")
    const toggle = await renderLoaded()
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("enableFailed", {
        description: "accessibility permission denied",
      })
    )
    expect(prefs["selectionToolbar.mode"]).toBe("automatic")
    expect(toggle).toBeChecked()
    expect(await screen.findByText("states.notRunning")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "startAgain" }))
    expect(await screen.findByText("states.running")).toBeInTheDocument()
  })

  it("keeps the choice off when stopping fails, and shows it is still running", async () => {
    prefs["selectionToolbar.mode"] = "automatic"
    statusMock.mockResolvedValue(RUNNING)
    stopMock.mockRejectedValueOnce(new Error("stop refused"))
    const toggle = await renderLoaded()
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("disableFailed", { description: "stop refused" })
    )
    expect(prefs["selectionToolbar.mode"]).toBe("off")
    expect(toggle).not.toBeChecked()
    expect(await screen.findByText("states.stillRunning")).toBeInTheDocument()
  })

  it("goes back to the saved mode when a new one cannot be saved", async () => {
    const toggle = await renderLoaded()
    writePrefMock.mockRejectedValueOnce(new Error("disk full"))
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("saveFailed", { description: "disk full" })
    )
    expect(toggle).not.toBeChecked()
    expect(startMock).not.toHaveBeenCalled()
  })

  it("shows a toolbar that stopped on its own as not running", async () => {
    prefs["selectionToolbar.mode"] = "manual"
    const toggle = await renderLoaded()
    expect(toggle).toBeChecked()
    expect(screen.getByRole("status")).toHaveTextContent("states.notRunning")
  })

  it("explains an unsupported system instead of offering a switch that fails", async () => {
    statusMock.mockResolvedValue({ ...STATUS, supported: false })
    const toggle = await renderLoaded()
    expect(toggle).toBeDisabled()
    expect(screen.getAllByText("states.unsupported").length).toBeGreaterThan(0)
  })
})

describe("loading", () => {
  it("shows no editable list until the saved one is known", async () => {
    let release!: (value: unknown) => void
    readPrefMock.mockImplementation((key: string) =>
      key === "selectionToolbar.disabledApps"
        ? new Promise((resolve) => (release = resolve))
        : Promise.resolve(null)
    )
    render(<SelectionToolbarSettings />)
    await act(async () => {})
    expect(screen.queryByLabelText("disabledApps")).toBeNull()
    await act(async () => release(["1Password"]))
    expect(screen.getByLabelText("disabledApps")).toHaveValue("1Password")
  })

  it("reports settings that cannot be read and loads them on retry", async () => {
    readPrefMock.mockRejectedValueOnce(new Error("store is locked"))
    render(<SelectionToolbarSettings />)
    expect(await screen.findByText("loadFailed: store is locked")).toBeInTheDocument()
    expect(screen.queryByLabelText("disabledApps")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "retry" }))
    expect(await screen.findByLabelText("disabledApps")).toHaveValue("1Password")
  })

  it("keeps the saved settings usable when the live status cannot be read", async () => {
    statusMock.mockRejectedValueOnce(new Error("bridge is down"))
    render(<SelectionToolbarSettings />)
    expect(await screen.findByText("statusFailed: bridge is down")).toBeInTheDocument()
    expect(await screen.findByRole("switch", { name: "toggle" })).toBeEnabled()
    fireEvent.click(screen.getByRole("button", { name: "retry" }))
    expect(await screen.findByRole("status")).toHaveTextContent("states.off")
    expect(screen.queryByText("statusFailed: bridge is down")).toBeNull()
  })

  it("checks again when the user comes back from the system settings", async () => {
    await renderLoaded()
    statusMock.mockResolvedValue(RUNNING)
    fireEvent.focus(window)
    expect(await screen.findByText("states.stillRunning")).toBeInTheDocument()
  })

  it("ignores saved choices that are no longer offered", async () => {
    prefs["selectionToolbar.translateLocale"] = "eo"
    prefs["selectionToolbar.disabledApps"] = null
    await renderLoaded()
    expect(screen.getByRole("combobox", { name: "translateLanguage" })).toHaveTextContent(
      "languages.en"
    )
    expect(screen.getByLabelText("disabledApps")).toHaveValue("")
  })
})

describe("exclusions", () => {
  it("saves one list without touching the other or its draft", async () => {
    prefs["selectionToolbar.disabledSites"] = ["bank.example"]
    await renderLoaded()
    fireEvent.change(screen.getByLabelText("disabledSites"), { target: { value: "half-typed" } })
    fireEvent.change(screen.getByLabelText("disabledApps"), {
      target: { value: " 1Password\nAuthy\n1Password " },
    })
    fireEvent.click(screen.getByRole("button", { name: "saveDisabledApps" }))
    await waitFor(() =>
      expect(prefs["selectionToolbar.disabledApps"]).toEqual(["1Password", "Authy"])
    )
    expect(prefs["selectionToolbar.disabledSites"]).toEqual(["bank.example"])
    expect(screen.getByLabelText("disabledSites")).toHaveValue("half-typed")
  })

  it("applies a saved list to a running toolbar at once", async () => {
    prefs["selectionToolbar.mode"] = "automatic"
    await renderLoaded()
    fireEvent.change(screen.getByLabelText("disabledApps"), { target: { value: "KeePass" } })
    fireEvent.click(screen.getByRole("button", { name: "saveDisabledApps" }))
    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith({
        mode: "automatic",
        disabledApps: ["KeePass"],
        disabledSites: [],
      })
    )
  })

  it("keeps website lines it cannot use in the box and lists them", async () => {
    await renderLoaded()
    const input = screen.getByLabelText("disabledSites")
    fireEvent.change(input, {
      target: { value: "Example.com\nhttps://a.example:8443\nhttps://docs.example.com/x?t=1" },
    })
    fireEvent.click(screen.getByRole("button", { name: "saveDisabledSites" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("https://a.example:8443")
    expect(prefs["selectionToolbar.disabledSites"]).toEqual(["example.com", "docs.example.com"])
    expect(input).toHaveValue("example.com\ndocs.example.com\nhttps://a.example:8443")
    expect(input).toHaveAttribute("aria-invalid", "true")

    fireEvent.change(input, { target: { value: "example.com" } })
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("keeps the draft and says so when a list cannot be saved", async () => {
    await renderLoaded()
    writePrefMock.mockRejectedValueOnce(new Error("disk full"))
    fireEvent.change(screen.getByLabelText("disabledApps"), { target: { value: "Notes" } })
    fireEvent.click(screen.getByRole("button", { name: "saveDisabledApps" }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("saveFailed", { description: "disk full" })
    )
    expect(screen.getByLabelText("disabledApps")).toHaveValue("Notes")
    expect(screen.getByText("unsaved")).toBeInTheDocument()
  })

  it("excludes the app of the last selection without saving the draft", async () => {
    statusMock.mockResolvedValue({
      ...STATUS,
      lastSource: { app: "Preview", siteAvailable: false },
    })
    await renderLoaded()
    fireEvent.change(screen.getByLabelText("disabledApps"), {
      target: { value: "1Password\nDraft" },
    })
    fireEvent.click(screen.getByRole("button", { name: "excludeApp" }))
    await waitFor(() =>
      expect(prefs["selectionToolbar.disabledApps"]).toEqual(["1Password", "Preview"])
    )
    expect(screen.getByLabelText("disabledApps")).toHaveValue("1Password\nDraft\nPreview")
  })
})

it("saves the translation language and restores it when saving fails", async () => {
  await renderLoaded()
  expect(screen.getByRole("combobox", { name: "translateLanguage" })).toHaveTextContent(
    "languages.ja"
  )
  await choose("translateLanguage", "languages.de")
  await waitFor(() => expect(prefs["selectionToolbar.translateLocale"]).toBe("de"))

  writePrefMock.mockRejectedValueOnce(new Error("disk full"))
  await choose("translateLanguage", "languages.fr")
  await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("saveFailed", expect.anything()))
  expect(screen.getByRole("combobox", { name: "translateLanguage" })).toHaveTextContent(
    "languages.de"
  )
})

it("discloses what Remember does with the selection", async () => {
  await renderLoaded()
  expect(screen.getByText("rememberScopeHint")).toBeInTheDocument()
})
