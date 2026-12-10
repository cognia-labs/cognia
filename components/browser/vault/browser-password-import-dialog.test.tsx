import { getNativeSelect, selectOption } from "@/lib/testing/select-option"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import en from "@/i18n/messages/en.json"

jest.mock("@tauri-apps/plugin-dialog", () => ({ open: jest.fn(), save: jest.fn() }))
jest.mock("@/lib/browser/passwords", () => ({
  ...jest.requireActual("@/lib/browser/passwords"),
  listPasswordSources: jest.fn(),
  importPasswordsFromBrowser: jest.fn(),
  importPasswordsFromCsv: jest.fn(),
  previewPasswordsFromBrowser: jest.fn(),
  previewPasswordsFromCsv: jest.fn(),
  commitPasswordImport: jest.fn(),
  undoPasswordImport: jest.fn(),
}))

import { open as openDialog } from "@tauri-apps/plugin-dialog"
import {
  commitPasswordImport,
  importPasswordsFromBrowser,
  importPasswordsFromCsv,
  listPasswordSources,
  previewPasswordsFromBrowser,
  previewPasswordsFromCsv,
  undoPasswordImport,
  type PasswordSource,
} from "@/lib/browser/passwords"

import { BrowserPasswordImportDialog } from "./browser-password-import-dialog"

const copy = en.browserVault.passwords.import

const SOURCES: PasswordSource[] = [
  {
    browser: "arc",
    label: "Arc",
    kind: "chromium",
    profiles: [],
    supported: false,
    reason: "not_installed",
  },
  {
    browser: "chrome",
    label: "Google Chrome",
    kind: "chromium",
    profiles: [
      { id: "Default", name: "Person 1" },
      { id: "Profile 1", name: "Work" },
    ],
    supported: true,
    reason: null,
  },
  {
    browser: "firefox",
    label: "Firefox",
    kind: "firefox",
    profiles: [{ id: "abc.default", name: "default-release" }],
    supported: true,
    reason: null,
  },
]

function renderDialog() {
  const onImported = jest.fn()
  render(<BrowserPasswordImportDialog open onOpenChange={jest.fn()} onImported={onImported} />)
  return { onImported }
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(listPasswordSources as jest.Mock).mockResolvedValue(SOURCES)
})

it("picks the first usable browser, labels unavailable ones, and imports", async () => {
  const user = userEvent.setup()
  ;(importPasswordsFromBrowser as jest.Mock).mockResolvedValue({
    imported: 5,
    updated: 1,
    skipped: 2,
    skippedAppBound: 2,
    errors: [],
  })
  const { onImported } = renderDialog()
  const source = await screen.findByRole("combobox", { name: copy.source })
  expect(source).toHaveValue("chrome")
  expect(screen.getByRole("option", { hidden: true, name: "Arc (Not installed)" })).toBeDisabled()
  const profile = screen.getByRole("combobox", { name: copy.profile })
  expect(profile).toHaveValue("Default")
  await selectOption(profile, "Profile 1")
  await user.click(screen.getByRole("button", { name: copy.run }))
  await waitFor(() =>
    expect(importPasswordsFromBrowser).toHaveBeenCalledWith("chrome", "Profile 1", "keep_existing")
  )
  const result = await screen.findByTestId("password-import-result")
  expect(result).toHaveTextContent("Imported 5, updated 1, skipped 2.")
  expect(result).toHaveTextContent(/App-Bound Encryption/)
  expect(onImported).toHaveBeenCalled()
})

it("explains a Firefox primary password and counts other row errors", async () => {
  const user = userEvent.setup()
  ;(importPasswordsFromBrowser as jest.Mock).mockResolvedValue({
    imported: 0,
    updated: 0,
    skipped: 0,
    skippedAppBound: 0,
    errors: ["primary_password_set", "row 3: bad url"],
  })
  renderDialog()
  await selectOption(await screen.findByRole("combobox", { name: copy.source }), "firefox")
  expect(screen.getByRole("combobox", { name: copy.profile })).toHaveValue("abc.default")
  await user.click(screen.getByRole("button", { name: copy.run }))
  const result = await screen.findByTestId("password-import-result")
  expect(result).toHaveTextContent(copy.primaryPasswordSet)
  expect(result).toHaveTextContent(/^.*1 row/)
  expect(importPasswordsFromBrowser).toHaveBeenCalledWith("firefox", "abc.default", "keep_existing")
})

