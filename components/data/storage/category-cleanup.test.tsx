/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { CategoryCleanupDialog, canCleanCategory, useCategoryCleanup } from "./category-cleanup"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { cleanupCategories } from "@/lib/storage"
import type { CleanupSkippedSession, StorageCategory } from "@/lib/storage"

jest.mock("@/lib/storage", () => {
  const actual = jest.requireActual("@/lib/storage")
  return { ...actual, cleanupCategories: jest.fn(actual.cleanupCategories) }
})
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), info: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))

const fixture = createRecreatedDbTestFixture()
beforeAll(async () => {
  Object.assign(
    jest.requireActual("@/i18n/messages/en.json").settings.data,
    jest.requireActual("@/i18n/messages/en/settings/data.json")
  )
  await fixture.initialize()
})
beforeEach(async () => {
  jest.clearAllMocks()
  await fixture.restore()
})
afterAll(fixture.dispose)

const onCleaned = jest.fn()
function Harness({ category }: { category: StorageCategory }) {
  const cleanup = useCategoryCleanup(onCleaned)
  return (
    <>
      <button type="button" onClick={() => void cleanup.request(category)}>
        clean
      </button>
      <CategoryCleanupDialog cleanup={cleanup} />
    </>
  )
}

const history = (id: string) => getDb().backupHistory.put({ id, completedAt: 1 } as never)

async function openConfirmation() {
  const user = userEvent.setup()
  const { unmount } = render(<Harness category="backupHistory" />)
  await user.click(screen.getByRole("button", { name: "clean" }))
  const dialog = within(await screen.findByRole("alertdialog", { name: "Clear Backup history?" }))
  const confirm = () => user.click(dialog.getByRole("button", { name: "Confirm cleanup" }))
  return { user, dialog, confirm, unmount }
}

it("says what goes and what stays, then deletes exactly the previewed rows", async () => {
  await history("a")
  const { dialog, confirm } = await openConfirmation()
  expect(dialog.getByText(/The backup files stay/)).toBeInTheDocument()
  expect(dialog.getByText(/^1 row \(about .+\) will be deleted/)).toBeInTheDocument()
  await history("added-later")
  await confirm()
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("1 row cleared"))
  expect(await getDb().backupHistory.toCollection().primaryKeys()).toEqual(["added-later"])
  expect(onCleaned).toHaveBeenCalledTimes(1)
})

/** Which conversations are kept is decided, and tested, in lib/storage/cleanup. */
async function confirmKeeping(deletedItems: number, ...kept: CleanupSkippedSession[]) {
  await history("a")
  const opened = await openConfirmation()
  jest.mocked(cleanupCategories).mockResolvedValueOnce({
    deletedItems,
    freedSpace: 0,
    details: [],
    errors: [],
    skippedSessions: kept,
  })
  await opened.confirm()
  return opened
}

it("lists the conversations it kept because they changed after the preview", async () => {
  const { user } = await confirmKeeping(1, { id: "s0", title: "Quarterly report" }, { id: "s1" })
  const report = within(
    await screen.findByRole("alertdialog", { name: "2 conversations were kept" })
  )
  expect(report.getByText(/changed after the preview/)).toBeInTheDocument()
  expect(report.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "Quarterly report",
    "Untitled conversation",
  ])
  expect(toast.success).toHaveBeenCalledWith("1 row cleared")
  expect(onCleaned).toHaveBeenCalledTimes(1)
  await user.click(report.getByRole("button", { name: "Done" }))
  expect(screen.queryByRole("alertdialog")).toBeNull()
})

it("reports no success when every conversation was kept", async () => {
  await confirmKeeping(0, { id: "s0", title: "Quarterly report" })
  await screen.findByRole("alertdialog", { name: "1 conversation was kept" })
  expect(toast.success).not.toHaveBeenCalled()
  expect(toast.error).not.toHaveBeenCalled()
})

it("takes the kept conversations off the screen when the runtime target changes", async () => {
  const { unmount } = await confirmKeeping(0, { id: "s0", title: "Quarterly report" })
  await screen.findByText("Quarterly report")
  activateAccountDatabase("storage-preview", "target-b")
  try {
    act(() => setActiveRuntimeTargetContext("storage-preview", "target-b"))
    await waitFor(() => expect(screen.queryByText("Quarterly report")).toBeNull())
  } finally {
    unmount()
    await getDb().delete()
    clearAccountDatabaseSelection()
    clearActiveRuntimeTargetContext()
  }
})

it("deletes nothing when cancelled", async () => {
  await history("a")
  const { user, dialog } = await openConfirmation()
  await user.click(dialog.getByRole("button", { name: "Cancel" }))
  expect(screen.queryByRole("alertdialog")).toBeNull()
  expect(await getDb().backupHistory.count()).toBe(1)
  expect(onCleaned).not.toHaveBeenCalled()
})

it("does not ask about a category with nothing to delete", async () => {
  render(<Harness category="backupHistory" />)
  await userEvent.setup().click(screen.getByRole("button", { name: "clean" }))
  await waitFor(() => expect(toast.info).toHaveBeenCalledWith("There is nothing to clean up here."))
  expect(screen.queryByRole("alertdialog")).toBeNull()
})

it("ignores a category this device may not clean", async () => {
  expect(canCleanCategory("character")).toBe(false)
  render(<Harness category="character" />)
  await userEvent.setup().click(screen.getByRole("button", { name: "clean" }))
  expect(toast.info).not.toHaveBeenCalled()
  expect(screen.queryByRole("alertdialog")).toBeNull()
})

it("reports a preview that could not be read instead of asking", async () => {
  await history("a")
  const table = getDb().tables.find((entry) => entry.name === "backupHistory")!
  const fail = jest.spyOn(table, "limit").mockImplementationOnce(() => {
    throw new Error("unreadable")
  })
  try {
    render(<Harness category="backupHistory" />)
    await userEvent.setup().click(screen.getByRole("button", { name: "clean" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Cleanup could not be completed."))
    expect(screen.queryByRole("alertdialog")).toBeNull()
  } finally {
    fail.mockRestore()
  }
})

it.each([
  { rows: 1, expected: "error" as const },
  { rows: 501, expected: "warning" as const },
])("does not call a cleanup that failed with $rows rows a success", async ({ rows, expected }) => {
  await getDb().backupHistory.bulkPut(
    Array.from({ length: rows }, (_, i) => ({
      id: String(i).padStart(4, "0"),
      completedAt: 1,
    })) as never
  )
  const { confirm } = await openConfirmation()
  const table = getDb().tables.find((entry) => entry.name === "backupHistory")!
  const remove = table.bulkDelete.bind(table)
  const fail = jest.spyOn(table, "bulkDelete")
  // The first page of 500 goes through; the page that fails is the last one.
  if (rows > 500) fail.mockImplementationOnce(remove as never)
  fail.mockRejectedValueOnce(new Error("locked"))
  try {
    await confirm()
    await waitFor(() => expect(toast[expected]).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    expect(onCleaned).toHaveBeenCalledTimes(1)
  } finally {
    fail.mockRestore()
  }
})

it("drops the question when the runtime target changes under it", async () => {
  await history("target-a")
  const { unmount } = await openConfirmation()
  activateAccountDatabase("storage-preview", "target-b")
  try {
    await history("target-b")
    act(() => setActiveRuntimeTargetContext("storage-preview", "target-b"))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(await getDb().backupHistory.get("target-b")).toBeDefined()
  } finally {
    unmount()
    await getDb().delete()
    clearAccountDatabaseSelection()
    clearActiveRuntimeTargetContext()
  }
})
