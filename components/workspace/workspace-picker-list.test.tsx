/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
}))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))
const isTauriMock = jest.requireMock("@/lib/tauri").isTauri as jest.Mock
jest.mock("@/lib/workspace/host-trust", () => ({
  isHostTrusted: jest.fn(async () => true),
  hostTrustVersion: jest.fn(() => 0),
  hostTrustChangedFolders: jest.fn(),
  onHostTrustChange: jest.fn(() => () => {}),
}))
const openFolderAsWorkspaceMock = jest.fn(async (..._args: unknown[]) => null)
const mockRegister = jest.fn()
jest.mock("@/lib/workspace/host-approved-fs", () => ({
  registerApprovedWorkspaceOnHost: (...args: unknown[]) => mockRegister(...args),
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@/lib/workspace/open-folder", () => ({
  openFolderAsWorkspace: (...a: unknown[]) => openFolderAsWorkspaceMock(...a),
  openPathAsWorkspace: jest.fn(),
}))
const adoptionMock = jest.fn(() => ({ candidates: [] as unknown[] }))
jest.mock("@/hooks/workspace/use-adoption-candidates", () => ({
  useAdoptionCandidates: () => adoptionMock(),
}))
const gateMock = jest.fn(() => ({ available: true, reason: null as string | null }))
jest.mock("@/hooks/workspace/use-workspace-command-gate", () => ({
  useWorkspaceCommandGate: () => gateMock,
}))
const sharedMock = jest.fn(() => [] as unknown[])
jest.mock("@/hooks/collab/use-shared-workspaces", () => ({
  useSharedWorkspaces: () => sharedMock(),
}))
jest.mock("@/components/shell/workspace-folder-picker", () => ({
  WorkspaceFolderPicker: (p: { open: boolean; onSelect: (path: string) => void }) =>
    p.open ? (
      <button data-testid="remote-folder-picker" onClick={() => p.onSelect("/srv/new")} />
    ) : null,
}))
jest.mock("@/components/shell/workspace-manage-dialog", () => ({
  WorkspaceManageDialog: (p: { open: boolean; initialId?: string }) =>
    p.open ? <div data-testid="manage-dialog" data-initial-id={p.initialId ?? ""} /> : null,
}))
jest.mock("@/components/workspace/new-workspace-dialog", () => ({
  NewWorkspaceDialog: (p: { open: boolean }) => (p.open ? <div data-testid="new-dialog" /> : null),
}))
jest.mock("@/components/workspace/adopt-workspaces-dialog", () => ({
  AdoptWorkspacesDialog: (p: { open: boolean }) =>
    p.open ? <div data-testid="adopt-dialog" /> : null,
}))
jest.mock("@/lib/db/projects", () => ({
  getAllProjects: jest.fn(async () => []),
  loadActiveProjectId: jest.fn(async () => null),
  putProject: jest.fn(async () => undefined),
  changeProject: jest.fn(async () => undefined),
  deleteProjectRow: jest.fn(async () => undefined),
  persistActiveProjectId: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectSwitch: jest.fn(),
    dispatchProjectUpdate: jest.fn(async () => undefined),
  }),
}))

import { renderHook } from "@testing-library/react"
import { onWorkspaceDialogRequest } from "@/lib/workspace/workspace-dialog-request"
import {
  useWorkspacePickerDialogs,
  useWorkspacePickerRequests,
  WorkspacePickerList,
} from "./workspace-picker-list"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { useProjectStore } from "@/stores/project/project-store"

/** Mounts the list exactly the way both real callers do. */
function Harness({ onSwitched }: { onSwitched?: () => void } = {}) {
  const { actions, element } = useWorkspacePickerDialogs()
  return (
    <>
      <WorkspacePickerList actions={actions} onSwitched={onSwitched} />
      {element}
    </>
  )
}