it("says when no browser has passwords", async () => {
  ;(listPasswordSources as jest.Mock).mockResolvedValue([SOURCES[0]])
  renderDialog()
  expect(await screen.findByText(copy.noSources)).toBeInTheDocument()
})

it("reports a failed source listing and a failed import", async () => {
  const user = userEvent.setup()
  ;(listPasswordSources as jest.Mock).mockRejectedValueOnce(new Error("x"))
  const { unmount } = render(
    <BrowserPasswordImportDialog open onOpenChange={jest.fn()} onImported={jest.fn()} />
  )
  expect(await screen.findByText(en.browserVault.common.failed)).toBeInTheDocument()
  unmount()

  ;(importPasswordsFromBrowser as jest.Mock).mockRejectedValue(new Error("keychain"))
  const { onImported } = renderDialog()
  await user.click(await screen.findByRole("button", { name: copy.run }))
  expect(await screen.findByRole("alert")).toHaveTextContent(copy.failed)
  expect(onImported).not.toHaveBeenCalled()
})

it("imports a CSV file with the chosen format, or auto-detects", async () => {
  const user = userEvent.setup()
  ;(openDialog as jest.Mock)
    .mockResolvedValueOnce("/tmp/bw.csv")
    .mockResolvedValueOnce("/tmp/any.csv")
  ;(importPasswordsFromCsv as jest.Mock).mockResolvedValue({
    imported: 3,
    updated: 0,
    skipped: 0,
    skippedAppBound: 0,
    errors: [],
  })
  const { onImported } = renderDialog()
  await user.click(screen.getByRole("tab", { name: copy.csvTab }))
  const format = await screen.findByRole("combobox", { name: copy.format })
  expect(within(getNativeSelect(format)).getAllByRole("option", { hidden: true })).toHaveLength(8)
  await selectOption(format, "bitwarden")
  await user.click(screen.getByRole("button", { name: copy.chooseFile }))
  await waitFor(() =>
    expect(importPasswordsFromCsv).toHaveBeenCalledWith("/tmp/bw.csv", "bitwarden", "keep_existing")
  )
  expect(openDialog).toHaveBeenCalledWith(
    expect.objectContaining({
      directory: false,
      filters: [expect.objectContaining({ extensions: ["csv"] })],
    })
  )
  expect(await screen.findByTestId("password-import-result")).toHaveTextContent("Imported 3")
  expect(onImported).toHaveBeenCalledTimes(1)

  await selectOption(format, "auto")
  await user.click(screen.getByRole("button", { name: copy.chooseFile }))
  await waitFor(() =>
    expect(importPasswordsFromCsv).toHaveBeenLastCalledWith(
      "/tmp/any.csv",
      undefined,
      "keep_existing"
    )
  )
})

it("does nothing when the CSV picker is cancelled", async () => {
  const user = userEvent.setup()
  ;(openDialog as jest.Mock).mockResolvedValue(null)
  renderDialog()
  await user.click(screen.getByRole("tab", { name: copy.csvTab }))
  await user.click(await screen.findByRole("button", { name: copy.chooseFile }))
  await waitFor(() => expect(openDialog).toHaveBeenCalled())
  expect(importPasswordsFromCsv).not.toHaveBeenCalled()
  expect(screen.queryByRole("alert")).toBeNull()
})

it("shows conflict-kept, write-failed counts and CSV plaintext cleanup guidance (F6)", async () => {
  const user = userEvent.setup()
  ;(openDialog as jest.Mock).mockResolvedValueOnce("/tmp/export.csv")
  ;(importPasswordsFromCsv as jest.Mock).mockResolvedValueOnce({
    imported: 1,
    updated: 0,
    skipped: 1,
    conflictsSkipped: 1,
    failed: 2,
    skippedAppBound: 0,
    errors: [],
  })
  renderDialog()
  await user.click(screen.getByRole("tab", { name: copy.csvTab }))
  expect(screen.getByRole("note")).toHaveTextContent(/plain text/i)
  await user.click(screen.getByRole("button", { name: copy.chooseFile }))
  const result = await screen.findByTestId("password-import-result")
  expect(result).toHaveTextContent(/1 existing password.*kept unchanged/i)
  expect(result).toHaveTextContent(/2 passwords could not be written/i)
  expect(screen.getByText(/delete the plain-text csv/i)).toBeInTheDocument()
})

