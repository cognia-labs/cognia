/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

let mockTemplatesEnabled = true
jest.mock("@/lib/templates/feature-flags", () => ({
  isUnifiedTemplatePlatformEnabled: () => mockTemplatesEnabled,
}))

import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import type { FilesEntry } from "@/lib/files-library/types"
import { useFilesLibraryStore } from "@/stores/files-library"
import { FilesBackendProvider } from "@/hooks/files-library/files-backend"
import { createLocalFilesOps, type FilesCapabilities, type FilesOps } from "@/lib/files-library/ops"
import { createRemoteFilesOps } from "@/lib/files-library/remote/remote-ops"
import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import type { TeamFilesPort } from "@/types/modules/ports/team-files"
import { FilesItemContextMenu, FilesItemMenu } from "./files-item-menu"

/** A team files place's backend: what its first version and this person hold back. */
function teamWrapper(
  capabilities: Partial<FilesCapabilities> = {},
  capabilitiesOf?: FilesOps["capabilitiesOf"]
) {
  const backend = {
    source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
    ops: {
      ...createLocalFilesOps(),
      mode: "team" as const,
      capabilities: {
        createDocuments: { reason: "team-files-documents", remedy: "none" as const },
        share: { reason: "team-files-share", remedy: "none" as const },
        open: "preview" as const,
        workspaceFiles: true as const,
        organize: { reason: "team-files-organize", remedy: "none" as const },
        duplicate: { reason: "team-files-duplicate", remedy: "none" as const },
        ...capabilities,
      },
      ...(capabilitiesOf ? { capabilitiesOf } : {}),
    },
  }
  return function Team({ children }: { children: React.ReactNode }) {
    return <FilesBackendProvider backend={backend}>{children}</FilesBackendProvider>
  }
}

function teamPort(saveHeldBack: ReturnType<TeamFilesPort["saveHeldBack"]> = null): TeamFilesPort {
  return {
    Places: () => null,
    Location: ({ children }) => <>{children}</>,
    SaveDialog: () => null,
    PickInputsDialog: () => null,
    saveHeldBack: () => saveHeldBack,
  }
}

function teamEntry(): FilesEntry {
  return entry({
    key: "team:w1:e1",
    kind: "upload",
    sourceId: "e1",
    title: "plan.md",
    sourceTitle: "plan.md",
    sessionIds: [],
    folderId: "team-folder:w1:Docs",
    team: {
      workspaceId: "w1",
      entryId: "e1",
      path: "Docs/plan.md",
      revision: 3,
      version: { id: "v1", byteLength: 10, sha256: "a".repeat(64), mediaType: "text/markdown" },
    },
  })
}

function pairedWrapper() {
  const backend = {
    source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
    ops: createRemoteFilesOps({ client: {} as never, imageLimit: () => 60, onChanged: () => {} }),
  }
  return function Paired({ children }: { children: React.ReactNode }) {
    return <FilesBackendProvider backend={backend}>{children}</FilesBackendProvider>
  }
}

function entry(overrides: Partial<FilesEntry> = {}): FilesEntry {
  return {
    key: "artifact:a",
    kind: "artifact",
    sourceId: "a",
    title: "Parser",
    sourceTitle: "Parser",
    subtype: "code",
    projectIds: [],
    sessionIds: ["s1"],
    originAlive: true,
    createdAt: 1,
    updatedAt: Date.UTC(2026, 8, 21),
    ownedByFiles: false,
    hidden: false,
    sharedWithMe: false,
    creator: "user",
    searchText: "",
    ...overrides,
  }
}

function actions(): jest.Mocked<FilesActions> {
  return {
    open: jest.fn(async () => {}),
    preview: jest.fn(),
    toggleFavorite: jest.fn(async () => {}),
    setFavorite: jest.fn(async () => {}),
    moveToFolder: jest.fn(async () => {}),
    trash: jest.fn(async () => {}),
    restore: jest.fn(async () => {}),
    deleteForever: jest.fn(async () => {}),
    rename: jest.fn(async () => true),
    duplicate: jest.fn(async () => {}),
    download: jest.fn(async () => {}),
    exportZip: jest.fn(async () => {}),
    useInChat: jest.fn(async () => {}),
    goToConversation: jest.fn(async () => {}),
    upload: jest.fn(async () => {}),
    newCanvasDocument: jest.fn(),
    moveFolder: jest.fn(async () => {}),
    setFolderStyle: jest.fn(async () => {}),
  } as unknown as jest.Mocked<FilesActions>
}

afterEach(() => __resetPortsForTesting())

beforeEach(() => {
  mockTemplatesEnabled = true
  // No team files module unless a test provides one.
  __setPortForTesting("team-files", null)
  useFilesLibraryStore.setState({
    moveTarget: null,
    renameTarget: null,
    deleteForeverTarget: null,
    saveTemplateTarget: null,
  })
})

async function openMenu() {
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "More actions for Parser" }))
  return user
}

