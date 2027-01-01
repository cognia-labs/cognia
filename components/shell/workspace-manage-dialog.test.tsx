/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn() }))

// The server folder picker windows its rows; jsdom has no layout, so the real
// virtualizer would render none. Render them all.
jest.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({
    count,
    getItemKey,
  }: {
    count: number
    getItemKey: (i: number) => string
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey(index),
        start: index * 34,
        size: 34,
        end: (index + 1) * 34,
        lane: 0,
      })),
    getTotalSize: () => count * 34,
    scrollToIndex: jest.fn(),
  }),
}))

/**
 * "Browse server" walks the paired host, so the button is gated on that host
 * publishing `fs_list_workspace_dir`. The gate reads a runtime snapshot the
 * suite has no reason to assemble, so it is driven directly. Default: paired
 * and able, which is what every pre-existing web case here assumes.
 */
const browseAvailable = { value: true }
jest.mock("@/hooks/workspace/use-workspace-command-gate", () => ({
  useWorkspaceCommandGate: () => () =>
    browseAvailable.value
      ? { available: true, reason: null }
      : { available: false, reason: "pair a desktop first" },
}))

jest.mock("@/lib/file/host-file-commands", () => ({
  defaultExportDir: jest.fn(),
}))

jest.mock("@/lib/files/workspace-fs", () => ({
  listWorkspaceDir: jest.fn(),
  // The picker asks the host which roots it will even admit to before it lists
  // anything. Absent from this mock, every web case died on "not a function"
  // inside the picker rather than on anything this suite is about.
  listWorkspaceRoots: jest.fn(async () => []),
}))

const openDialogMock = jest.fn()
jest.mock("@tauri-apps/plugin-dialog", () => ({ open: (...a: unknown[]) => openDialogMock(...a) }))

const isTrustedMock = jest.fn(() => new Promise<boolean>(() => {}))
const trustMock = jest.fn(async () => undefined)
const revokeMock = jest.fn(async () => undefined)
jest.mock("@/lib/workspace/host-trust", () => ({
  isHostTrusted: (...a: unknown[]) => isTrustedMock(...(a as [])),
}))
jest.mock("@/lib/workspace/trust-actions", () => ({
  trustWorkspaceRoot: (...a: unknown[]) => trustMock(...(a as [])),
  revokeWorkspaceRoot: (...a: unknown[]) => revokeMock(...(a as [])),
}))

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}))

jest.mock("@cognia/logging", () => {
  // Modules in the import graph derive child loggers at load time, so the whole
  // logger contract is kept and only the output is silenced.
  const actual = jest.requireActual("@cognia/logging")
  const logger = (): Record<string, unknown> => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: () => logger(),
  })
  return {
    ...actual,
    loggers: Object.fromEntries(Object.keys(actual.loggers).map((name) => [name, logger()])),
    createLogger: logger,
  }
})

// Keep the store off Dexie — persistence is exercised in the store's own tests.
// The removal's account guard is the real one.
jest.mock("@/lib/db/projects", () => ({
  captureProjectRemovalScope: jest.requireActual("@/lib/db/projects").captureProjectRemovalScope,
  WorkspaceChangedDuringRemovalError:
    jest.requireActual("@/lib/db/projects").WorkspaceChangedDuringRemovalError,
  getAllProjects: jest.fn(async () => []),
  loadActiveProjectId: jest.fn(async () => null),
  putProject: jest.fn(async () => undefined),
  changeProject: jest.fn(),
  deleteProjectRow: jest.fn(async () => undefined),
  persistActiveProjectId: jest.fn(async () => undefined),
  claimProjectRemovalLease: jest.fn(
    async (_id: string, build: (row: unknown) => unknown, row: object) => (build(row), row)
  ),
  advanceProjectRemoval: jest.fn(async (row: unknown) => row),
  assertProjectRemovalCurrent: jest.fn(async () => undefined),
  releaseProjectRemoval: jest.fn(async () => undefined),
}))

// Port release is a native operation. Its ordering and failure propagation
// are covered in the project store tests.
jest.mock("@/lib/task-workspace/execution-port-lease", () => ({
  releaseProjectPortLeases: jest.fn(async () => undefined),
}))

jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectCreate: jest.fn(async () => undefined),
    dispatchProjectUpdate: jest.fn(async () => undefined),
    dispatchProjectDelete: jest.fn(async () => undefined),
    dispatchProjectSwitch: jest.fn(),
    dispatchKnowledgeFileAdd: jest.fn(async () => undefined),
    dispatchKnowledgeFileRemove: jest.fn(),
    dispatchSessionLinked: jest.fn(),
    dispatchSessionUnlinked: jest.fn(),
  }),
}))

// The removal's data steps are pinned in `lib/db/project-scope.test.ts` and
// the store's own suite; here only what the dialog does with them.
const mockDefaultProject = {
  id: "project-default",
  name: "Default",
  roots: [],
  knowledgeBase: [],
  sessionIds: [],
  sessionCount: 0,
  messageCount: 0,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  lastAccessedAt: new Date(0),
}
const mockCountContents = jest.fn()
jest.mock("@/lib/db/project-scope", () => ({
  WorkspaceAppsUnconfirmedError: class extends Error {},
  countWorkspaceContents: (...a: unknown[]) => mockCountContents(...a),
  ensureDefaultProject: jest.fn(async () => mockDefaultProject),
  detachProjectContents: jest.fn(async (_id: string, settle: () => Promise<void>) => {
    await settle()
    return mockDefaultProject
  }),
  deleteProjectCascade: jest.fn(
    async (
      _id: string,
      _confirmed: unknown,
      _uninstall: unknown,
      settle: (owed: string[]) => Promise<void>
    ) => {
      await settle([])
      return { residue: [] }
    }
  ),
  assertWorkspaceAppsConfirmed: jest.fn(async () => undefined),
  retryProjectCleanup: jest.fn(async () => []),
}))
const planSchedulesMock = jest.fn(async (..._a: unknown[]): Promise<unknown[]> => [])
const applySchedulesMock = jest.fn(async (..._a: unknown[]): Promise<unknown[]> => [])
// A paired client queues the manager's writes for its Host (F13); `null` is
// "this device is its own Host".
const enqueueHostIntentMock = jest.fn(async (_input: unknown): Promise<unknown> => null)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (input: unknown) => enqueueHostIntentMock(input),
}))

jest.mock("@/lib/workspace/rebind-workspace-schedules", () => ({
  sameSchedulePlan: jest.requireActual("@/lib/workspace/rebind-workspace-schedules")
    .sameSchedulePlan,
  planWorkspaceScheduleRebind: ({ id }: { id: string }, ...a: unknown[]) =>
    planSchedulesMock(id, ...a),
  previewWorkspaceSchedules: async ({ id }: { id: string }, ids: string[]) => ({
    detach: await planSchedulesMock(id, "detach", ids),
    "delete-data": await planSchedulesMock(id, "delete-data", ids),
  }),
  applyWorkspaceScheduleRebind: (...a: unknown[]) => applySchedulesMock(...a),
}))

