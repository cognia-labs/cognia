import "fake-indexeddb/auto"
import Dexie from "dexie"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { StorageCleanupDialog } from "./storage-cleanup-dialog"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import {
  cleanupCategories,
  getCleanupCategoryAvailability,
  getCleanupTargetKey,
} from "@/lib/storage"
import {
  setActiveRuntimeTargetContext,
  clearActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { loadCompanionConfig } from "@/lib/tauri/transport-companion"
jest.mock("@/lib/tauri/transport-companion", () => ({
  ...jest.requireActual("@/lib/tauri/transport-companion"),
  loadCompanionConfig: jest.fn(() => null),
}))
jest.mock("@/lib/storage", () => {
  const actual = jest.requireActual("@/lib/storage")
  return {
    ...actual,
    getCleanupCategoryAvailability: jest.fn(actual.getCleanupCategoryAvailability),
    getCleanupTargetKey: jest.fn(actual.getCleanupTargetKey),
    cleanupCategories: jest.fn(actual.cleanupCategories),
  }
})
const fixture = createRecreatedDbTestFixture()
beforeAll(async () => {
  Object.assign(
    jest.requireActual("@/i18n/messages/en.json").settings.data,
    jest.requireActual("@/i18n/messages/en/settings/data.json")
  )
  await fixture.initialize()
})
beforeEach(fixture.restore)
afterAll(fixture.dispose)

function renderDialog() {
  const onComplete = jest.fn()
  const utils = render(
    <StorageCleanupDialog formatBytes={(n) => `${n} B`} onCleanupComplete={onComplete} />
  )
  return { ...utils, onComplete }
}

/**
 * Hold the preview at the page of rows it is reading. `reached` resolves once
 * it got there, so a test never releases a read that has not started.
 */
function holdFirstPage() {
  const table = getDb().tables.find((entry) => entry.name === "backupHistory")!
  const limit = table.limit.bind(table)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let arrive!: () => void
  const reached = new Promise<void>((resolve) => {
    arrive = resolve
  })
  const spy = jest.spyOn(table, "limit").mockImplementationOnce((size) => {
    const page = limit(size)
    const toArray = page.toArray.bind(page)
    page.toArray = (() => {
      arrive()
      return Dexie.Promise.resolve(gate).then(() => toArray())
    }) as typeof page.toArray
    return page
  })
  return { release, reached, spy }
}

describe("StorageCleanupDialog", () => {
  it("opens the dialog when the trigger is clicked", () => {
    renderDialog()
    fireEvent.click(screen.getByRole("button", { name: /cleanup/i }))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByText(/nothing you created is removed/i)).toBeInTheDocument()
  })

  it("renders the three cleanup-mode tabs", () => {
    renderDialog()
    fireEvent.click(screen.getByRole("button", { name: /cleanup/i }))
    const dialog = screen.getByRole("dialog")
    expect(within(dialog).getByRole("tab", { name: /quick/i })).toBeInTheDocument()
    expect(within(dialog).getByRole("tab", { name: /custom/i })).toBeInTheDocument()
    expect(within(dialog).getByRole("tab", { name: /deep/i })).toBeInTheDocument()
  })

  it("custom tab swaps in the custom-cleanup description", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: /cleanup/i }))
    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByText(/nothing you created is removed/i)).toBeInTheDocument()
    // userEvent simulates real pointer events that radix Tabs requires.
    await user.click(within(dialog).getByRole("tab", { name: /custom/i }))
    expect(
      await within(dialog).findByText(/preview before anything is removed/i)
    ).toBeInTheDocument()
  })
})

it("keeps phone margins and makes long cleanup panels vertically scrollable", () => {
  renderDialog()
  fireEvent.click(screen.getByRole("button", { name: /cleanup/i }))
  expect(screen.getByRole("dialog")).toHaveClass("max-h-[85vh]", "overflow-y-auto", "sm:max-w-lg")
})

it("previews nothing without a selection, and offers no way around the preview", async () => {
  const db = getDb()
  await db.sessions.put({ id: "keep-session" } as never)
  await db.messages.put({ id: "keep-message", sessionId: "keep-session" } as never)
  const user = userEvent.setup()
  renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  const dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  expect(dialog.queryByRole("button", { name: /^cleanup$/i })).toBeNull()
  expect(dialog.getByRole("button", { name: /^preview$/i })).toBeDisabled()
  expect(await db.sessions.get("keep-session")).toBeDefined()
  expect(await db.messages.get("keep-message")).toBeDefined()
})

it("renders Host-managed categories as inert labelled controls", async () => {
  const actual = jest.requireActual("@/lib/storage").getCleanupCategoryAvailability
  // Presentation contract for a category containing only mirrored sources;
  // cleanup.test.ts separately checks the real source mapping policy.
  jest
    .mocked(getCleanupCategoryAvailability)
    .mockImplementation((category, sources) =>
      category === "session" ? "host-managed" : actual(category, sources)
    )
  try {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
    const dialog = within(screen.getByRole("dialog"))
    await user.click(dialog.getByRole("tab", { name: /custom/i }))
    const conversations = dialog.getByRole("checkbox", { name: /^Conversations/ })
    expect(conversations).toBeDisabled()
    expect(
      within(conversations.parentElement!).getByText("Managed by the Host")
    ).toBeInTheDocument()
    expect(dialog.getByRole("checkbox", { name: /^Backup history$/ })).toBeEnabled()
  } finally {
    jest.mocked(getCleanupCategoryAvailability).mockImplementation(actual)
  }
})