it("supports previewing conflicts, toggling per-item overwrite, committing, and undoing newly imported entries (F6)", async () => {
  const user = userEvent.setup()
  ;(previewPasswordsFromBrowser as jest.Mock).mockResolvedValueOnce({
    previewId: "pv-99",
    entries: [
      {
        index: 0,
        origin: "https://keep.example",
        realm: null,
        username: "alice",
        status: "conflict",
      },
      {
        index: 1,
        origin: "https://over.example",
        realm: null,
        username: "bob",
        status: "conflict",
      },
      { index: 2, origin: "https://new.example", realm: null, username: "carol", status: "new" },
    ],
    skipped: 0,
    skippedAppBound: 0,
    errors: [],
  })
  ;(commitPasswordImport as jest.Mock).mockResolvedValueOnce({
    imported: 1,
    updated: 1,
    skipped: 1,
    conflictsSkipped: 1,
    failed: 0,
    skippedAppBound: 0,
    batchId: "batch-42",
    errors: [],
  })
  ;(undoPasswordImport as jest.Mock).mockResolvedValueOnce({ removed: 1 })

  const { onImported } = renderDialog()
  await user.click(await screen.findByTestId("password-import-preview-browser"))
  expect(await screen.findByTestId("password-import-preview")).toBeInTheDocument()
  await user.click(screen.getByTestId("password-preview-overwrite-1"))
  await user.click(screen.getByTestId("password-import-commit"))

  await waitFor(() =>
    expect(commitPasswordImport).toHaveBeenCalledWith({
      previewId: "pv-99",
      conflictPolicy: "keep_existing",
      overwriteIndices: [1],
    })
  )
  expect(onImported).toHaveBeenCalledTimes(1)

  await user.click(await screen.findByTestId("password-import-undo"))
  await waitFor(() => expect(undoPasswordImport).toHaveBeenCalledWith("batch-42"))
  expect(await screen.findByTestId("password-import-undone")).toBeInTheDocument()
  expect(onImported).toHaveBeenCalledTimes(2)
})

it("supports CSV preview, per-item conflict toggle, commit, and undo with plaintext cleanup hint (F6)", async () => {
  const user = userEvent.setup()
  ;(openDialog as jest.Mock).mockResolvedValueOnce("/tmp/preview.csv")
  ;(previewPasswordsFromCsv as jest.Mock).mockResolvedValueOnce({
    previewId: "csv-pv-1",
    entries: [
      {
        index: 0,
        origin: "https://csv.example",
        realm: null,
        username: "alice",
        status: "conflict",
      },
      { index: 1, origin: "https://new.example", realm: null, username: "bob", status: "new" },
    ],
    skipped: 0,
    skippedAppBound: 0,
    errors: [],
  })
  ;(commitPasswordImport as jest.Mock).mockResolvedValueOnce({
    imported: 1,
    updated: 1,
    skipped: 0,
    conflictsSkipped: 0,
    failed: 0,
    skippedAppBound: 0,
    batchId: "csv-batch-7",
    errors: [],
  })
  ;(undoPasswordImport as jest.Mock).mockResolvedValueOnce({ removed: 1 })

  const { onImported } = renderDialog()
  await user.click(screen.getByRole("tab", { name: copy.csvTab }))
  await user.click(await screen.findByTestId("password-import-preview-csv"))
  expect(previewPasswordsFromCsv).toHaveBeenCalledWith("/tmp/preview.csv", undefined)
  expect(await screen.findByTestId("password-import-preview")).toBeInTheDocument()
  await user.click(screen.getByTestId("password-preview-overwrite-0"))
  await user.click(screen.getByTestId("password-import-commit"))

  await waitFor(() =>
    expect(commitPasswordImport).toHaveBeenCalledWith({
      previewId: "csv-pv-1",
      conflictPolicy: "keep_existing",
      overwriteIndices: [0],
    })
  )
  expect(screen.getByText(/delete the plain-text csv/i)).toBeInTheDocument()
  await user.click(await screen.findByTestId("password-import-undo"))
  await waitFor(() => expect(undoPasswordImport).toHaveBeenCalledWith("csv-batch-7"))
  expect(onImported).toHaveBeenCalledTimes(2)
})