// The removal guard asks which of the workspace's conversations are running.
const listWorkspaceSessionsMock = jest.fn(
  async (_projectId: string) => [] as { id: string; projectId?: string }[]
)
jest.mock("@/lib/db/sessions", () => ({
  listWorkspaceSessions: (projectId: string) => listWorkspaceSessionsMock(projectId),
}))
// The tracker's own guard is pinned in `lib/db/issue-projects.test.ts`; here
// only what the dialog does with its refusal.
const assertIssueRunsMock = jest.fn(async (_projectId: string) => undefined)
jest.mock("@/lib/db/issue-projects", () => ({
  assertNoActiveIssueRunsInWorkspace: (projectId: string) => assertIssueRunsMock(projectId),
}))
const hasActiveSessionMock = jest.fn((_sessionId: string) => false)
jest.mock("@/lib/execution/broker", () => ({
  getExecutionBroker: () => ({
    hasActiveSession: (sessionId: string) => hasActiveSessionMock(sessionId),
  }),
}))

// The knowledge section has its own suite and pulls in the retrieval ingest
// runtime; a marker stands in, as for the coordination section below.
jest.mock("@/components/shell/workspace-knowledge-section", () => ({
  WorkspaceKnowledgeSection: ({ project }: { project: { id: string } }) => (
    <section data-testid="workspace-knowledge-stub">{project.id}</section>
  ),
}))

// Which links it revokes, and how it reports them, is the option's own suite's.
const revokeLinksMock = jest.fn()
jest.mock("@/components/share/revoke-share-links-option", () => ({
  RevokeShareLinksOption: () => null,
  useRevokeShareLinksAfterDelete: () => revokeLinksMock,
}))

// The installed-apps notice and its port are pinned in their own suite.
const installedAppsRef: { current: { installId: string; displayName: string }[] } = {
  current: [],
}
const appQueries: unknown[] = []
const uninstallAppsMock = jest.fn(async (_installs: unknown[]) => undefined)
jest.mock("@/components/artifacts/installed-apps-deletion", () => ({
  InstalledAppsDeletionNotice: ({ installs }: { installs: { displayName: string }[] }) =>
    installs.length ? <p>{`uninstalls ${installs.map((i) => i.displayName).join(", ")}`}</p> : null,
  useInstalledAppsPreview: (query: unknown) => {
    appQueries.push(query)
    return query ? installedAppsRef.current : []
  },
  useUninstallAppsBeforeDeletion: () => uninstallAppsMock,
}))

// The coordination section writes through to three stores and has its own
// suite; a marker stands in so these cases only check where it mounts.
jest.mock("@/components/project-coordinator/workspace-coordination-section", () => ({
  WorkspaceCoordinationSection: ({ project }: { project: { id: string } }) => (
    <section data-testid="workspace-coordination-stub">{project.id}</section>
  ),
}))