it("labels paired categories with local-only data and keeps their controls enabled", async () => {
  jest
    .mocked(loadCompanionConfig)
    .mockReturnValue({ deviceId: "paired", targetId: "host" } as never)
  try {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
    const dialog = within(screen.getByRole("dialog"))
    await user.click(dialog.getByRole("tab", { name: /custom/i }))
    const sessions = dialog.getByRole("checkbox", { name: /^Conversations/ })
    expect(sessions).toBeEnabled()
    expect(
      within(sessions.parentElement!).getByText(
        "Host data is managed by the Host. Cleanup affects local-only data."
      )
    ).toBeInTheDocument()
    expect(dialog.getByRole("checkbox", { name: /^Backup history$/ })).toBeEnabled()
  } finally {
    jest.mocked(loadCompanionConfig).mockReturnValue(null)
  }
})

it("freezes the selection during preview and confirms its exact categories", async () => {
  const db = getDb()
  await db.backupHistory.put({ id: "preview-history", completedAt: 1 } as never)
  await db.sessions.put({ id: "unselected-session" } as never)
  const { release, reached, spy } = holdFirstPage()
  const user = userEvent.setup()
  renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  const dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  await user.click(dialog.getByRole("checkbox", { name: /^backup history$/i }))
  await user.click(dialog.getByRole("button", { name: /^preview$/i }))
  await reached
  expect(dialog.getByRole("checkbox", { name: /^conversations/i })).toBeDisabled()
  await user.click(dialog.getByRole("checkbox", { name: /^conversations/i }))
  await act(async () => release())
  await user.click(await dialog.findByRole("button", { name: /^confirm cleanup$/i }))
  await dialog.findByText("Cleanup complete!")
  expect(await db.backupHistory.get("preview-history")).toBeUndefined()
  expect(await db.sessions.get("unselected-session")).toBeDefined()
  spy.mockRestore()
})

it("discards a preview response after closing and changing selection", async () => {
  await getDb().backupHistory.put({ id: "still-here", completedAt: 1 } as never)
  const { release, reached, spy } = holdFirstPage()
  const user = userEvent.setup()
  renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  let dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  await user.click(dialog.getByRole("checkbox", { name: /^backup history$/i }))
  await user.click(dialog.getByRole("button", { name: /^preview$/i }))
  await reached
  await user.keyboard("{Escape}")
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  await act(async () => release())
  dialog = within(screen.getByRole("dialog"))
  expect(dialog.queryByRole("button", { name: /^confirm cleanup$/i })).toBeNull()
  expect(dialog.getByRole("tab", { name: /custom/i })).toBeInTheDocument()
  expect(await getDb().backupHistory.get("still-here")).toBeDefined()
  spy.mockRestore()
})

it("deletes only what the preview counted", async () => {
  const db = getDb()
  await db.backupHistory.put({ id: "previewed", completedAt: 1 } as never)
  const user = userEvent.setup()
  renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  const dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  await user.click(dialog.getByRole("checkbox", { name: /^backup history$/i }))
  await user.click(dialog.getByRole("button", { name: /^preview$/i }))
  const confirm = await dialog.findByRole("button", { name: /^confirm cleanup$/i })
  expect(dialog.getByText(/The backup files stay/)).toBeInTheDocument()
  await db.backupHistory.put({ id: "added-later", completedAt: 2 } as never)
  await user.click(confirm)
  await dialog.findByText("Cleanup complete!")
  expect(await db.backupHistory.toCollection().primaryKeys()).toEqual(["added-later"])
})

it("lists the conversations it kept because they changed after the preview", async () => {
  await getDb().backupHistory.put({ id: "previewed", completedAt: 1 } as never)
  // Which conversations are kept is decided, and tested, in lib/storage/cleanup.
  jest.mocked(cleanupCategories).mockResolvedValueOnce({
    deletedItems: 1,
    freedSpace: 0,
    details: [],
    errors: [],
    skippedSessions: [{ id: "changed", title: "Quarterly report" }],
  })
  const user = userEvent.setup()
  const { unmount } = renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  const dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  await user.click(dialog.getByRole("checkbox", { name: /^backup history$/i }))
  await user.click(dialog.getByRole("button", { name: /^preview$/i }))
  await user.click(await dialog.findByRole("button", { name: /^confirm cleanup$/i }))
  const list = await dialog.findByRole("list", { name: "1 conversation was kept" })
  expect(list).toHaveTextContent("Quarterly report")
  activateAccountDatabase("storage-preview", "target-b")
  try {
    act(() => setActiveRuntimeTargetContext("storage-preview", "target-b"))
    expect(dialog.queryByText("Quarterly report")).toBeNull()
  } finally {
    unmount()
    await getDb().delete()
    clearAccountDatabaseSelection()
    clearActiveRuntimeTargetContext()
  }
})