it("surfaces OS user-presence errors on CSV import and preview instead of generic failure (F7)", async () => {
  const user = userEvent.setup()
  ;(openDialog as jest.Mock)
    .mockResolvedValueOnce("/tmp/one.csv")
    .mockResolvedValueOnce("/tmp/two.csv")
  ;(importPasswordsFromCsv as jest.Mock).mockRejectedValueOnce(new Error("user_presence_cancelled"))
  ;(previewPasswordsFromCsv as jest.Mock).mockRejectedValueOnce(new Error("user_presence_denied"))

  renderDialog()
  await user.click(screen.getByRole("tab", { name: copy.csvTab }))
  await user.click(await screen.findByRole("button", { name: copy.chooseFile }))
  expect(await screen.findByRole("alert")).toHaveTextContent(en.browserVault.presence.cancelled)

  await user.click(screen.getByTestId("password-import-preview-csv"))
  expect(await screen.findByRole("alert")).toHaveTextContent(en.browserVault.presence.denied)
})

it("resets Undo state across consecutive import batches in the same dialog (F6)", async () => {
  const user = userEvent.setup()
  ;(importPasswordsFromBrowser as jest.Mock)
    .mockResolvedValueOnce({
      imported: 2,
      updated: 0,
      skipped: 0,
      skippedAppBound: 0,
      batchId: "batch-1",
      errors: [],
    })
    .mockResolvedValueOnce({
      imported: 1,
      updated: 0,
      skipped: 0,
      skippedAppBound: 0,
      batchId: "batch-2",
      errors: [],
    })
  ;(undoPasswordImport as jest.Mock)
    .mockResolvedValueOnce({ removed: 2 })
    .mockResolvedValueOnce({ removed: 1 })

  renderDialog()
  await user.click(await screen.findByRole("button", { name: copy.run }))
  await user.click(await screen.findByTestId("password-import-undo"))
  expect(await screen.findByTestId("password-import-undone")).toBeInTheDocument()

  // Running a second import batch must show a fresh Undo button bound to batch-2.
  await user.click(screen.getByRole("button", { name: copy.run }))
  const secondUndo = await screen.findByTestId("password-import-undo")
  expect(screen.queryByTestId("password-import-undone")).not.toBeInTheDocument()
  await user.click(secondUndo)
  await waitFor(() => expect(undoPasswordImport).toHaveBeenLastCalledWith("batch-2"))
})

it("clears browser import preview and error when switching profile or browser", async () => {
  const user = userEvent.setup()
  ;(previewPasswordsFromBrowser as jest.Mock)
    .mockResolvedValueOnce({
      previewId: "pv-chrome-default",
      entries: [
        {
          index: 0,
          origin: "https://a.example",
          realm: null,
          username: "alice",
          status: "conflict",
        },
      ],
      skipped: 0,
      skippedAppBound: 0,
      errors: [],
    })
    .mockResolvedValueOnce({
      previewId: "pv-chrome-profile-1",
      entries: [
        {
          index: 0,
          origin: "https://b.example",
          realm: null,
          username: "bob",
          status: "conflict",
        },
      ],
      skipped: 0,
      skippedAppBound: 0,
      errors: [],
    })
  ;(commitPasswordImport as jest.Mock).mockRejectedValueOnce(new Error("commit_failed"))

  renderDialog()
  await user.click(await screen.findByTestId("password-import-preview-browser"))
  expect(await screen.findByTestId("password-import-preview")).toBeInTheDocument()

  // Trigger a commit error while the preview is open to verify error state clears too.
  await user.click(screen.getByTestId("password-import-commit"))
  expect(await screen.findByRole("alert")).toHaveTextContent(copy.failed)

  // Switching profile must clear the stale preview and error so pv-chrome-default cannot be committed.
  await selectOption(screen.getByRole("combobox", { name: copy.profile }), "Profile 1")
  expect(screen.queryByTestId("password-import-preview")).not.toBeInTheDocument()
  expect(screen.queryByTestId("password-import-commit")).not.toBeInTheDocument()
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()

  // Open a new preview on Profile 1, then switch browser; stale preview must also clear.
  await user.click(screen.getByTestId("password-import-preview-browser"))
  expect(await screen.findByTestId("password-import-preview")).toBeInTheDocument()
  await selectOption(screen.getByRole("combobox", { name: copy.source }), "firefox")
  expect(screen.queryByTestId("password-import-preview")).not.toBeInTheDocument()
  expect(screen.queryByTestId("password-import-commit")).not.toBeInTheDocument()
  expect(commitPasswordImport).toHaveBeenCalledTimes(1)
})