// The agent list is a Dexie live query with its own suite; a plain input
// stands in so these cases drive the value the dialog saves.
jest.mock("@/components/shell/workspace-default-agent-field", () => ({
  WorkspaceDefaultAgentField: ({
    value,
    onChange,
  }: {
    value: string
    onChange: (next: string) => void
  }) => (
    <input
      aria-label="defaultAgentLabel"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}))

import { WorkspaceManageDialog } from "./workspace-manage-dialog"
import { useProjectStore } from "@/stores/project/project-store"
import { IssueRunActiveError } from "@/lib/db/issue-runs"
const originalDeleteProject = useProjectStore.getState().deleteProject

const isTauriMock = (jest.requireMock("@/lib/tauri") as { isTauri: jest.Mock }).isTauri
const defaultExportDirMock = (
  jest.requireMock("@/lib/file/host-file-commands") as { defaultExportDir: jest.Mock }
).defaultExportDir
const listWorkspaceDirMock = (
  jest.requireMock("@/lib/files/workspace-fs") as { listWorkspaceDir: jest.Mock }
).listWorkspaceDir
const { putProject: putProjectMock, changeProject: changeProjectMock } = jest.requireMock(
  "@/lib/db/projects"
) as { putProject: jest.Mock; changeProject: jest.Mock }
/** The stored row, which here is whatever the store last showed. */
const changeStoredRow = async (id: string, change: (row: unknown) => unknown) =>
  change(useProjectStore.getState().projects.find((p) => p.id === id))

beforeEach(() => {
  isTauriMock.mockReturnValue(true)
  defaultExportDirMock.mockReset()
  listWorkspaceDirMock.mockReset()
  openDialogMock.mockReset()
  toastSuccess.mockReset()
  toastError.mockReset()
  listWorkspaceSessionsMock.mockReset().mockResolvedValue([])
  assertIssueRunsMock.mockReset().mockResolvedValue(undefined)
  hasActiveSessionMock.mockReset().mockReturnValue(false)
  mockCountContents.mockReset().mockResolvedValue({
    conversations: 0,
    artifacts: 0,
    canvases: 0,
    knowledgeFiles: 0,
    issues: 0,
  })
  planSchedulesMock.mockReset().mockResolvedValue([])
  applySchedulesMock.mockReset().mockResolvedValue([])
  putProjectMock.mockReset().mockResolvedValue(undefined)
  changeProjectMock.mockReset().mockImplementation(changeStoredRow)
  enqueueHostIntentMock.mockReset().mockResolvedValue(null)
  act(() => {
    // Loaded, as the app's boot initializer leaves it: saves report success
    // only once the (mocked) row write answers.
    useProjectStore.setState({
      projects: [],
      activeProjectId: null,
      loaded: true,
      deleteProject: originalDeleteProject,
    })
  })
})

function renderDialog(props: { initialId?: string; onOpenChange?: (open: boolean) => void } = {}) {
  return render(
    <WorkspaceManageDialog
      open
      onOpenChange={props.onOpenChange ?? jest.fn()}
      initialId={props.initialId}
    />
  )
}

/** Seed stored workspaces; returns their ids in order. */
function seed(...names: string[]): string[] {
  let ids: string[] = []
  act(() => {
    ids = names.map((name) => useProjectStore.getState().createProject({ name }).id)
  })
  return ids
}

/** Open the dialog on one stored workspace. */
function renderEditing(name = "Stored") {
  const [id] = seed(name)
  const view = renderDialog({ initialId: id })
  return { id, ...view }
}

type RemovalButton = "workspace-delete-detach" | "workspace-delete-data"

/** Arm the removal and wait until the confirm knows what it would change. */
async function armRemoval() {
  fireEvent.click(screen.getByTestId("workspace-delete"))
  await waitFor(() => expect(screen.getByTestId("workspace-delete-data")).toBeEnabled())
}

async function confirmRemoval(button: RemovalButton = "workspace-delete-detach") {
  await armRemoval()
  await act(async () => fireEvent.click(screen.getByTestId(button)))
}

function addManualRoot(path: string) {
  const manual = screen.getByPlaceholderText("addRootManual")
  fireEvent.change(manual, { target: { value: path } })
  fireEvent.keyDown(manual, { key: "Enter" })
}

describe("WorkspaceManageDialog", () => {
  it("opens a draft on 'New' and writes the row only on Create", async () => {
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    // A draft, not a row: abandoning it used to leave a rootless workspace behind.
    expect(useProjectStore.getState().projects).toHaveLength(0)
    expect(screen.getByLabelText("nameLabel")).toBeInTheDocument()
    expect(screen.getByTestId("workspace-knowledge-after-create")).toBeInTheDocument()
    // Written-through settings need a row to write to.
    expect(screen.queryByTestId("workspace-coordination-stub")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-delete")).not.toBeInTheDocument()

    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))

    const [created] = useProjectStore.getState().projects
    expect(created.name).toBe("defaultName")
    expect(toastSuccess).toHaveBeenCalledWith("created")
    // The editor stays on what it just created, now as a stored row.
    expect(screen.getByTestId(`workspace-row-${created.id}`)).toBeInTheDocument()
    expect(screen.getByTestId("workspace-save")).toHaveTextContent("save")
    expect(screen.queryByTestId("workspace-knowledge-after-create")).not.toBeInTheDocument()
    expect(screen.getByTestId("workspace-coordination-stub")).toHaveTextContent(created.id)
  })

  it("does not add a tag or root on the Enter that confirms an IME candidate", () => {
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    const tagInput = screen.getByLabelText("tagsLabel")
    fireEvent.change(tagInput, { target: { value: "后端" } })
    fireEvent.keyDown(tagInput, { key: "Enter", isComposing: true })
    expect(tagInput).toHaveValue("后端")
    const manual = screen.getByPlaceholderText("addRootManual")
    fireEvent.change(manual, { target: { value: "/srv/项目" } })
    fireEvent.keyDown(manual, { key: "Enter", keyCode: 229 })
    expect(manual).toHaveValue("/srv/项目")
    expect(screen.queryByText("/srv/项目", { selector: ":not(input)" })).not.toBeInTheDocument()
  })

  it("opens on the workspace it was asked for, else on the active one", () => {
    const [a, b] = seed("Alpha", "Beta")
    act(() => useProjectStore.getState().setActiveProject(a))

    const { unmount } = renderDialog({ initialId: b })
    expect(screen.getByLabelText("nameLabel")).toHaveValue("Beta")
    unmount()

    renderDialog()
    expect(screen.getByLabelText("nameLabel")).toHaveValue("Alpha")
  })

  it("creates with name, description, tags, instructions and roots in one save", async () => {
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))

    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Backend" } })
    fireEvent.change(screen.getByLabelText("descriptionLabel"), {
      target: { value: "  Billing API  " },
    })
    const tagInput = screen.getByLabelText("tagsLabel")
    fireEvent.change(tagInput, { target: { value: "api, billing" } })
    fireEvent.keyDown(tagInput, { key: "Enter" })
    fireEvent.change(screen.getByLabelText("instructionsLabel"), {
      target: { value: "Use pnpm." },
    })
    addManualRoot("/srv/api")
    addManualRoot("/srv/shared")
    expect(screen.getByText("/srv/api")).toBeInTheDocument()
    expect(screen.getByText("/srv/shared")).toBeInTheDocument()

    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))

    const p = useProjectStore.getState().projects[0]
    expect(p.name).toBe("Backend")
    expect(p.description).toBe("Billing API")
    expect(p.tags).toEqual(["api", "billing"])
    expect(p.customInstructions).toBe("Use pnpm.")
    expect(p.rootDir).toBe("/srv/api")
    expect(p.additionalDirs).toEqual(["/srv/shared"])
    expect(p.roots.map((r) => r.path)).toEqual(["/srv/api", "/srv/shared"])
  })

  it("edits a stored workspace's fields through updateProject", async () => {
    const { id } = renderEditing("Stored")
    fireEvent.change(screen.getByLabelText("instructionsLabel"), {
      target: { value: "Never touch prod." },
    })
    const tagInput = screen.getByLabelText("tagsLabel")
    fireEvent.change(tagInput, { target: { value: "ops" } })
    fireEvent.keyDown(tagInput, { key: "," })
    fireEvent.click(screen.getByRole("button", { name: "removeTag" }))
    fireEvent.change(tagInput, { target: { value: "infra" } })
    fireEvent.blur(tagInput)

    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))

    const p = useProjectStore.getState().projects.find((q) => q.id === id)!
    expect(p.customInstructions).toBe("Never touch prod.")
    expect(p.tags).toEqual(["infra"])
    expect(toastSuccess).toHaveBeenCalledWith("saved")
  })

  it("saves and clears the workspace's default agent", async () => {
    const { id } = renderEditing("Stored")
    const field = screen.getByLabelText("defaultAgentLabel")
    fireEvent.change(field, { target: { value: "char_reviewer" } })
    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))
    expect(useProjectStore.getState().projects.find((q) => q.id === id)?.defaultCharacterId).toBe(
      "char_reviewer"
    )

    fireEvent.change(field, { target: { value: "" } })
    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))
    expect(
      useProjectStore.getState().projects.find((q) => q.id === id)?.defaultCharacterId
    ).toBeUndefined()
  })

  it("creates a workspace with a default agent", async () => {
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Backend" } })
    fireEvent.change(screen.getByLabelText("defaultAgentLabel"), {
      target: { value: "char_reviewer" },
    })
    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))
    expect(useProjectStore.getState().projects[0]?.defaultCharacterId).toBe("char_reviewer")
    // One row write, with the agent in it.
    expect(putProjectMock).toHaveBeenCalledTimes(1)
    expect(changeProjectMock).not.toHaveBeenCalled()
  })

  it("says so, and keeps the stored row, when saving fails (F12)", async () => {
    const { id } = renderEditing("Stored")
    changeProjectMock.mockRejectedValueOnce(new Error("disk full"))
    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Renamed" } })
    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))
    expect(toastError).toHaveBeenCalledWith("saveFailed")
    expect(toastSuccess).not.toHaveBeenCalledWith("saved")
    expect(useProjectStore.getState().projects.find((p) => p.id === id)?.name).toBe("Stored")
    // The edit is still in the form to retry.
    expect(screen.getByLabelText("nameLabel")).toHaveValue("Renamed")
  })

  it("leaves no row behind when creating fails (F12)", async () => {
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    putProjectMock.mockRejectedValueOnce(new Error("disk full"))
    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))
    expect(toastError).toHaveBeenCalledWith("createFailed")
    expect(useProjectStore.getState().projects).toHaveLength(0)
  })

  /**
   * The send path refuses a prompt carrying an email or key, and these
   * instructions ride every turn. Saved, one pasted address would break every
   * conversation in the workspace far from its cause.
   */
  it("will not save instructions the send gate would refuse, and says why", async () => {
    const { id } = renderEditing("Stored")
    const field = screen.getByLabelText("instructionsLabel")

    fireEvent.change(field, { target: { value: "Mail ops@example.com on failure." } })
    expect(screen.getByTestId("workspace-instructions-pii")).toHaveTextContent("instructionsPii")
    expect(field).toHaveAttribute("aria-invalid", "true")
    expect(screen.getByTestId("workspace-save")).toBeDisabled()

    fireEvent.change(field, { target: { value: "Page the on-call channel on failure." } })
    expect(screen.queryByTestId("workspace-instructions-pii")).not.toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))
    expect(useProjectStore.getState().projects.find((p) => p.id === id)?.customInstructions).toBe(
      "Page the on-call channel on failure."
    )
  })

  it("picks roots via the native multi-select dialog on desktop", async () => {
    openDialogMock.mockResolvedValue(["/picked/a", "/picked/b"])
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))

    await act(async () => {
      fireEvent.click(screen.getByTestId("workspace-manage-pick"))
    })
    expect(screen.getByText("/picked/a")).toBeInTheDocument()
    expect(screen.getByText("/picked/b")).toBeInTheDocument()
  })

  it("names the picker button by what it shows", () => {
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    // The accessible name used to be "Choose directory" on a button reading
    // "Add folder", so a screen reader and the screen disagreed.
    expect(screen.getByTestId("workspace-manage-pick")).toHaveAccessibleName("addRoot")
    expect(screen.getByRole("textbox", { name: "addRootManual" })).toBeInTheDocument()
  })

  it("hides the native picker on web (manual path entry still works)", () => {
    isTauriMock.mockReturnValue(false)
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    expect(screen.queryByTestId("workspace-manage-pick")).not.toBeInTheDocument()
    // Manual add still functions.
    const manual = screen.getByPlaceholderText("addRootManual")
    fireEvent.change(manual, { target: { value: "/web/dir" } })
    fireEvent.click(screen.getByText("addRoot"))
    expect(screen.getByText("/web/dir")).toBeInTheDocument()
  })

  it("opens the server folder picker on web before backend readiness is known", () => {
    isTauriMock.mockReturnValue(false)
    defaultExportDirMock.mockImplementation(() => new Promise<string>(() => {}))

    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    fireEvent.click(screen.getByRole("button", { name: "browseServer" }))

    expect(screen.getByRole("dialog", { name: "title" })).toBeInTheDocument()
    expect(toastError).not.toHaveBeenCalled()
  })

  it("browses the paired Headless filesystem and adds the selected folder on web", async () => {
    isTauriMock.mockReturnValue(false)
    defaultExportDirMock.mockResolvedValue("/srv")
    listWorkspaceDirMock
      .mockResolvedValueOnce([
        {
          relPath: "projects",
          absolutePath: "/srv/projects",
          isDir: true,
          size: 0,
          mtimeMs: null,
        },
      ])
      .mockResolvedValueOnce([])

    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    fireEvent.click(screen.getByRole("button", { name: "browseServer" }))

    // The picker passes `(root, relPath)`. Only the root is this test's subject,
    // so match on it rather than pinning an arity that is the picker's business.
    await waitFor(() => expect(listWorkspaceDirMock).toHaveBeenCalledWith("/srv", undefined))
    // The picker asks the host for its roots before it lists anything, so the
    // first entry appears a tick after the listing call resolves. `find*`
    // rather than `get*`, which raced that render. A click enters the folder,
    // and Choose takes the folder the picker is in.
    fireEvent.click(await screen.findByTitle("/srv/projects"))
    await waitFor(() => expect(listWorkspaceDirMock).toHaveBeenCalledWith("/srv", "projects"))
    fireEvent.click(screen.getByRole("button", { name: "chooseCurrent" }))

    await waitFor(() => expect(screen.getByText("/srv/projects")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("workspace-save"))
    expect(useProjectStore.getState().projects[0].rootDir).toBe("/srv/projects")
  })

  it("switches the primary root", () => {
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    addManualRoot("/a")
    addManualRoot("/b")

    // Make the second root primary, then save.
    const primaryButtons = screen.getAllByLabelText("setPrimary")
    fireEvent.click(primaryButtons[1])
    fireEvent.click(screen.getByTestId("workspace-save"))

    const p = useProjectStore.getState().projects[0]
    expect(p.rootDir).toBe("/b")
    expect(p.additionalDirs).toEqual(["/a"])
  })

  it("removes a root", () => {
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    addManualRoot("/to/remove")
    expect(screen.getByText("/to/remove")).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText("removeRoot"))
    expect(screen.queryByText("/to/remove")).not.toBeInTheDocument()
  })

  it("trusts a root via the per-folder button", async () => {
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    addManualRoot("/trust/me")
    await act(async () => {
      fireEvent.click(screen.getByText("trustRoot"))
    })
    expect(trustMock).toHaveBeenCalledWith("/trust/me")
  })

  it("says so when the host refuses to trust a root, leaving it untrusted", async () => {
    trustMock.mockRejectedValueOnce(new Error("no host") as never)
    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    addManualRoot("/trust/me")
    await act(async () => {
      fireEvent.click(screen.getByText("trustRoot"))
    })
    expect(toastError).toHaveBeenCalledWith("trustFailed", { description: "no host" })
    expect(screen.getByText("trustRoot")).toBeInTheDocument()
  })

  it("removes a workspace after a confirm click, keeping its conversations", async () => {
    const removals: unknown[][] = []
    const original = useProjectStore.getState().deleteProject
    useProjectStore.setState({
      deleteProject: (...args: Parameters<typeof original>) => {
        removals.push(args)
        return original(...args)
      },
    })
    renderEditing()
    // First click arms the confirm, second removes.
    await confirmRemoval()
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("detached"))
    // Gone; the Default it handed its conversations to is what is left.
    expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual(["project-default"])
    // Removing a workspace is not the same decision as destroying what was in
    // it, so the plain confirm must not take the destructive reading.
    expect(removals.at(-1)?.[1]).toBe("detach")
  })

  it("offers destroying the contents as a separate, explicit action", async () => {
    const removals: unknown[][] = []
    const original = useProjectStore.getState().deleteProject
    useProjectStore.setState({
      deleteProject: (...args: Parameters<typeof original>) => {
        removals.push(args)
        return original(...args)
      },
    })
    renderEditing()
    // The destructive option only appears once the confirm is armed.
    expect(screen.queryByRole("button", { name: "confirmDelete" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    await waitFor(() => expect(screen.getByTestId("workspace-delete-data")).toBeEnabled())
    fireEvent.click(screen.getByRole("button", { name: "confirmDelete" }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("deleted"))
    expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual(["project-default"])
    expect(removals.at(-1)?.[1]).toBe("delete-data")
  })

  it("waits for the affected conversations before accepting a destructive confirmation", async () => {
    renderEditing()
    listWorkspaceSessionsMock.mockReturnValueOnce(new Promise(() => {}))
    fireEvent.click(screen.getByTestId("workspace-delete"))
    expect(screen.getByTestId("workspace-delete-data")).toBeDisabled()
    expect(screen.getByTestId("workspace-delete-cancel")).toBeEnabled()
  })

  it("offers nothing when it cannot tell what would change", async () => {
    renderEditing()
    planSchedulesMock.mockRejectedValue(new Error("scheduler db closed"))
    fireEvent.click(screen.getByTestId("workspace-delete"))
    expect(await screen.findByRole("alert")).toHaveTextContent("previewFailed")
    expect(screen.getByTestId("workspace-delete-detach")).toBeDisabled()
    expect(screen.getByTestId("workspace-delete-data")).toBeDisabled()
    expect(screen.getByTestId("workspace-delete-cancel")).toBeEnabled()
  })

  it("removes nothing when a schedule appeared after the confirm was read", async () => {
    const { id } = renderEditing()
    await armRemoval()
    planSchedulesMock.mockResolvedValue([
      { taskId: "new", name: "New", action: "move", remote: false },
    ])
    fireEvent.click(screen.getByTestId("workspace-delete-detach"))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("deleteSchedulesChanged"))
    expect(applySchedulesMock).not.toHaveBeenCalled()
    expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual([id])
    expect(screen.getByTestId("workspace-delete-confirm")).toBeInTheDocument()
  })

  it("keeps installed apps when deletion is refused before contents", async () => {
    installedAppsRef.current = [{ installId: "i1", displayName: "Note" }]
    uninstallAppsMock.mockClear()
    try {
      const { id } = renderEditing()
      listWorkspaceSessionsMock.mockResolvedValue([{ id: "busy", projectId: id }, { id: "loose" }])
      hasActiveSessionMock.mockReturnValue(true)
      await act(async () => fireEvent.click(screen.getByTestId("workspace-delete")))
      await waitFor(() => expect(screen.getByTestId("workspace-delete-data")).toBeEnabled())
      await act(async () => fireEvent.click(screen.getByTestId("workspace-delete-data")))
      expect(toastError).toHaveBeenCalledWith("deleteRunning")
      expect(uninstallAppsMock).not.toHaveBeenCalled()
      expect(planSchedulesMock.mock.calls.flat(3)).not.toContain("loose")
    } finally {
      installedAppsRef.current = []
    }
  })

  it("passes only the confirmed app ids to the removal after showing the notice (ADR-0261)", async () => {
    appQueries.length = 0
    const order: string[] = []
    const remove = jest.fn(async (_id: string, mode?: string): Promise<undefined> => {
      order.push(`delete:${mode}`)
      return undefined
    })
    uninstallAppsMock.mockImplementation(async () => {
      order.push("uninstall")
    })
    installedAppsRef.current = [{ installId: "i1", displayName: "Todo app" }]
    try {
      useProjectStore.setState({ deleteProject: remove })
      const { id } = renderEditing()
      // Nothing is read until the confirm is open.
      expect(appQueries).toEqual([])
      fireEvent.click(screen.getByTestId("workspace-delete"))
      expect(await screen.findByText("uninstalls Todo app")).toBeInTheDocument()
      expect(appQueries.at(-1)).toMatchObject({ projectId: id })
      await waitFor(() => expect(screen.getByTestId("workspace-delete-data")).toBeEnabled())
      await act(async () => fireEvent.click(screen.getByTestId("workspace-delete-data")))
      expect(remove).toHaveBeenCalledWith(id, "delete-data", {
        installIds: ["i1"],
        schedules: [],
      })
      expect(order).toEqual(["delete:delete-data"])
    } finally {
      installedAppsRef.current = []
      uninstallAppsMock.mockReset()
      uninstallAppsMock.mockImplementation(async () => undefined)
    }
  })

  it("leaves the apps alone when only detaching the workspace", async () => {
    const remove = jest.fn(async () => undefined)
    installedAppsRef.current = [{ installId: "i1", displayName: "Todo app" }]
    try {
      useProjectStore.setState({ deleteProject: remove })
      renderEditing()
      await confirmRemoval()
      expect(remove).toHaveBeenCalledWith(expect.any(String), "detach", { schedules: [] })
      expect(uninstallAppsMock).not.toHaveBeenCalled()
    } finally {
      installedAppsRef.current = []
    }
  })

  it("refuses removal while one of the workspace's conversations is running", async () => {
    const { id } = renderEditing()
    listWorkspaceSessionsMock.mockResolvedValue([
      { id: "s-other" },
      { id: "s-mine", projectId: id },
    ])
    hasActiveSessionMock.mockImplementation((sessionId) => sessionId === "s-mine")

    await confirmRemoval()

    // The store's admission refused it before anything moved (F27).
    expect(applySchedulesMock).not.toHaveBeenCalled()
    expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual([id])
    expect(toastError).toHaveBeenCalledWith("deleteRunning")
    // Still armed, so the reader can try again once the turn settles.
    expect(screen.getByTestId("workspace-delete-confirm")).toBeInTheDocument()
  })

  it("refuses removal while a conversation is frozen for a handoff, and says so", async () => {
    const { id } = renderEditing()
    listWorkspaceSessionsMock.mockResolvedValue([
      { id: "s-mine", projectId: id, handoffLock: { ticketId: "t", state: "frozen", at: 1 } },
    ] as never)

    await confirmRemoval()

    expect(toastError).toHaveBeenCalledWith("deleteLocked")
    expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual([id])
  })

  it("lists what each mode does to the workspace's schedules before removing (F09)", async () => {
    planSchedulesMock.mockImplementation(async (_id: unknown, mode: unknown) =>
      mode === "detach"
        ? [{ taskId: "t1", name: "Nightly", action: "move", remote: false }]
        : [
            { taskId: "t1", name: "Nightly", action: "pause", remote: false },
            { taskId: "t2", name: "Digest", action: "unbind", remote: false },
          ]
    )
    renderEditing()
    await act(async () => fireEvent.click(screen.getByTestId("workspace-delete")))
    const notice = await screen.findByTestId("workspace-delete-schedules")
    expect(notice).toHaveTextContent("detachMove")
    expect(notice).toHaveTextContent("deletePause")
    expect(notice).toHaveTextContent("deleteUnbind")
  })

  it("shows a removal that stopped part way, and retries it in its own mode (F03)", async () => {
    const remove = jest.fn(async () => ({
      mode: "delete-data" as const,
      schedules: [],
      revokeShareLinks: ["link-1"],
    }))
    useProjectStore.setState({ deleteProject: remove })
    const [id] = seed("Half removed")
    act(() =>
      useProjectStore.setState((state) => ({
        projects: state.projects.map((p) =>
          p.id === id
            ? {
                ...p,
                metadata: {
                  "cognia:removal": {
                    mode: "delete-data",
                    startedAt: 1,
                    done: ["contents"],
                    schedules: [],
                    residue: ["vectors"],
                    failure: { stage: "schedules", message: "scheduler busy", at: 2 },
                  },
                },
              }
            : p
        ),
      }))
    )
    renderDialog({ initialId: id })

    expect(screen.getByTestId("workspace-removal-incomplete")).toHaveTextContent("titleDelete")
    expect(screen.getByTestId("workspace-removal-done")).toHaveTextContent("done")
    expect(screen.queryByTestId("workspace-delete")).not.toBeInTheDocument()
    expect(screen.getByTestId("workspace-removal-left")).toHaveTextContent("left")
    expect(screen.getByTestId("workspace-removal-failure")).toHaveTextContent("failure")

    // What it held has left: restoring it, or filing knowledge in it, does nothing.
    expect(screen.queryByTestId("workspace-archive")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-knowledge-stub")).not.toBeInTheDocument()

    await act(async () => fireEvent.click(screen.getByTestId("workspace-removal-retry")))
    expect(remove).toHaveBeenCalledWith(id, "delete-data", undefined)
    // Asked for in the first attempt's confirm, and carried out by this one (S09).
    expect(revokeLinksMock).toHaveBeenCalledWith(["link-1"])
  })

  it("reports schedules that stayed on another Host when the removal finishes (F34)", async () => {
    applySchedulesMock.mockResolvedValue([
      { taskId: "t1", name: "Remote", action: "move", remote: true, outcome: "remote" },
    ])
    renderEditing()
    await confirmRemoval()
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith("detached", {
        description: "removedRemoteSchedules",
      })
    )
  })

  it.each(["workspace-delete-detach", "workspace-delete-data"] as const)(
    "refuses removal while an agent works on one of the workspace's issues (%s, X18)",
    async (button) => {
      const { id } = renderEditing()
      assertIssueRunsMock.mockRejectedValue(new IssueRunActiveError("i1", "r1"))

      await confirmRemoval(button)

      expect(assertIssueRunsMock).toHaveBeenCalledWith(id)
      expect(useProjectStore.getState().projects.map((p) => p.id)).toEqual([id])
      expect(toastError).toHaveBeenCalledWith("deleteIssueRunning")
      expect(toastError).not.toHaveBeenCalledWith("deleteFailed")
      // Still armed, so the reader can retry once the run is cancelled.
      expect(screen.getByTestId("workspace-delete-confirm")).toBeInTheDocument()
    }
  )

  it("says why when the store refuses for an issue run claimed after the dialog asked", async () => {
    const remove = jest.fn(async () => {
      throw new IssueRunActiveError("i1", "r1")
    })
    useProjectStore.setState({ deleteProject: remove })
    renderEditing()

    await confirmRemoval()

    expect(remove).toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith("deleteIssueRunning")
    expect(toastError).not.toHaveBeenCalledWith("deleteFailed")
  })

  it("waits for cleanup and retains the editor for retry after a failure", async () => {
    let fail!: (error: Error) => void
    const remove = jest.fn(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          fail = reject
        })
    )
    useProjectStore.setState({ deleteProject: remove })
    renderEditing()
    fireEvent.click(screen.getByTestId("workspace-delete"))
    await waitFor(() => expect(screen.getByTestId("workspace-delete-data")).toBeEnabled())
    await act(async () => fireEvent.click(screen.getByTestId("workspace-delete-data")))
    expect(screen.getByTestId("workspace-delete-detach")).toBeDisabled()
    expect(screen.getByTestId("workspace-delete-data")).toBeDisabled()
    expect(toastSuccess).not.toHaveBeenCalled()
    await act(async () => fail(new Error("External task is still active")))
    expect(toastError).toHaveBeenCalledWith("deleteFailed")
    expect(useProjectStore.getState().projects).toHaveLength(1)
    expect(screen.getByLabelText("nameLabel")).toBeInTheDocument()
    expect(screen.getByTestId("workspace-delete-data")).toBeEnabled()
  })

  it("sets the active workspace from the editor", () => {
    const { id } = renderEditing()
    fireEvent.click(screen.getByText("setActive"))
    expect(useProjectStore.getState().activeProjectId).toBe(id)
  })

  it("offers neither archive nor removal for Default, and says why", () => {
    act(() => {
      useProjectStore.setState({
        projects: [
          {
            id: "project-default",
            name: "Default",
            roots: [],
            knowledgeBase: [],
            sessionIds: [],
            sessionCount: 0,
            messageCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            lastAccessedAt: new Date(),
          },
        ],
      })
    })
    renderDialog({ initialId: "project-default" })

    expect(screen.queryByTestId("workspace-delete")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-archive")).not.toBeInTheDocument()
    expect(screen.getByTestId("workspace-default-locked")).toHaveTextContent("defaultLocked")
  })
})

