/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { CONTEXT_MENU_KIT, DROPDOWN_MENU_KIT } from "@/components/shared/menu-kit"
import { SessionRowMenuItems, type SessionRowMenuItemsProps } from "./session-row-menu-items"

const session: ChatSession = {
  id: "s-1",
  title: "Hello",
  kind: "direct",
  createdAt: 0,
  updatedAt: 0,
}

const LOCK = { ticketId: "tk", lockedAt: 1 } as unknown as ChatSession["handoffLock"]

function baseProps(
  overrides: Partial<SessionRowMenuItemsProps> = {}
): Omit<SessionRowMenuItemsProps, "kit" | "surface"> {
  return {
    session,
    selected: false,
    unread: false,
    onRename: jest.fn(),
    assignableFolders: [],
    workspaceTargets: [],
    canMoveWorkspace: false,
    movingWorkspace: false,
    onMoveWorkspace: jest.fn(),
    onHandoff: jest.fn(),
    onDelete: jest.fn(),
    ...overrides,
  }
}

function renderDropdown(overrides: Partial<SessionRowMenuItemsProps> = {}) {
  const props = baseProps(overrides)
  render(
    <DropdownMenu open>
      <DropdownMenuTrigger>open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <SessionRowMenuItems kit={DROPDOWN_MENU_KIT} surface="dropdown" {...props} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
  return props
}

test("offers the core items and names each by surface and row", () => {
  const props = renderDropdown()
  fireEvent.click(screen.getByTestId("session-row-dropdown-rename-s-1"))
  expect(props.onRename).toHaveBeenCalled()
  fireEvent.click(screen.getByTestId("session-row-dropdown-delete-s-1"))
  expect(props.onDelete).toHaveBeenCalled()
  // Optional actions are absent without a handler.
  expect(screen.queryByTestId("session-row-dropdown-pin-s-1")).toBeNull()
  expect(screen.queryByTestId("session-row-dropdown-branch-s-1")).toBeNull()
  expect(screen.queryByTestId("session-row-dropdown-copy-link-s-1")).toBeNull()
  // The CLI / Codex hand-offs only render when the desktop block is supplied.
  expect(screen.queryByTestId("session-row-dropdown-terminal-s-1")).toBeNull()
})

test("flips the read-state item with the row's unread state", () => {
  const onMarkRead = jest.fn()
  const onMarkUnread = jest.fn()
  renderDropdown({ unread: true, onMarkRead, onMarkUnread })
  fireEvent.click(screen.getByTestId("session-row-dropdown-mark-read-s-1"))
  expect(onMarkRead).toHaveBeenCalled()
  expect(screen.queryByTestId("session-row-dropdown-mark-unread-s-1")).toBeNull()
})

test("disables every conversation write on a handed-off row and says why", () => {
  renderDropdown({
    session: { ...session, handoffLock: LOCK },
    onTogglePinned: jest.fn(),
    onArchive: jest.fn(),
    onBranch: jest.fn(),
    onCopyLink: jest.fn(),
    onExportShare: jest.fn(),
    onMarkUnread: jest.fn(),
  })
  expect(screen.getByText("lockedMenuNote")).toBeInTheDocument()
  for (const id of ["rename", "pin", "archive", "branch", "delete"]) {
    expect(screen.getByTestId(`session-row-dropdown-${id}-s-1`)).toHaveAttribute("data-disabled")
  }
  for (const id of ["copy-link", "export", "mark-unread", "handoff"]) {
    expect(screen.getByTestId(`session-row-dropdown-${id}-s-1`)).not.toHaveAttribute(
      "data-disabled"
    )
  }
  expect(screen.getByTestId("session-row-dropdown-handoff-s-1")).toHaveTextContent("handoffStatus")
})

test("offers Continue as project only when the row can take it", () => {
  const onContinueAsProject = jest.fn()
  renderDropdown({ onContinueAsProject })
  fireEvent.click(screen.getByTestId("session-row-dropdown-continue-as-project-s-1"))
  expect(onContinueAsProject).toHaveBeenCalled()
})

test("hides Continue as project without a handler", () => {
  renderDropdown({})
  expect(screen.queryByTestId("session-row-dropdown-continue-as-project-s-1")).toBeNull()
})

test("disables Continue as project on a handed-off row", () => {
  renderDropdown({ session: { ...session, handoffLock: LOCK }, onContinueAsProject: jest.fn() })
  expect(screen.getByTestId("session-row-dropdown-continue-as-project-s-1")).toHaveAttribute(
    "data-disabled"
  )
})

test("switches archive for unarchive on an archived row", () => {
  const onUnarchive = jest.fn()
  renderDropdown({ session: { ...session, archivedAt: 5 }, onArchive: jest.fn(), onUnarchive })
  expect(screen.queryByTestId("session-row-dropdown-archive-s-1")).toBeNull()
  fireEvent.click(screen.getByTestId("session-row-dropdown-unarchive-s-1"))
  expect(onUnarchive).toHaveBeenCalled()
})

test("freezes an archived row's pin, folder and read state", () => {
  renderDropdown({
    session: { ...session, archivedAt: 5, pinned: true, folderId: "f-a" },
    unread: true,
    onTogglePinned: jest.fn(),
    onMarkRead: jest.fn(),
    onMarkUnread: jest.fn(),
    onAssignToFolder: jest.fn(),
    onNewFolder: jest.fn(),
    assignableFolders: [
      { id: "f-a", name: "Alpha", order: 0, createdAt: 0, updatedAt: 0 },
    ] as never,
    onUnarchive: jest.fn(),
  })
  expect(screen.queryByTestId("session-row-dropdown-pin-s-1")).toBeNull()
  expect(screen.queryByTestId("session-row-dropdown-mark-read-s-1")).toBeNull()
  expect(screen.queryByTestId("session-row-dropdown-mark-unread-s-1")).toBeNull()
  expect(screen.queryByTestId("session-row-dropdown-move-folder-s-1")).toBeNull()
  // Everything that does not change where the row lives stays on offer.
  expect(screen.getByTestId("session-row-dropdown-rename-s-1")).toBeInTheDocument()
  expect(screen.getByTestId("session-row-dropdown-unarchive-s-1")).toBeInTheDocument()
})

test("keeps pin, folder and read state on an active row", () => {
  renderDropdown({
    unread: true,
    onTogglePinned: jest.fn(),
    onMarkRead: jest.fn(),
    onAssignToFolder: jest.fn(),
    onNewFolder: jest.fn(),
    onArchive: jest.fn(),
  })
  expect(screen.getByTestId("session-row-dropdown-pin-s-1")).toBeInTheDocument()
  expect(screen.getByTestId("session-row-dropdown-mark-read-s-1")).toBeInTheDocument()
  expect(screen.getByTestId("session-row-dropdown-move-folder-s-1")).toBeInTheDocument()
})

test("prints the archive shortcut on the archive and unarchive items", () => {
  renderDropdown({ onArchive: jest.fn() })
  const archive = screen.getByTestId("session-row-dropdown-archive-s-1")
  expect(archive.textContent).not.toBe("archive")
  expect(archive.textContent?.startsWith("archive")).toBe(true)
})

test("renders the desktop hand-offs with the CLI probe's answer", () => {
  renderDropdown({
    desktop: {
      codexDispatching: false,
      onOpenInCodexApp: jest.fn(),
      cogniaAgentStatus: "missing",
      onOpenInTerminal: jest.fn(),
    },
  })
  const terminal = screen.getByTestId("session-row-dropdown-terminal-s-1")
  expect(terminal).toHaveAttribute("data-disabled")
  expect(terminal).toHaveAttribute("title", "cogniaAgentNotInstalled")
  expect(screen.getByTestId("session-row-dropdown-codex-s-1")).toBeInTheDocument()
  expect(screen.queryByTestId("session-row-dropdown-codex-return-s-1")).toBeNull()
})

test("renders into a context menu with the same items", async () => {
  const onBranch = jest.fn()
  render(
    <ContextMenu>
      <ContextMenuTrigger>
        <div data-testid="target">row</div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <SessionRowMenuItems
          kit={CONTEXT_MENU_KIT}
          surface="context"
          {...baseProps({ onBranch, onCopyLink: jest.fn() })}
        />
      </ContextMenuContent>
    </ContextMenu>
  )
  fireEvent.contextMenu(screen.getByTestId("target"))
  expect(await screen.findByTestId("session-row-context-copy-link-s-1")).toBeInTheDocument()
  // Selecting an item closes the menu, so it is the last thing checked.
  fireEvent.click(screen.getByTestId("session-row-context-branch-s-1"))
  expect(onBranch).toHaveBeenCalled()
})

describe("the pet conversation", () => {
  test("offers Clear conversation in place of Delete", () => {
    const onClearConversation = jest.fn()
    const props = renderDropdown({ onClearConversation })
    expect(screen.queryByTestId("session-row-dropdown-delete-s-1")).toBeNull()
    fireEvent.click(screen.getByTestId("session-row-dropdown-clear-conversation-s-1"))
    expect(onClearConversation).toHaveBeenCalled()
    expect(props.onDelete).not.toHaveBeenCalled()
  })

  test("offers nothing that moves it out of its place", () => {
    renderDropdown({
      session: { ...session, pinned: true },
      onClearConversation: jest.fn(),
      onTogglePinned: jest.fn(),
      onMoveUp: jest.fn(),
      onMoveDown: jest.fn(),
      onMoveToTop: jest.fn(),
      onMoveToBottom: jest.fn(),
      onArchive: jest.fn(),
      onAssignToFolder: jest.fn(),
      onNewFolder: jest.fn(),
      onRename: jest.fn(),
      onBranch: jest.fn(),
    })
    for (const id of [
      "pin",
      "move-up",
      "move-down",
      "move-to-top",
      "move-to-bottom",
      "archive",
      "move-folder",
      "handoff",
    ]) {
      expect(screen.queryByTestId(`session-row-dropdown-${id}-s-1`)).toBeNull()
    }
    // Renaming or branching it leaves it where it is.
    expect(screen.getByTestId("session-row-dropdown-rename-s-1")).toBeInTheDocument()
    expect(screen.getByTestId("session-row-dropdown-branch-s-1")).toBeInTheDocument()
  })

  test("still offers Unarchive, which only puts it back", () => {
    const onUnarchive = jest.fn()
    renderDropdown({
      session: { ...session, archivedAt: 5 },
      onClearConversation: jest.fn(),
      onUnarchive,
    })
    fireEvent.click(screen.getByTestId("session-row-dropdown-unarchive-s-1"))
    expect(onUnarchive).toHaveBeenCalled()
  })

  test("disables Clear conversation on a handed-off row", () => {
    renderDropdown({ session: { ...session, handoffLock: LOCK }, onClearConversation: jest.fn() })
    expect(screen.getByTestId("session-row-dropdown-clear-conversation-s-1")).toHaveAttribute(
      "data-disabled"
    )
  })
})

describe("Move to folder", () => {
  const folderA = { id: "f-a", name: "Alpha", order: 0, createdAt: 0, updatedAt: 0 } as never

  async function openFolderSub() {
    const trigger = screen.getByTestId("session-row-dropdown-move-folder-s-1")
    fireEvent.keyDown(trigger, { key: "ArrowRight" })
    return trigger
  }

  test("offers New folder… even when there is no folder to file into yet", async () => {
    const onNewFolder = jest.fn()
    renderDropdown({ onAssignToFolder: jest.fn(), onNewFolder })
    await openFolderSub()
    fireEvent.click(await screen.findByTestId("session-row-dropdown-folder-new-s-1"))
    expect(onNewFolder).toHaveBeenCalled()
    // Nothing to take the row out of.
    expect(screen.queryByTestId("session-row-dropdown-folder-none-s-1")).toBeNull()
  })

  test("lists existing folders before New folder… and the way out after it", async () => {
    const onAssignToFolder = jest.fn()
    renderDropdown({
      session: { ...session, folderId: "f-a" },
      assignableFolders: [folderA],
      onAssignToFolder,
      onNewFolder: jest.fn(),
    })
    await openFolderSub()
    const current = await screen.findByTestId("session-row-dropdown-folder-f-a-s-1")
    expect(current).toHaveAttribute("aria-current", "true")
    const order = [
      "session-row-dropdown-folder-f-a-s-1",
      "session-row-dropdown-folder-new-s-1",
      "session-row-dropdown-folder-none-s-1",
    ].map((id) => screen.getByTestId(id))
    expect(
      order[0]!.compareDocumentPosition(order[1]!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      order[1]!.compareDocumentPosition(order[2]!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    fireEvent.click(order[2]!)
    expect(onAssignToFolder).toHaveBeenCalledWith(null)
  })

  test("hides the submenu without folders, a folder to leave, or a way to make one", () => {
    renderDropdown({ onAssignToFolder: jest.fn() })
    expect(screen.queryByTestId("session-row-dropdown-move-folder-s-1")).toBeNull()
  })
})

describe("live band items", () => {
  const BAND = { errored: false, snoozed: false }

  test("offers none of them to a row outside the band", () => {
    renderDropdown({ onSnooze: jest.fn(), onUnsnooze: jest.fn(), onMarkHandled: jest.fn() })
    for (const id of ["snooze", "unsnooze", "mark-handled"]) {
      expect(screen.queryByTestId(`session-row-dropdown-${id}-s-1`)).toBeNull()
    }
  })

  test("marks an errored band row handled", () => {
    const onMarkHandled = jest.fn()
    renderDropdown({
      attention: { errored: true, snoozed: false },
      onSnooze: jest.fn(),
      onMarkHandled,
    })
    fireEvent.click(screen.getByTestId("session-row-dropdown-mark-handled-s-1"))
    expect(onMarkHandled).toHaveBeenCalled()
  })

  test("leaves Mark handled off a row that has not failed", () => {
    renderDropdown({ attention: BAND, onSnooze: jest.fn(), onMarkHandled: jest.fn() })
    expect(screen.queryByTestId("session-row-dropdown-mark-handled-s-1")).toBeNull()
    expect(screen.getByTestId("session-row-dropdown-snooze-s-1")).toBeInTheDocument()
  })

  test("snoozes until the picked preset, measured when it is picked", async () => {
    jest.useFakeTimers({ now: new Date(2026, 11, 13, 10, 0) })
    try {
      const onSnooze = jest.fn()
      renderDropdown({ attention: BAND, onSnooze })
      fireEvent.keyDown(screen.getByTestId("session-row-dropdown-snooze-s-1"), {
        key: "ArrowRight",
      })
      const hour = await screen.findByTestId("session-row-dropdown-snooze-hour-s-1")
      expect(screen.getByTestId("session-row-dropdown-snooze-tonight-s-1")).toBeInTheDocument()
      expect(screen.getByTestId("session-row-dropdown-snooze-tomorrow-s-1")).toBeInTheDocument()
      // The menu sat open for ten minutes before the pick.
      jest.setSystemTime(new Date(2026, 11, 13, 10, 10))
      fireEvent.click(hour)
      expect(onSnooze).toHaveBeenCalledWith(new Date(2026, 11, 13, 11, 10).getTime())
    } finally {
      jest.useRealTimers()
    }
  })

  test("drops Tonight when the menu opens late in the day", async () => {
    jest.useFakeTimers({ now: new Date(2026, 11, 13, 19, 30) })
    try {
      renderDropdown({ attention: BAND, onSnooze: jest.fn() })
      fireEvent.keyDown(screen.getByTestId("session-row-dropdown-snooze-s-1"), {
        key: "ArrowRight",
      })
      await screen.findByTestId("session-row-dropdown-snooze-hour-s-1")
      expect(screen.queryByTestId("session-row-dropdown-snooze-tonight-s-1")).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  test("ends a snooze instead of offering another", () => {
    const onUnsnooze = jest.fn()
    renderDropdown({
      attention: { errored: false, snoozed: true },
      onSnooze: jest.fn(),
      onUnsnooze,
    })
    expect(screen.queryByTestId("session-row-dropdown-snooze-s-1")).toBeNull()
    fireEvent.click(screen.getByTestId("session-row-dropdown-unsnooze-s-1"))
    expect(onUnsnooze).toHaveBeenCalled()
  })

  test("offers nothing the device cannot write", () => {
    renderDropdown({ attention: { errored: true, snoozed: false } })
    for (const id of ["snooze", "unsnooze", "mark-handled"]) {
      expect(screen.queryByTestId(`session-row-dropdown-${id}-s-1`)).toBeNull()
    }
  })
})

test("keeps the workspace submenu of a shared conversation, holding only the reason (W08)", async () => {
  renderDropdown({
    workspaceTargets: [{ id: "a", name: "Alpha" }],
    workspaceMoveBlockedReason: "the server decides",
  })
  const trigger = screen.getByTestId("session-row-move-workspace-s-1")
  fireEvent.keyDown(trigger, { key: "ArrowRight" })
  expect(await screen.findByText("the server decides")).toBeInTheDocument()
  expect(screen.queryByText("Alpha")).toBeNull()
})
