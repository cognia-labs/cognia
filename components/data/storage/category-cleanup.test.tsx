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
import type { StorageCategory } from "@/lib/storage"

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