describe("WorkspaceManageDialog archive", () => {
  /** Archive asks first, because it stops the workspace's background runs (F02). */
  async function archiveConfirmed() {
    await act(async () => fireEvent.click(screen.getByTestId("workspace-archive")))
    await act(async () => fireEvent.click(screen.getByTestId("workspace-archive-confirm-button")))
  }

  it("asks first, says what stops, and cancelling leaves the workspace alone (F02)", async () => {
    const [keep, shelve] = seed("Keep", "Shelve")
    act(() => useProjectStore.getState().setActiveProject(keep))
    renderDialog({ initialId: shelve })

    await act(async () => fireEvent.click(screen.getByTestId("workspace-archive")))
    expect(screen.getByTestId("workspace-archive-confirm")).toHaveTextContent("archiveQuestion")
    expect(useProjectStore.getState().projects.find((p) => p.id === shelve)?.isArchived).toBe(false)
    await act(async () => fireEvent.click(screen.getByTestId("workspace-archive-cancel")))
    expect(screen.queryByTestId("workspace-archive-confirm")).not.toBeInTheDocument()
    expect(useProjectStore.getState().projects.find((p) => p.id === shelve)?.isArchived).toBe(false)
  })

  it("archives into its own group and restores from there", async () => {
    const [keep, shelve] = seed("Keep", "Shelve")
    act(() => useProjectStore.getState().setActiveProject(keep))
    renderDialog({ initialId: shelve })

    await archiveConfirmed()

    expect(useProjectStore.getState().projects.find((p) => p.id === shelve)?.isArchived).toBe(true)
    expect(toastSuccess).toHaveBeenCalledWith("archived")
    const group = screen.getByTestId("workspace-manage-archived")
    expect(group).toContainElement(screen.getByTestId(`workspace-row-${shelve}`))
    expect(screen.getByTestId("workspace-archived-note")).toBeInTheDocument()
    // An archived workspace cannot be made the working one without restoring it.
    expect(screen.queryByText("setActive")).not.toBeInTheDocument()

    // Restoring needs no confirmation: it only lets the workspace run again.
    await act(async () => fireEvent.click(screen.getByTestId("workspace-archive")))
    expect(useProjectStore.getState().projects.find((p) => p.id === shelve)?.isArchived).toBe(false)
    expect(toastSuccess).toHaveBeenCalledWith("unarchived")
    expect(screen.queryByTestId("workspace-manage-archived")).not.toBeInTheDocument()
  })

  it("says so, and leaves the workspace and the pointer alone, when archiving fails (F12)", async () => {
    const [other, active] = seed("Other", "Active")
    act(() => {
      useProjectStore.getState().setActiveProject(other)
      useProjectStore.getState().setActiveProject(active)
    })
    renderDialog()
    changeProjectMock.mockRejectedValueOnce(new Error("disk full"))

    await archiveConfirmed()

    expect(toastError).toHaveBeenCalledWith("archiveFailed")
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(useProjectStore.getState().projects.find((p) => p.id === active)?.isArchived).toBe(false)
    expect(useProjectStore.getState().activeProjectId).toBe(active)
  })

  it("hands the active pointer to the most recent other workspace first", async () => {
    const [older, newer, active] = seed("Older", "Newer", "Active")
    act(() => {
      useProjectStore.setState((state) => ({
        projects: state.projects.map((p) => ({
          ...p,
          lastAccessedAt: new Date(p.id === older ? 1_000 : p.id === newer ? 2_000 : 3_000),
        })),
        activeProjectId: active,
      }))
    })
    renderDialog()

    await archiveConfirmed()

    expect(useProjectStore.getState().activeProjectId).toBe(newer)
    expect(useProjectStore.getState().projects.find((p) => p.id === active)?.isArchived).toBe(true)
    expect(toastSuccess).toHaveBeenCalledWith("archivedSwitched")
  })

  it("offers only Restore on a Default a plugin once archived (X01)", async () => {
    const [spare] = seed("Spare")
    act(() => {
      useProjectStore.setState((state) => ({
        projects: [
          ...state.projects,
          { ...state.projects[0], id: "project-default", name: "Default", isArchived: true },
        ],
      }))
      useProjectStore.getState().setActiveProject(spare)
    })
    renderDialog({ initialId: "project-default" })

    await act(async () => fireEvent.click(screen.getByTestId("workspace-archive")))

    expect(
      useProjectStore.getState().projects.find((p) => p.id === "project-default")?.isArchived
    ).toBe(false)
    expect(screen.queryByTestId("workspace-archive")).not.toBeInTheDocument()
  })

  it("cannot archive the only workspace while it is active", () => {
    const [only] = seed("Only")
    act(() => useProjectStore.getState().setActiveProject(only))
    renderDialog()
    expect(screen.getByTestId("workspace-archive")).toBeDisabled()
  })
})