it("runs each action for a conversation item", async () => {
  const a = actions()
  const e = entry()
  render(<FilesItemMenu entry={e} title="Parser" actions={a} />)
  let user = await openMenu()
  await user.click(screen.getByRole("menuitem", { name: "Open" }))
  expect(a.open).toHaveBeenCalledWith(e)
  for (const [name, fn] of [
    ["Preview", a.preview],
    ["Use in a conversation", a.useInChat],
    ["Add to favorites", a.toggleFavorite],
    ["Duplicate", a.duplicate],
    ["Download", a.download],
  ] as const) {
    user = await openMenu()
    await user.click(screen.getByRole("menuitem", { name }))
    expect(fn).toHaveBeenCalledWith(e)
  }
  user = await openMenu()
  await user.click(screen.getByRole("menuitem", { name: "Move to Trash" }))
  expect(a.trash).toHaveBeenCalledWith([e])
  user = await openMenu()
  await user.click(screen.getByRole("menuitem", { name: "Move to folder…" }))
  expect(useFilesLibraryStore.getState().moveTarget).toEqual(["artifact:a"])
  user = await openMenu()
  await user.click(screen.getByRole("menuitem", { name: /^Rename…/ }))
  expect(useFilesLibraryStore.getState().renameTarget).toBe("artifact:a")
  await openMenu()
  expect(screen.queryByRole("menuitem", { name: "Take out of folder" })).toBeNull()
  expect(screen.queryByRole("menuitem", { name: "Restore" })).toBeNull()
})

it("opens the share dialog for the item", async () => {
  render(<FilesItemMenu entry={entry()} title="Parser" actions={actions()} />)
  const user = await openMenu()
  const share = screen.getByRole("menuitem", { name: "Share…" })
  expect(share).not.toHaveAttribute("aria-disabled")
  await user.click(share)
  expect(useFilesLibraryStore.getState().shareTarget).toEqual(["artifact:a"])
})

it("offers unfile for a filed favorite", async () => {
  const a = actions()
  const e = entry({ folderId: "root", favoritedAt: 1 })
  render(<FilesItemMenu entry={e} title="Parser" actions={a} />)
  const user = await openMenu()
  expect(screen.getByRole("menuitem", { name: "Remove from favorites" })).toBeInTheDocument()
  await user.click(screen.getByRole("menuitem", { name: "Take out of folder" }))
  expect(a.moveToFolder).toHaveBeenCalledWith([e], null)
})

it("offers only preview, restore and delete forever in the Trash", async () => {
  const a = actions()
  const e = entry({ trashedAt: 5 })
  render(<FilesItemMenu entry={e} title="Parser" actions={a} />)
  let user = await openMenu()
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    "Preview",
    "Restore",
    "Delete forever",
  ])
  await user.click(screen.getByRole("menuitem", { name: "Restore" }))
  expect(a.restore).toHaveBeenCalledWith([e])
  user = await openMenu()
  await user.click(screen.getByRole("menuitem", { name: "Delete forever" }))
  expect(useFilesLibraryStore.getState().deleteForeverTarget).toEqual(["artifact:a"])
})

it("opens the same entries on right-click", async () => {
  const a = actions()
  const e = entry()
  render(
    <FilesItemContextMenu entry={e} actions={a}>
      <div data-testid="target">Parser</div>
    </FilesItemContextMenu>
  )
  fireEvent.contextMenu(screen.getByTestId("target"))
  const items = await screen.findAllByRole("menuitem")
  expect(items.map((item) => item.textContent?.replace(/F2|Coming soon/, ""))).toEqual([
    "Open",
    "Preview",
    "Use in a conversation",
    "Add to favorites",
    "Edit tags…",
    "Move to folder…",
    "Rename…",
    "Duplicate",
    "Save as template…",
    "Download",
    "Share…",
    "Move to Trash",
  ])
  await userEvent.setup().click(screen.getByRole("menuitem", { name: "Use in a conversation" }))
  expect(a.useInChat).toHaveBeenCalledWith(e)
})

it("saves documents as templates, only while the template platform is on", async () => {
  const { unmount } = render(<FilesItemMenu entry={entry()} title="Parser" actions={actions()} />)
  const user = await openMenu()
  await user.click(screen.getByRole("menuitem", { name: "Save as template…" }))
  expect(useFilesLibraryStore.getState().saveTemplateTarget).toBe("artifact:a")
  unmount()

  mockTemplatesEnabled = false
  render(<FilesItemMenu entry={entry()} title="Parser" actions={actions()} />)
  await openMenu()
  expect(screen.queryByRole("menuitem", { name: "Save as template…" })).toBeNull()
})

it("offers no template entry for images and files", async () => {
  render(
    <FilesItemMenu
      entry={entry({ key: "upload:u", kind: "upload", sourceId: "u" })}
      title="Parser"
      actions={actions()}
    />
  )
  await openMenu()
  expect(screen.queryByRole("menuitem", { name: "Save as template…" })).toBeNull()
})

