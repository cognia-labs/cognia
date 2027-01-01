/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { Table, TableBody } from "@/components/ui/table"
import type { LibraryFolder } from "@/lib/db/files-library-types"
import { useFilesLibraryStore } from "@/stores/files-library"
import { FilesFolderRow, FilesFolderTile } from "./files-folder-item"

const NOW = Date.UTC(2026, 8, 21, 12)
const folder: LibraryFolder = {
  id: "lbf_a",
  name: "Specs",
  parentFolderId: "root",
  createdAt: 1,
  updatedAt: NOW - 3 * 60 * 60 * 1000,
  color: "green",
}
const actions = { setFolderStyle: jest.fn() }

beforeEach(() =>
  useFilesLibraryStore.setState({
    section: { kind: "folder", folderId: "root" },
    expandedFolderIds: [],
  })
)

it("a tile opens the folder and counts its items", async () => {
  render(<FilesFolderTile folder={folder} itemCount={2} actions={actions} now={NOW} />)
  const tile = screen.getByRole("button", { name: "Open folder Specs" })
  expect(tile).toHaveTextContent("2 items")
  await userEvent.setup().click(tile)
  expect(useFilesLibraryStore.getState()).toMatchObject({
    section: { kind: "folder", folderId: "lbf_a" },
    expandedFolderIds: ["lbf_a"],
  })
})

it("a tile opens with the keyboard and has the folder menu", async () => {
  render(<FilesFolderTile folder={folder} itemCount={0} actions={actions} now={NOW} />)
  fireEvent.keyDown(screen.getByRole("button", { name: "Open folder Specs" }), { key: "Enter" })
  expect(useFilesLibraryStore.getState().section).toEqual({ kind: "folder", folderId: "lbf_a" })
  await userEvent.setup().click(screen.getByRole("button", { name: "Folder actions for Specs" }))
  expect(screen.getByRole("menuitem", { name: "Delete folder" })).toBeInTheDocument()
  expect(useFilesLibraryStore.getState().section).toEqual({ kind: "folder", folderId: "lbf_a" })
})

it("a row spans the list columns and opens the folder", () => {
  render(
    <Table>
      <TableBody>
        <FilesFolderRow folder={folder} itemCount={1} actions={actions} now={NOW} />
      </TableBody>
    </Table>
  )
  const row = screen.getByRole("row", { name: "Open folder Specs" })
  expect(row).toHaveTextContent("1 item")
  expect(row).toHaveTextContent("3h ago")
  expect(row).toHaveTextContent("Folder")
  fireEvent.click(row)
  expect(useFilesLibraryStore.getState().section).toEqual({ kind: "folder", folderId: "lbf_a" })
})

describe("team folders (ADR-0262 S5)", () => {
  const teamFolder: LibraryFolder = {
    id: "team-folder:ws_a:Docs",
    name: "Docs",
    parentFolderId: "team-folder:ws_a:",
    createdAt: 1,
    updatedAt: NOW,
  }

  it("opens a team folder as its team place, without an item count", async () => {
    render(<FilesFolderTile folder={teamFolder} itemCount={0} actions={actions} now={NOW} />)
    const tile = screen.getByRole("button", { name: "Open folder Docs" })
    expect(tile).not.toHaveTextContent("items")
    await userEvent.setup().click(tile)
    expect(useFilesLibraryStore.getState().section).toEqual({
      kind: "team",
      workspaceId: "ws_a",
      path: "Docs",
    })
  })

  it("says where a folder that a search found is, and goes into it out of the search (F07)", async () => {
    useFilesLibraryStore.setState({ search: "docs" })
    const found = { ...teamFolder, id: "team-folder:ws_a:Sales%2FDocs" }
    render(
      <FilesFolderTile
        folder={found}
        itemCount={0}
        actions={actions}
        now={NOW}
        location="Sales"
        restricted
      />
    )
    const tile = screen.getByRole("button", { name: "Open folder Docs" })
    expect(tile).toHaveTextContent("Sales")
    expect(tile).toHaveTextContent("Restricted")
    await userEvent.setup().click(tile)
    expect(useFilesLibraryStore.getState()).toMatchObject({
      section: { kind: "team", workspaceId: "ws_a", path: "Sales/Docs" },
      search: "",
    })
  })

  it("draws no change time in a list row: a team folder has none of its own", () => {
    render(
      <Table>
        <TableBody>
          <FilesFolderRow
            folder={{ ...teamFolder, updatedAt: 0 }}
            itemCount={0}
            actions={actions}
            now={NOW}
          />
        </TableBody>
      </Table>
    )
    const row = screen.getByRole("row", { name: "Open folder Docs" })
    expect(row).not.toHaveTextContent("ago")
    expect(row).toHaveTextContent("Folder")
  })
})