describe("WorkspaceManageDialog on a paired client (F13)", () => {
  beforeEach(() => {
    enqueueHostIntentMock.mockResolvedValue({ id: "job-1" })
  })

  it("sends a rename to the Host and leaves the row to table sync", async () => {
    const { id } = renderEditing("Stored")
    changeProjectMock.mockClear()
    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Renamed" } })
    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))

    expect(enqueueHostIntentMock).toHaveBeenCalledWith({
      action: { kind: "project.update", projectId: id, changes: { name: "Renamed" } },
    })
    expect(toastSuccess).toHaveBeenCalledWith("sentToHost")
    expect(changeProjectMock).not.toHaveBeenCalled()
    expect(useProjectStore.getState().projects.find((p) => p.id === id)?.name).toBe("Stored")
  })

  it("sends archive and removal, and keeps the row until the Host has acted", async () => {
    const [keep, shelve] = seed("Keep", "Shelve")
    act(() => useProjectStore.getState().setActiveProject(keep))
    renderDialog({ initialId: shelve })

    await act(async () => fireEvent.click(screen.getByTestId("workspace-archive")))
    await act(async () => fireEvent.click(screen.getByTestId("workspace-archive-confirm-button")))
    expect(enqueueHostIntentMock).toHaveBeenLastCalledWith({
      action: { kind: "project.archive", projectId: shelve, archived: true },
    })
    expect(useProjectStore.getState().projects.find((p) => p.id === shelve)?.isArchived).toBe(false)

    await confirmRemoval()
    expect(enqueueHostIntentMock).toHaveBeenLastCalledWith({
      action: { kind: "project.remove", projectId: shelve, mode: "detach" },
    })
    expect(useProjectStore.getState().projects.some((p) => p.id === shelve)).toBe(true)
    expect(toastSuccess).toHaveBeenCalledWith("sentToHost")
  })

  it("says when the Host is too old to take workspace changes", async () => {
    const { HostStateActionNotOfferedError } = await import("@/lib/sync/host-state-offered-actions")
    enqueueHostIntentMock.mockRejectedValueOnce(
      new HostStateActionNotOfferedError("project.update")
    )
    renderEditing("Stored")
    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Renamed" } })
    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))
    expect(toastError).toHaveBeenCalledWith("hostNotOffered")
  })
})