it("does not present a failed preview's counts as deleted rows", async () => {
  const table = getDb().tables.find((entry) => entry.name === "backupHistory")!
  const spy = jest.spyOn(table, "limit").mockImplementationOnce(() => {
    throw new Error("unreadable")
  })
  const user = userEvent.setup()
  renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  const dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  await user.click(dialog.getByRole("checkbox", { name: /^backup history$/i }))
  await user.click(dialog.getByRole("button", { name: /^preview$/i }))
  expect(await dialog.findByRole("alert")).toHaveTextContent("Cleanup could not be completed.")
  expect(dialog.getByText("Deleted items").parentElement).toHaveTextContent("0")
  spy.mockRestore()
})

it("renders a failure after a rejected delete, without a completion message", async () => {
  const db = getDb()
  await db.backupHistory.put({ id: "failed-delete", completedAt: 1 } as never)
  const table = db.tables.find((entry) => entry.name === "backupHistory")!
  const spy = jest.spyOn(table, "bulkDelete").mockRejectedValueOnce(new Error("refused"))
  const user = userEvent.setup()
  renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  const dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  await user.click(dialog.getByRole("checkbox", { name: /^backup history$/i }))
  await user.click(dialog.getByRole("button", { name: /^preview$/i }))
  await user.click(await dialog.findByRole("button", { name: /^confirm cleanup$/i }))
  expect(await dialog.findByRole("alert")).toHaveTextContent("Cleanup could not be completed.")
  expect(dialog.queryByText("Cleanup complete!")).toBeNull()
  expect(await db.backupHistory.get("failed-delete")).toBeDefined()
  spy.mockRestore()
})

it("succeeds with the actual count when previewed rows were removed meanwhile", async () => {
  const db = getDb()
  await db.backupHistory.put({ id: "removed-after-preview", completedAt: 1 } as never)
  const user = userEvent.setup()
  renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  const dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  await user.click(dialog.getByRole("checkbox", { name: /^backup history$/i }))
  await user.click(dialog.getByRole("button", { name: /^preview$/i }))
  await dialog.findByRole("button", { name: /^confirm cleanup$/i })
  await db.backupHistory.delete("removed-after-preview")
  await user.click(dialog.getByRole("button", { name: /^confirm cleanup$/i }))
  expect(await dialog.findByText("Cleanup complete!")).toBeInTheDocument()
  expect(dialog.queryByRole("alert")).toBeNull()
  expect(dialog.getByText("Deleted items").parentElement).toHaveTextContent("0")
})

it("refuses the old Custom confirmation after switching the runtime target", async () => {
  await getDb().backupHistory.put({ id: "target-a-history", completedAt: 1 } as never)
  const user = userEvent.setup()
  const { unmount } = renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  const dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  await user.click(dialog.getByRole("checkbox", { name: /^backup history$/i }))
  await user.click(dialog.getByRole("button", { name: /^preview$/i }))
  const confirm = await dialog.findByRole("button", { name: /^confirm cleanup$/i })
  activateAccountDatabase("storage-preview", "target-b")
  try {
    await getDb().backupHistory.put({ id: "target-b-history", completedAt: 1 } as never)
    act(() => setActiveRuntimeTargetContext("storage-preview", "target-b"))
    await user.click(confirm)
    expect(await getDb().backupHistory.get("target-b-history")).toBeDefined()
    expect(dialog.queryByRole("button", { name: /^confirm cleanup$/i })).toBeNull()
    await user.click(dialog.getByRole("tab", { name: /custom/i }))
    expect(dialog.getByRole("button", { name: /^preview$/i })).toBeDisabled()
  } finally {
    unmount()
    await getDb().delete()
    clearAccountDatabaseSelection()
    clearActiveRuntimeTargetContext()
  }
})

it("requires a fresh Custom preview when the confirmation target is unknown", async () => {
  await getDb().backupHistory.put({ id: "unknown-target-history", completedAt: 1 } as never)
  const user = userEvent.setup()
  const { unmount } = renderDialog()
  await user.click(screen.getByRole("button", { name: /^cleanup$/i }))
  const dialog = within(screen.getByRole("dialog"))
  await user.click(dialog.getByRole("tab", { name: /custom/i }))
  await user.click(dialog.getByRole("checkbox", { name: /^backup history$/i }))
  await user.click(dialog.getByRole("button", { name: /^preview$/i }))
  const confirm = await dialog.findByRole("button", { name: /^confirm cleanup$/i })
  jest.mocked(getCleanupTargetKey).mockReturnValue("")
  try {
    await user.click(confirm)
    expect(await getDb().backupHistory.get("unknown-target-history")).toBeDefined()
    expect(dialog.queryByRole("button", { name: /^confirm cleanup$/i })).toBeNull()
  } finally {
    unmount()
    jest
      .mocked(getCleanupTargetKey)
      .mockImplementation(jest.requireActual("@/lib/storage").getCleanupTargetKey)
  }
})