it("resyncs browser preview conflict checkboxes and commit overwriteIndices when conflictPolicy changes", async () => {
  const user = userEvent.setup()
  const previewEntries = [
    {
      index: 0,
      origin: "https://one.example",
      realm: null,
      username: "alice",
      status: "conflict",
    },
    {
      index: 1,
      origin: "https://two.example",
      realm: null,
      username: "bob",
      status: "conflict",
    },
    { index: 2, origin: "https://three.example", realm: null, username: "carol", status: "new" },
  ]
  ;(previewPasswordsFromBrowser as jest.Mock)
    .mockResolvedValueOnce({
      previewId: "pv-policy-over",
      entries: previewEntries,
      skipped: 0,
      skippedAppBound: 0,
      errors: [],
    })
    .mockResolvedValueOnce({
      previewId: "pv-policy-keep",
      entries: previewEntries,
      skipped: 0,
      skippedAppBound: 0,
      errors: [],
    })
  ;(commitPasswordImport as jest.Mock)
    .mockResolvedValueOnce({
      imported: 1,
      updated: 2,
      skipped: 0,
      conflictsSkipped: 0,
      failed: 0,
      skippedAppBound: 0,
      batchId: "batch-policy-over",
      errors: [],
    })
    .mockResolvedValueOnce({
      imported: 1,
      updated: 0,
      skipped: 2,
      conflictsSkipped: 2,
      failed: 0,
      skippedAppBound: 0,
      batchId: "batch-policy-keep",
      errors: [],
    })

  renderDialog()
  await user.click(await screen.findByTestId("password-import-preview-browser"))
  expect(await screen.findByTestId("password-import-preview")).toBeInTheDocument()

  const policySelect = screen.getByRole("combobox", { name: copy.conflictPolicy })
  expect(screen.getByTestId("password-preview-overwrite-0")).not.toBeChecked()
  expect(screen.getByTestId("password-preview-overwrite-1")).not.toBeChecked()

  // Switching keep_existing -> overwrite while previewing checks all conflicts and commits them.
  await selectOption(policySelect, "overwrite")
  expect(screen.getByTestId("password-preview-overwrite-0")).toBeChecked()
  expect(screen.getByTestId("password-preview-overwrite-1")).toBeChecked()

  await user.click(screen.getByTestId("password-import-commit"))
  await waitFor(() =>
    expect(commitPasswordImport).toHaveBeenNthCalledWith(1, {
      previewId: "pv-policy-over",
      conflictPolicy: "keep_existing",
      overwriteIndices: [0, 1],
    })
  )

  // Switching overwrite -> keep_existing while previewing unchecks all conflicts and commits [].
  await user.click(screen.getByTestId("password-import-preview-browser"))
  expect(await screen.findByTestId("password-import-preview")).toBeInTheDocument()
  expect(screen.getByTestId("password-preview-overwrite-0")).toBeChecked()
  expect(screen.getByTestId("password-preview-overwrite-1")).toBeChecked()

  await selectOption(policySelect, "keep_existing")
  expect(screen.getByTestId("password-preview-overwrite-0")).not.toBeChecked()
  expect(screen.getByTestId("password-preview-overwrite-1")).not.toBeChecked()

  await user.click(screen.getByTestId("password-import-commit"))
  await waitFor(() =>
    expect(commitPasswordImport).toHaveBeenNthCalledWith(2, {
      previewId: "pv-policy-keep",
      conflictPolicy: "keep_existing",
      overwriteIndices: [],
    })
  )
})