describe("WorkspaceManageDialog draft state", () => {
  it("keeps Save inert until the draft differs from what is stored", async () => {
    renderEditing()

    // Nothing edited yet — offering Save here is an enabled button that does
    // nothing.
    expect(screen.getByTestId("workspace-save")).toBeDisabled()
    expect(screen.queryByTestId("workspace-unsaved")).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Backend" } })
    expect(screen.getByTestId("workspace-save")).toBeEnabled()
    expect(screen.getByTestId("workspace-unsaved")).toBeInTheDocument()

    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))
    expect(screen.getByTestId("workspace-save")).toBeDisabled()
    expect(screen.queryByTestId("workspace-unsaved")).not.toBeInTheDocument()
  })

  /**
   * Knowledge files and trust are written straight to the row from inside this
   * editor, which replaces the row object. The form used to reload on that and
   * threw away an edited name.
   */
  it("keeps an edit when the stored row changes underneath it", () => {
    const { id } = renderEditing("Stored")
    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Edited" } })

    act(() => useProjectStore.getState().updateProject(id, { pinned: true }))

    expect(screen.getByLabelText("nameLabel")).toHaveValue("Edited")
  })

  /**
   * The draft used to be thrown away in silence: the selection effect reset the
   * form and nothing said an edited name had just been lost.
   */
  it("asks before a selection change throws an edited draft away", () => {
    const [first, second] = seed("First", "Second")
    renderDialog({ initialId: second })

    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Edited" } })
    fireEvent.click(screen.getByTestId(`workspace-row-${first}`))

    // Still on the edited one, with the question in front of the reader.
    expect(screen.getByTestId("workspace-discard-confirm")).toBeInTheDocument()
    expect(screen.getByLabelText("nameLabel")).toHaveValue("Edited")

    fireEvent.click(screen.getByTestId("workspace-discard-confirm"))
    expect(screen.getByLabelText("nameLabel")).toHaveValue("First")
    expect(useProjectStore.getState().projects.find((p) => p.id === second)?.name).toBe("Second")
  })

  it("keeps the draft, and the selection, when the reader keeps editing", () => {
    const [first, second] = seed("First", "Second")
    renderDialog({ initialId: second })
    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Edited" } })
    // The row being edited says so where the reader is about to click away.
    expect(screen.getByTestId("workspace-row-dirty")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(`workspace-row-${first}`))
    fireEvent.click(screen.getByRole("button", { name: "discardCancel" }))

    expect(screen.queryByTestId("workspace-discard-confirm")).not.toBeInTheDocument()
    expect(screen.getByLabelText("nameLabel")).toHaveValue("Edited")
    expect(screen.getByTestId("workspace-row-dirty")).toBeInTheDocument()
  })

  it("drops the last tag on Backspace in an empty tag field", async () => {
    const [id] = seed("Tagged")
    act(() => useProjectStore.getState().updateProject(id, { tags: ["api", "ops"] }))
    renderDialog({ initialId: id })

    fireEvent.keyDown(screen.getByLabelText("tagsLabel"), { key: "Backspace" })
    await act(async () => fireEvent.click(screen.getByTestId("workspace-save")))

    expect(useProjectStore.getState().projects.find((p) => p.id === id)?.tags).toEqual(["api"])
  })

  it("switches straight through when the draft is clean", () => {
    const [first, second] = seed("First", "Second")
    renderDialog({ initialId: second })

    fireEvent.click(screen.getByTestId(`workspace-row-${first}`))
    expect(screen.queryByTestId("workspace-discard-confirm")).not.toBeInTheDocument()
    expect(screen.getByLabelText("nameLabel")).toHaveValue("First")
  })

  it("asks before closing over an edited draft, and closes on discard", () => {
    const onOpenChange = jest.fn()
    const [id] = seed("Stored")
    const { rerender } = renderDialog({ initialId: id, onOpenChange })
    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "Edited" } })

    fireEvent.keyDown(screen.getByLabelText("nameLabel"), { key: "Escape" })
    expect(onOpenChange).not.toHaveBeenCalled()
    // Worded for closing, not for switching.
    expect(screen.getByText("discardCloseDescription")).toBeInTheDocument()
    expect(screen.getByTestId("workspace-discard-confirm")).toHaveTextContent("discardCloseConfirm")
    fireEvent.click(screen.getByTestId("workspace-discard-confirm"))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Closed and reopened, it shows what is stored, not the discarded draft.
    rerender(<WorkspaceManageDialog open={false} onOpenChange={onOpenChange} initialId={id} />)
    rerender(<WorkspaceManageDialog open onOpenChange={onOpenChange} initialId={id} />)
    expect(screen.getByLabelText("nameLabel")).toHaveValue("Stored")
  })

  it("closes straight through when nothing was edited", () => {
    const onOpenChange = jest.fn()
    const [id] = seed("Stored")
    renderDialog({ initialId: id, onOpenChange })

    fireEvent.keyDown(screen.getByLabelText("nameLabel"), { key: "Escape" })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe("WorkspaceManageDialog delete confirmation", () => {
  /**
   * Armed, the footer used to hold two destructive buttons and no way out, so
   * the only exit from a mis-clicked Delete was to pick one of them.
   */
  it("offers a way out of the armed state", () => {
    renderEditing()

    fireEvent.click(screen.getByTestId("workspace-delete"))
    expect(screen.getByTestId("workspace-delete-confirm")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("workspace-delete-cancel"))
    expect(screen.queryByTestId("workspace-delete-confirm")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-delete-data")).not.toBeInTheDocument()
    expect(useProjectStore.getState().projects).toHaveLength(1)
  })
})

describe("WorkspaceManageDialog list filtering", () => {
  it("withholds the filter field until the roster is worth filtering", () => {
    seed("Alpha", "Beta")
    renderDialog()
    expect(screen.queryByTestId("workspace-manage-search")).not.toBeInTheDocument()
  })

  it("filters the roster by name, and by tag, and says so when nothing matches", () => {
    seed("Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta")
    const ids = Object.fromEntries(
      useProjectStore.getState().projects.map((p) => [p.name, p.id] as const)
    )
    act(() => useProjectStore.getState().updateProject(ids.Gamma, { tags: ["billing"] }))
    renderDialog()

    fireEvent.change(screen.getByTestId("workspace-manage-search"), { target: { value: "eta" } })
    expect(screen.getByTestId(`workspace-row-${ids.Beta}`)).toBeInTheDocument()
    expect(screen.getByTestId(`workspace-row-${ids.Zeta}`)).toBeInTheDocument()
    expect(screen.queryByTestId(`workspace-row-${ids.Alpha}`)).not.toBeInTheDocument()

    fireEvent.change(screen.getByTestId("workspace-manage-search"), { target: { value: "bill" } })
    expect(screen.getByTestId(`workspace-row-${ids.Gamma}`)).toBeInTheDocument()

    fireEvent.change(screen.getByTestId("workspace-manage-search"), {
      target: { value: "nothing-matches" },
    })
    expect(screen.getByTestId("workspace-manage-no-matches")).toBeInTheDocument()
  })
})

describe("WorkspaceManageDialog browse gating", () => {
  afterEach(() => {
    browseAvailable.value = true
  })

  it("says why browsing is unavailable instead of opening a picker with nothing to list", () => {
    isTauriMock.mockReturnValue(false)
    browseAvailable.value = false

    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))

    expect(screen.getByTestId("workspace-manage-browse")).toBeDisabled()
    // Stated, not only hovered: a disabled button has no hover on a phone.
    expect(screen.getByTestId("workspace-manage-browse-reason")).toHaveTextContent(
      "pair a desktop first"
    )
  })

  it("still lets a path be typed by hand with no host at all", () => {
    isTauriMock.mockReturnValue(false)
    browseAvailable.value = false

    renderDialog()
    fireEvent.click(screen.getByTestId("workspace-new"))
    fireEvent.change(screen.getByPlaceholderText("addRootManual"), {
      target: { value: "/srv/typed" },
    })

    // Typing needs no host. Only browsing does, which is why the button
    // reactivates the moment there is something to add.
    expect(screen.getByTestId("workspace-manage-browse")).not.toBeDisabled()
  })

  it("disables workspace creation on a paired client so no local-only row is created (F13)", async () => {
    const { setRuntimeSnapshot, __resetRuntimeSnapshotForTesting } =
      await import("@/lib/runtime/runtime-snapshot-store")
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    try {
      renderDialog()
      expect(screen.getByTestId("workspace-new")).toBeDisabled()
    } finally {
      __resetRuntimeSnapshotForTesting()
    }
  })
})
