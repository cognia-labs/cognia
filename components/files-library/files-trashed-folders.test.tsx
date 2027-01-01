/**
 * @jest-environment jsdom
 */
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import {
  createLocalFilesOps,
  type FilesHeldBack,
  type FilesOps,
  type FilesTrashedFolder,
} from "@/lib/files-library/ops"

import { FilesTrashedFolders } from "./files-trashed-folders"

const first: FilesTrashedFolder = {
  id: "f_1",
  name: "Plans",
  path: "Design/Plans",
  trashedAt: Date.UTC(2026, 8, 21, 9, 30),
  trashedBy: "Ada",
  revision: 2,
  contents: { files: 12, folders: 3 },
}
/** Deleted from the same place two days later. */
const second: FilesTrashedFolder = {
  ...first,
  id: "f_2",
  trashedAt: Date.UTC(2026, 8, 23, 9, 30),
  trashedBy: undefined,
  contents: { files: 0, folders: 0 },
}
const actions = {
  restoreFolder: jest.fn(async () => {}),
  purgeFolder: jest.fn(async () => {}),
}
const row = (id: string) => within(screen.getByTestId(`files-trashed-folder-${id}`))

function setup(ops: Partial<FilesOps> = {}, folders = [first, second]) {
  render(
    <FilesTrashedFolders
      folders={folders}
      ops={{ ...createLocalFilesOps(), ...ops }}
      actions={actions}
    />
  )
  return userEvent.setup()
}

beforeEach(() => jest.clearAllMocks())

it("tells two deletions from one place apart: when, by whom, and what went with each", () => {
  setup()
  expect(row("f_1").getByText("Design/Plans")).toBeInTheDocument()
  expect(row("f_1").getByText(/^Deleted Sep 21, 2026.* by Ada$/)).toBeInTheDocument()
  expect(row("f_1").getByText("Holds 12 files and 3 folders")).toBeInTheDocument()
  expect(row("f_2").getByText(/^Deleted Sep 23, 2026[^b]*$/)).toBeInTheDocument()
  expect(row("f_2").getByText("Holds 0 files and 0 folders")).toBeInTheDocument()
})

it("restores from the row, and deletes for good only from the menu and a question that names it", async () => {
  const user = setup()
  await user.click(screen.getByTestId("files-restore-folder-f_2"))
  expect(actions.restoreFolder).toHaveBeenCalledWith(second)
  // Nothing beside Restore deletes anything.
  expect(screen.queryByText("Delete forever…")).toBeNull()

  await user.click(screen.getByTestId("files-trashed-folder-menu-f_1"))
  await user.click(screen.getByTestId("files-purge-folder-f_1"))
  expect(actions.purgeFolder).not.toHaveBeenCalled()
  const facts = screen.getByTestId("files-delete-folder-facts")
  expect(facts).toHaveTextContent("Design/Plans")
  expect(facts).toHaveTextContent(/Deleted Sep 21, 2026.* by Ada/)
  expect(facts).toHaveTextContent("Holds 12 files and 3 folders")
  await user.click(screen.getByTestId("files-delete-folder-confirm"))
  expect(actions.purgeFolder).toHaveBeenCalledWith(first)
})

it("writes nothing when the question is cancelled", async () => {
  const user = setup()
  await user.click(screen.getByTestId("files-trashed-folder-menu-f_1"))
  await user.click(screen.getByTestId("files-purge-folder-f_1"))
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(actions.purgeFolder).not.toHaveBeenCalled()
  expect(screen.queryByTestId("files-delete-folder-dialog")).toBeNull()
})

it("offers on each folder what that folder takes (F04)", async () => {
  const readAccess: FilesHeldBack = { reason: "team-files-read-access", remedy: "none" }
  const maintainer: FilesHeldBack = { reason: "team-files-maintainer", remedy: "none" }
  const user = setup({
    capabilitiesOf: (target) => ({
      ...createLocalFilesOps().capabilities,
      ...("trashedFolder" in target && target.trashedFolder.id === "f_1"
        ? { write: readAccess }
        : {}),
      deleteForever: maintainer,
    }),
  })
  expect(screen.getByTestId("files-restore-folder-f_1")).toBeDisabled()
  expect(screen.getByTestId("files-restore-folder-f_1")).toHaveAttribute(
    "title",
    "You can read this but not change it"
  )
  expect(screen.getByTestId("files-restore-folder-f_2")).toBeEnabled()
  await user.click(screen.getByTestId("files-trashed-folder-menu-f_2"))
  const forever = screen.getByTestId("files-purge-folder-f_2")
  expect(forever).toHaveAttribute("aria-disabled", "true")
  expect(forever).toHaveTextContent("Maintainer")
})

it("draws nothing for a Trash without folders", () => {
  setup({}, [])
  expect(screen.queryByTestId("files-trashed-folders")).toBeNull()
})