it("keeps Share and Save as template listed but inert on a paired device, saying where to go", async () => {
  useFilesLibraryStore.setState({ shareTarget: null })
  render(<FilesItemMenu entry={entry()} title="Parser" actions={actions()} />, {
    wrapper: pairedWrapper(),
  })
  const user = await openMenu()
  const share = screen.getByRole("menuitem", { name: /^Share…/ })
  expect(share).toHaveAttribute("aria-disabled", "true")
  expect(share).toHaveTextContent("On the desktop")
  const template = screen.getByRole("menuitem", { name: /^Save as template…/ })
  expect(template).toHaveAttribute("aria-disabled", "true")
  await user.click(share)
  expect(useFilesLibraryStore.getState().shareTarget).toBeNull()
  // Everything else still works against the host.
  expect(screen.getByRole("menuitem", { name: "Duplicate" })).not.toHaveAttribute("aria-disabled")
})

it("offers Save to team files on this library's items when the module is active", async () => {
  __setPortForTesting("team-files", teamPort())
  useFilesLibraryStore.setState({ saveToTeamTarget: null })
  render(<FilesItemMenu entry={entry()} title="Parser" actions={actions()} />)
  const user = await openMenu()
  await user.click(screen.getByRole("menuitem", { name: "Save to team files…" }))
  expect(useFilesLibraryStore.getState().saveToTeamTarget).toBe("artifact:a")
})

it("keeps Save to team files listed but inert on a phone, saying where to save", async () => {
  __setPortForTesting("team-files", teamPort({ reason: "team-files-phone", remedy: "desktop" }))
  render(<FilesItemMenu entry={entry()} title="Parser" actions={actions()} />)
  await openMenu()
  const save = screen.getByRole("menuitem", { name: /^Save to team files…/ })
  expect(save).toHaveAttribute("aria-disabled", "true")
  expect(save).toHaveTextContent("On the desktop")
})

it("labels what a team file's first version holds back, and offers no way out of its folder", async () => {
  __setPortForTesting("team-files", teamPort())
  render(<FilesItemMenu entry={teamEntry()} title="Parser" actions={actions()} />, {
    wrapper: teamWrapper(),
  })
  await openMenu()
  const held: [RegExp, string][] = [
    [/^Add to favorites/, "Not for team files yet"],
    [/^Edit tags…/, "Not for team files yet"],
    [/^Duplicate/, "Upload it again under another name"],
    [/^Share…/, "Shared through the workspace"],
  ]
  for (const [name, reason] of held) {
    const item = screen.getByRole("menuitem", { name })
    expect(item).toHaveAttribute("aria-disabled", "true")
    expect(item).toHaveTextContent(reason)
  }
  expect(screen.queryByRole("menuitem", { name: /Remove from folder/ })).toBeNull()
  // It is a team file already: nothing to save there.
  expect(screen.queryByRole("menuitem", { name: /Save to team files/ })).toBeNull()
  // "Use in chat" stages its current version for the next message (S6).
  for (const name of [
    /^Use in a conversation/,
    /^Rename…/,
    /^Move to folder…/,
    /^Move to Trash/,
    /^Download/,
  ]) {
    expect(screen.getByRole("menuitem", { name })).not.toHaveAttribute("aria-disabled")
  }
})

it("keeps every change inert for a Viewer of the workspace", async () => {
  render(<FilesItemMenu entry={teamEntry()} title="Parser" actions={actions()} />, {
    wrapper: teamWrapper({ write: { reason: "team-files-viewer", remedy: "none" } }),
  })
  await openMenu()
  for (const name of [/^Rename…/, /^Move to folder…/, /^Move to Trash/]) {
    const item = screen.getByRole("menuitem", { name })
    expect(item).toHaveAttribute("aria-disabled", "true")
    expect(item).toHaveTextContent("Viewers can only read")
  }
  expect(screen.getByRole("menuitem", { name: /^Download/ })).not.toHaveAttribute("aria-disabled")
})

it("offers what this file takes, not what the place does (F04)", async () => {
  const folderAccess = { reason: "team-files-folder-access", remedy: "none" as const }
  const readOnly = { reason: "team-files-viewer", remedy: "none" as const }
  const capabilitiesOf = jest.fn(() => ({
    ...createLocalFilesOps().capabilities,
    write: true as const,
    relocate: folderAccess,
  }))
  const Team = teamWrapper({ write: readOnly }, capabilitiesOf)
  const file = teamEntry()
  render(
    <Team>
      <FilesItemMenu entry={file} title="plan.md" actions={actions()} />
    </Team>
  )
  await userEvent.setup().click(screen.getByTestId(`files-item-menu-${file.key}`))
  expect(capabilitiesOf).toHaveBeenCalledWith({ entries: [file] })
  expect(screen.getByTestId("files-action-trash")).not.toHaveAttribute("aria-disabled", "true")
  for (const id of ["rename", "move"]) {
    expect(screen.getByTestId(`files-action-${id}`)).toHaveAttribute("aria-disabled", "true")
    expect(screen.getByTestId(`files-action-${id}`)).toHaveTextContent(
      "Needs edit access to its folder"
    )
  }
})