function seed(count: number) {
  act(() => {
    useProjectStore.setState({
      projects: Array.from({ length: count }, (_, i) => ({
        id: `p${i}`,
        name: `Workspace ${i}`,
        roots: [{ id: `r${i}`, path: `/repos/w${i}`, isPrimary: true }],
        lastAccessedAt: new Date(2020, 0, i + 1),
        updatedAt: new Date(2020, 0, i + 1),
      })) as never,
      activeProjectId: "p0",
      loaded: true,
    })
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  isTauriMock.mockReturnValue(true)
  gateMock.mockReturnValue({ available: true, reason: null })
  adoptionMock.mockReturnValue({ candidates: [] })
  sharedMock.mockReturnValue([])
  act(() => {
    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  })
})

describe("WorkspacePickerList", () => {
  it("selects supplied workspaces without reading trust or mutating local projects", () => {
    seed(2)
    const localState = useProjectStore.getState()
    const notify = jest.fn()
    const unsubscribe = useProjectStore.subscribe(notify)
    const order: string[] = []
    const onSelect = jest.fn((id: string) => order.push(id))
    render(
      <WorkspacePickerList
        selection={{
          items: [{ id: "team-one", name: "Team One" }],
          activeId: "team-one",
          onSelect,
        }}
        onSwitched={() => order.push("closed")}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "Team One" }))

    expect(onSelect).toHaveBeenCalledWith("team-one")
    expect(order).toEqual(["team-one", "closed"])
    expect(notify).not.toHaveBeenCalled()
    expect(useProjectStore.getState()).toBe(localState)
    expect(jest.requireMock("@/lib/workspace/host-trust").isHostTrusted).not.toHaveBeenCalled()
    expect(screen.queryByText("Workspace 0")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-pin-team-one")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-switcher-new")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-switcher-manage")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-switcher-open-folder")).not.toBeInTheDocument()
    unsubscribe()
  })

  it("searches controlled rows without recent or pinned groups and accepts a refreshed selection", () => {
    const onSelect = jest.fn()
    const items = Array.from({ length: 9 }, (_, i) => ({ id: `team-${i}`, name: `Team ${i}` }))
    const { rerender } = render(
      <WorkspacePickerList selection={{ items, activeId: null, onSelect }} />
    )
    expect(screen.getAllByRole("button")).toHaveLength(9)
    expect(screen.queryByText("recentHeading")).not.toBeInTheDocument()
    expect(screen.queryByText("pinnedHeading")).not.toBeInTheDocument()

    fireEvent.change(screen.getByRole("textbox", { name: "searchPlaceholder" }), {
      target: { value: "Team 7" },
    })
    expect(screen.getByRole("button", { name: "Team 7" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Team 0" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Team 7" }))
    expect(onSelect).toHaveBeenCalledWith("team-7")
    expect(screen.getByRole("textbox", { name: "searchPlaceholder" })).toHaveValue("")

    rerender(<WorkspacePickerList selection={{ items: [], activeId: null, onSelect }} />)
    expect(screen.getByText("empty")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("identifies the current workspace and preserves full long names and paths", () => {
    const name = "An unusually long project name for the title bar"
    const path = "/workspace/a/long/path/that/cannot/fit/on/a/single/picker/row"
    seed(1)
    act(() =>
      useProjectStore.setState({
        projects: [
          {
            ...useProjectStore.getState().projects[0],
            name,
            roots: [{ id: "r0", path, isPrimary: true }],
          },
        ],
      })
    )
    render(<Harness />)
    expect(screen.getByRole("button", { name: new RegExp(`^${name}`) })).toHaveAttribute(
      "aria-current",
      "true"
    )
    expect(screen.getByTitle(name)).toHaveTextContent(name)
    expect(screen.getByTitle(path)).toHaveTextContent(path)
  })

  it("switches the active workspace and tells the container to close", () => {
    seed(2)
    const onSwitched = jest.fn()
    render(<Harness onSwitched={onSwitched} />)

    fireEvent.click(screen.getByTestId("workspace-switch-p1"))

    expect(useProjectStore.getState().activeProjectId).toBe("p1")
    expect(onSwitched).toHaveBeenCalled()
  })

  it("only offers search and Recent once the flat list stops being scannable", () => {
    seed(3)
    const { unmount } = render(<Harness />)
    expect(screen.queryByTestId("workspace-switcher-search")).not.toBeInTheDocument()
    unmount()

    seed(9)
    render(<Harness />)
    expect(screen.getByTestId("workspace-switcher-search")).toBeInTheDocument()
    expect(screen.getByTestId("workspace-switch-recent-p8")).toBeInTheDocument()
  })

  it("hides the adopt entry when there is nothing to adopt", () => {
    // A permanent "Detected folders (0)" row trains the user to ignore the one
    // time it matters, so the count is the whole affordance.
    seed(1)
    render(<Harness />)
    expect(screen.queryByTestId("workspace-switcher-adopt")).not.toBeInTheDocument()

    adoptionMock.mockReturnValue({ candidates: [{ path: "/repos/x" }] })
    render(<Harness />)
    expect(screen.getAllByTestId("workspace-switcher-adopt")[0]).toHaveTextContent("1")
  })

  it("closes the container before opening a dialog", () => {
    // A Drawer unmounts its children, so a dialog opened first would be torn
    // down by the close that follows it.
    seed(1)
    const order: string[] = []
    render(<Harness onSwitched={() => order.push("closed")} />)

    fireEvent.click(screen.getByTestId("workspace-switcher-new"))

    expect(order).toEqual(["closed"])
    expect(screen.getByTestId("new-dialog")).toBeInTheDocument()
  })

  it("uses the native dialog on the desktop and the host browser on a companion", () => {
    seed(1)
    const { unmount } = render(<Harness />)
    fireEvent.click(screen.getByTestId("workspace-switcher-open-folder"))
    expect(openFolderAsWorkspaceMock).toHaveBeenCalled()
    expect(screen.queryByTestId("remote-folder-picker")).not.toBeInTheDocument()
    unmount()

    isTauriMock.mockReturnValue(false)
    render(<Harness />)
    fireEvent.click(screen.getByTestId("workspace-switcher-open-folder"))
    expect(screen.getByTestId("remote-folder-picker")).toBeInTheDocument()
    expect(openFolderAsWorkspaceMock).toHaveBeenCalledTimes(1)
  })

  it("drops the open-folder entry only when neither route exists", () => {
    seed(1)
    isTauriMock.mockReturnValue(false)
    gateMock.mockReturnValue({ available: false, reason: "unsupported" })
    render(<Harness />)

    expect(screen.queryByTestId("workspace-switcher-open-folder")).not.toBeInTheDocument()
  })
})

/** F30: an invitee holds a seat in a workspace with no folder on this device. */
describe("WorkspacePickerList — shared with you", () => {
  const shared = (id: string, name: string, state = "active") => ({
    orgId: "org_a",
    id,
    name,
    state,
    updatedAt: 1,
    fetchedAt: 1,
  })

  it("lists shared workspaces under their own heading, each opening the shared view", () => {
    seed(1)
    sharedMock.mockReturnValue([shared("ws-v", "Venus"), shared("ws-old", "Old", "archived")])
    const onSwitched = jest.fn()
    render(<Harness onSwitched={onSwitched} />)

    const heading = screen.getByTestId("workspace-shared-heading")
    expect(heading).toHaveTextContent("sharedHeading")
    const row = screen.getByTestId("workspace-shared-ws-v")
    expect(row).toHaveAttribute("href", "/workspace/shared?org=org_a&id=ws-v")
    expect(row).toHaveTextContent("sharedHint")
    expect(screen.queryByTestId("workspace-shared-state-ws-v")).not.toBeInTheDocument()
    expect(screen.getByTestId("workspace-shared-state-ws-old")).toHaveTextContent(
      "sharedState.archived"
    )

    fireEvent.click(row)
    expect(onSwitched).toHaveBeenCalled()
    // Opening one changes no local workspace.
    expect(useProjectStore.getState().activeProjectId).toBe("p0")
  })

  it("shows no matches in a shared-only directory", () => {
    seed(0)
    sharedMock.mockReturnValue(Array.from({ length: 20 }, (_, i) => shared("s" + i, "Shared " + i)))
    render(<Harness />)
    fireEvent.change(screen.getByTestId("workspace-switcher-search"), {
      target: { value: "missing" },
    })
    expect(screen.getByText("noMatches")).toBeVisible()
  })

  it("shows the shared group instead of the empty line when nothing is local", () => {
    sharedMock.mockReturnValue([shared("ws-v", "Venus")])
    render(<Harness />)
    expect(screen.queryByText("empty")).not.toBeInTheDocument()
    expect(screen.getByTestId("workspace-shared-ws-v")).toBeInTheDocument()
  })

  it("keeps search available for shared rows and when a filtered list shrinks", () => {
    seed(1)
    sharedMock.mockReturnValue(Array.from({ length: 100 }, (_, i) => shared("s" + i, "Space " + i)))
    const view = render(<Harness />)
    fireEvent.change(screen.getByTestId("workspace-switcher-search"), {
      target: { value: "Space 99" },
    })
    expect(screen.getByTestId("workspace-shared-s99")).toBeInTheDocument()
    sharedMock.mockReturnValue([])
    view.rerender(<Harness />)
    fireEvent.change(screen.getByTestId("workspace-switcher-search"), { target: { value: "" } })
    expect(screen.getByText("Workspace 0")).toBeInTheDocument()
  })

  it("searches shared rows with the local ones, and says no match only when neither has one", () => {
    seed(9)
    sharedMock.mockReturnValue([shared("ws-v", "Venus")])
    render(<Harness />)
    const search = screen.getByTestId("workspace-switcher-search")

    fireEvent.change(search, { target: { value: "venus" } })
    expect(screen.getByTestId("workspace-shared-ws-v")).toBeInTheDocument()
    expect(screen.queryByText("noMatches")).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: "nothing like it" } })
    expect(screen.queryByTestId("workspace-shared-ws-v")).not.toBeInTheDocument()
    expect(screen.getByText("noMatches")).toBeInTheDocument()
  })

  it("never adds shared rows to a list whose rows its caller supplied", () => {
    sharedMock.mockReturnValue([shared("ws-v", "Venus")])
    render(
      <WorkspacePickerList
        selection={{
          items: [{ id: "team-one", name: "Team One" }],
          activeId: null,
          onSelect: jest.fn(),
        }}
      />
    )
    expect(screen.queryByTestId("workspace-shared-heading")).not.toBeInTheDocument()
  })
})