it("clears CSV preview when format changes and resyncs conflict checkboxes when conflictPolicy changes", async () => {
  const user = userEvent.setup()
  ;(openDialog as jest.Mock)
    .mockResolvedValueOnce("/tmp/first.csv")
    .mockResolvedValueOnce("/tmp/second.csv")
  ;(previewPasswordsFromCsv as jest.Mock)
    .mockResolvedValueOnce({
      previewId: "csv-pv-auto",
      entries: [
        {
          index: 0,
          origin: "https://csv-a.example",
          realm: null,
          username: "alice",
          status: "conflict",
        },
      ],
      skipped: 0,
      skippedAppBound: 0,
      errors: [],
    })
    .mockResolvedValueOnce({
      previewId: "csv-pv-bw",
      entries: [
        {
          index: 0,
          origin: "https://csv-1.example",
          realm: null,
          username: "alice",
          status: "conflict",
        },
        { index: 1, origin: "https://csv-2.example", realm: null, username: "bob", status: "new" },
        {
          index: 2,
          origin: "https://csv-3.example",
          realm: null,
          username: "carol",
          status: "conflict",
        },
      ],
      skipped: 0,
      skippedAppBound: 0,
      errors: [],
    })
  ;(commitPasswordImport as jest.Mock)
    .mockRejectedValueOnce(new Error("csv_commit_failed"))
    .mockResolvedValueOnce({
      imported: 1,
      updated: 2,
      skipped: 0,
      conflictsSkipped: 0,
      failed: 0,
      skippedAppBound: 0,
      batchId: "csv-batch-policy",
      errors: [],
    })

  renderDialog()
  await user.click(screen.getByRole("tab", { name: copy.csvTab }))
  await user.click(await screen.findByTestId("password-import-preview-csv"))
  expect(await screen.findByTestId("password-import-preview")).toBeInTheDocument()

  // Trigger a commit error while the CSV preview is open, then change format.
  await user.click(screen.getByTestId("password-import-commit"))
  expect(await screen.findByRole("alert")).toHaveTextContent(copy.failed)

  const formatSelect = screen.getByRole("combobox", { name: copy.format })
  await selectOption(formatSelect, "bitwarden")
  expect(screen.queryByTestId("password-import-preview")).not.toBeInTheDocument()
  expect(screen.queryByTestId("password-import-commit")).not.toBeInTheDocument()
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()

  // Preview again under bitwarden format and toggle conflictPolicy while preview is open.
  await user.click(screen.getByTestId("password-import-preview-csv"))
  expect(previewPasswordsFromCsv).toHaveBeenLastCalledWith("/tmp/second.csv", "bitwarden")
  expect(await screen.findByTestId("password-import-preview")).toBeInTheDocument()

  const box0 = screen.getByTestId("password-preview-overwrite-0")
  const box2 = screen.getByTestId("password-preview-overwrite-2")
  const policySelect = screen.getByRole("combobox", { name: copy.conflictPolicy })

  expect(box0).not.toBeChecked()
  expect(box2).not.toBeChecked()

  await selectOption(policySelect, "overwrite")
  expect(box0).toBeChecked()
  expect(box2).toBeChecked()

  await selectOption(policySelect, "keep_existing")
  expect(box0).not.toBeChecked()
  expect(box2).not.toBeChecked()

  await selectOption(policySelect, "overwrite")
  expect(box0).toBeChecked()
  expect(box2).toBeChecked()

  await user.click(screen.getByTestId("password-import-commit"))
  await waitFor(() =>
    expect(commitPasswordImport).toHaveBeenLastCalledWith({
      previewId: "csv-pv-bw",
      conflictPolicy: "keep_existing",
      overwriteIndices: [0, 2],
    })
  )
  expect(await screen.findByTestId("password-import-result")).toBeInTheDocument()

  // Changing format also clears a previous import result.
  await selectOption(formatSelect, "chrome")
  expect(screen.queryByTestId("password-import-result")).not.toBeInTheDocument()
})