describe("useWorkspacePickerRequests", () => {
  /**
   * A switcher's actions are requests to the shell's one dialog host. Each
   * switcher used to mount all four dialogs itself, three of them at once on
   * the desktop.
   */
  it("asks the shell's host to open each editor, naming the workspace to manage", () => {
    const seen: unknown[] = []
    const stop = onWorkspaceDialogRequest((detail) => seen.push(detail))
    const { result } = renderHook(() => useWorkspacePickerRequests())

    result.current.newWorkspace()
    result.current.adopt()
    result.current.openFolder()
    result.current.manage()
    result.current.manage("p3")
    stop()

    expect(seen).toEqual([
      { kind: "newWorkspace" },
      { kind: "adopt" },
      { kind: "openFolder" },
      { kind: "manage" },
      { kind: "manage", workspaceId: "p3" },
    ])
    expect(screen.queryByTestId("manage-dialog")).not.toBeInTheDocument()
  })

  it("says a folder cannot be opened only when neither route exists", () => {
    isTauriMock.mockReturnValue(false)
    gateMock.mockReturnValue({ available: false, reason: "unsupported" })
    expect(renderHook(() => useWorkspacePickerRequests()).result.current.canOpenFolder).toBe(false)
  })
})

describe("useWorkspacePickerDialogs", () => {
  function ManageHarness({ target }: { target?: string }) {
    const { actions, element } = useWorkspacePickerDialogs()
    return (
      <>
        <button type="button" onClick={() => actions.manage(target)}>
          manage
        </button>
        {element}
      </>
    )
  }

  it("opens the manager on the workspace it was asked for", () => {
    render(<ManageHarness target="p1" />)
    fireEvent.click(screen.getByRole("button", { name: "manage" }))
    expect(screen.getByTestId("manage-dialog")).toHaveAttribute("data-initial-id", "p1")
  })

  it("leaves the choice to the manager when no workspace is named", () => {
    render(<ManageHarness />)
    fireEvent.click(screen.getByRole("button", { name: "manage" }))
    expect(screen.getByTestId("manage-dialog")).toHaveAttribute("data-initial-id", "")
  })

  it("hides the local-only pin button on a paired client (F13)", async () => {
    const { setRuntimeSnapshot, __resetRuntimeSnapshotForTesting } =
      await import("@/lib/runtime/runtime-snapshot-store")
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    try {
      render(
        <WorkspacePickerList
          actions={{
            manage: () => {},
            newWorkspace: () => {},
            adopt: async () => {},
            openFolder: async () => {},
            canOpenFolder: false,
          }}
        />
      )
      expect(screen.queryByTestId("workspace-pin-p1")).toBeNull()
    } finally {
      __resetRuntimeSnapshotForTesting()
    }
  })
})

it("renders a restricted root without waiting for a slow sibling", async () => {
  const { isHostTrusted } = jest.requireMock("@/lib/workspace/host-trust")
  seed(2)
  isHostTrusted.mockResolvedValueOnce(false).mockReturnValueOnce(new Promise(() => {}))
  await act(async () => {
    render(<Harness />)
  })
  expect(screen.getByLabelText("untrustedHint")).toBeVisible()
})

it("only rechecks paths inside the changed trust root", async () => {
  const { isHostTrusted, hostTrustVersion, onHostTrustChange, hostTrustChangedFolders } =
    jest.requireMock("@/lib/workspace/host-trust")
  seed(3)
  const trusted = async (path: string, observe: (status: { canonical: string }) => void) => {
    await Promise.resolve()
    observe({ canonical: path })
    return true
  }
  isHostTrusted
    .mockImplementationOnce(trusted)
    .mockImplementationOnce(trusted)
    .mockImplementationOnce(trusted)
  await act(async () => {
    render(<Harness />)
  })
  hostTrustChangedFolders.mockReturnValueOnce(["/repos/w1"])
  hostTrustVersion.mockReturnValue(3)
  await act(async () => {
    onHostTrustChange.mock.calls.at(-1)[0]()
  })
  expect(isHostTrusted).toHaveBeenCalledTimes(4)
  expect(isHostTrusted.mock.calls.at(-1)[0]).toBe("/repos/w1")
  hostTrustVersion.mockReturnValue(0)
})

it("reuses unchanged roots on pin and reloads after a Host trust change", async () => {
  const { isHostTrusted, hostTrustVersion, onHostTrustChange } = jest.requireMock(
    "@/lib/workspace/host-trust"
  )
  seed(40)
  await act(async () => {
    render(<Harness />)
  })
  expect(isHostTrusted).toHaveBeenCalledTimes(40)
  await act(async () => {
    useProjectStore.getState().updateProject("p2", { pinned: true })
  })
  expect(isHostTrusted).toHaveBeenCalledTimes(40)
  await act(async () => {
    useProjectStore
      .getState()
      .updateProject("p2", { roots: [{ id: "r2", path: "/repos/changed", isPrimary: true }] })
  })
  expect(isHostTrusted).toHaveBeenCalledTimes(41)
  hostTrustVersion.mockReturnValue(1)
  await act(async () => {
    onHostTrustChange.mock.calls.at(-1)[0]()
  })
  expect(isHostTrusted).toHaveBeenCalledTimes(81)
})

describe("WorkspacePickerList — paired client (F13)", () => {
  afterEach(() => {
    __resetRuntimeSnapshotForTesting()
  })

  it("registers a paired directory with the Host and reports a declined registration", async () => {
    seed(1)
    isTauriMock.mockReturnValue(false)
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    mockRegister.mockResolvedValue(null)
    render(<Harness />)
    fireEvent.click(screen.getByTestId("workspace-switcher-open-folder"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("remote-folder-picker"))
    })
    expect(mockRegister).toHaveBeenCalledWith("/srv/new", "")
    expect(jest.requireMock("sonner").toast.error).toHaveBeenCalledWith("openFailed")
  })

  it("hides local-only open-folder, new-workspace, adopt and pin actions on a paired client", () => {
    seed(2)
    gateMock.mockReturnValue({ available: false, reason: "unsupported" })
    adoptionMock.mockReturnValue({ candidates: [{ path: "/srv/unclaimed" }] })
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    render(<Harness />)

    expect(screen.queryByTestId("workspace-switcher-open-folder")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-switcher-new")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-switcher-adopt")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-pin-p0")).not.toBeInTheDocument()
    expect(screen.getByTestId("workspace-switcher-manage")).toBeInTheDocument()
  })
})

describe("WorkspacePickerList — many workspaces", () => {
  const rowHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!

  beforeEach(() => {
    // jsdom lays nothing out: give the scroller and each row a height.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.slot === "scroll-area-viewport" ? 320 : 0
      },
    })
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => 54,
    })
  })
  afterEach(() => {
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", rowHeight)
  })

  const mounted = () => screen.getAllByText(/^Workspace \d+$/).length

  it("mounts only the rows in view, and search still reaches the rest", () => {
    seed(400)
    render(<Harness />)
    expect(mounted()).toBeLessThan(40)

    fireEvent.change(screen.getByTestId("workspace-switcher-search"), {
      target: { value: "Workspace 399" },
    })
    expect(screen.getByText("Workspace 399")).toBeInTheDocument()
  })

  it("mounts every row of a list short enough to need no window", () => {
    seed(20)
    render(<Harness />)
    expect(mounted()).toBeGreaterThanOrEqual(20)
  })
})
