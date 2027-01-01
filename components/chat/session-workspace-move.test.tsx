import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("next-intl", () => ({ useTranslations: () => (k: string) => k }))
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: async () => null,
}))
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectSwitch: jest.fn(),
    dispatchSessionLinked: jest.fn(),
    dispatchSessionUnlinked: jest.fn(),
  }),
}))
const toastError = jest.fn()
const toastSuccess = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    error: (...a: unknown[]) => toastError(...a),
    success: (...a: unknown[]) => toastSuccess(...a),
  },
}))

// Whether the paired Host offers the move; true everywhere but an org
// member's partition.
const mockMoveOffered = jest.fn(() => true)
jest.mock("@/hooks/data/use-host-state-action-offered", () => ({
  useHostStateActionOffered: () => mockMoveOffered(),
}))

import { putProject } from "@/lib/db/projects"
import { getDb } from "@/lib/db/schema"
import { useProjectStore } from "@/stores/project/project-store"
import { getExecutionBroker } from "@/lib/execution/broker"
import { SessionWorkspaceMove } from "./session-workspace-move"

const session = {
  id: "s1",
  title: "S",
  kind: "direct",
  createdAt: 1,
  updatedAt: 1,
  projectId: "project-a",
  executionContext: {
    location: "local",
    projectId: "project-a",
    projectRoot: "/repos/a",
    taskWorkspace: { taskId: "t", workspaceKey: "w" },
  },
} as unknown as ChatSession

async function seed(running = false) {
  jest.spyOn(getExecutionBroker(), "hasActiveSession").mockReturnValue(running)
  const project = (id: string, name: string, path: string, sessionIds: string[]) =>
    ({
      id,
      name,
      roots: [{ id: `root-${id}`, path, isPrimary: true }],
      knowledgeBase: [],
      sessionIds,
      createdAt: new Date(1),
      updatedAt: new Date(1),
      lastAccessedAt: new Date(1),
    }) as unknown as Project
  await putProject(project("project-a", "Alpha", "/repos/a", ["s1"]))
  await putProject(project("project-b", "Beta", "/repos/b", []))
  await getDb().sessions.put(session)
  useProjectStore.setState({ projects: [], activeProjectId: "project-a", loaded: false })
  await useProjectStore.getState().load()
}

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  mockMoveOffered.mockReturnValue(true)
  toastError.mockClear()
  toastSuccess.mockClear()
})
afterEach(() => jest.restoreAllMocks())

describe("SessionWorkspaceMove", () => {
  it("rebinds the conversation and both workspace links", async () => {
    await seed()
    render(<SessionWorkspaceMove session={session} />)

    fireEvent.click(screen.getByLabelText("label"))
    fireEvent.click(await screen.findByText("Beta"))

    // Attribution alone would leave it running in the old project's directory.
    await waitFor(async () =>
      expect(await getDb().sessions.get("s1")).toMatchObject({
        projectId: "project-b",
        executionContext: { projectRoot: "/repos/b" },
      })
    )

    // Both halves of the reverse link move, so neither workspace's session
    // list disagrees with the row.
    await waitFor(() => {
      const byId = Object.fromEntries(
        useProjectStore.getState().projects.map((project) => [project.id, project.sessionIds])
      )
      expect(byId["project-a"]).not.toContain("s1")
      expect(byId["project-b"]).toContain("s1")
    })
  })

  it("names the workspace read-only, with the reason, where the Host refuses members the move", async () => {
    await seed()
    mockMoveOffered.mockReturnValue(false)
    render(<SessionWorkspaceMove session={session} />)
    expect(screen.getByLabelText("label")).toHaveTextContent("Alpha")
    expect(screen.getByLabelText("label")).toBeDisabled()
    expect(screen.getByText("notOffered")).toBeInTheDocument()
    expect(screen.queryByText("hint")).toBeNull()
  })

  it("names a shared conversation's workspace read-only and says who decides it (W08)", async () => {
    await seed()
    const collaboration = {
      orgId: "org",
      workspaceId: "project-a",
      sessionId: "room",
      policyRevision: 1,
      syncCursor: 0,
    }
    render(<SessionWorkspaceMove session={{ ...session, collaboration }} />)
    expect(screen.getByLabelText("label")).toHaveTextContent("Alpha")
    expect(screen.getByLabelText("label")).toBeDisabled()
    expect(screen.getByText("refused.session-shared")).toBeInTheDocument()
  })

  it("refuses while a turn is in flight and writes nothing", async () => {
    await seed(true)
    render(<SessionWorkspaceMove session={session} />)
    fireEvent.click(screen.getByLabelText("label"))
    fireEvent.click(await screen.findByText("Beta"))

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("refused.session-running"))
    expect((await getDb().sessions.get("s1"))?.projectId).toBe("project-a")
  })

  it("still names an archived workspace the conversation is in, without offering it", async () => {
    await seed()
    useProjectStore.setState((state) => ({
      projects: state.projects.map((project) =>
        project.id === "project-a" ? { ...project, isArchived: true } : project
      ),
    }))
    render(<SessionWorkspaceMove session={session} />)

    expect(screen.getByLabelText("label")).toHaveTextContent("Alpha")
    fireEvent.click(screen.getByLabelText("label"))
    expect(await screen.findByRole("option", { name: "Alpha" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  })

  it("excludes a workspace awaiting final removal", async () => {
    await seed()
    useProjectStore.setState((s) => ({
      projects: s.projects.map((p) =>
        p.id === "project-a"
          ? p
          : {
              ...p,
              metadata: {
                "cognia:removal": {
                  startedAt: 1,
                  mode: "detach",
                  done: ["contents"],
                  schedules: [],
                  residue: [],
                },
              },
            }
      ),
    }))
    const { container } = render(<SessionWorkspaceMove session={session} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("stays out of the way when there is nowhere to move to", () => {
    useProjectStore.setState({
      loaded: true,
      activeProjectId: "project-a",
      projects: [
        { id: "project-a", name: "Alpha", roots: [], sessionIds: ["s1"] },
      ] as unknown as Project[],
    })
    render(<SessionWorkspaceMove session={session} />)
    expect(screen.queryByTestId("session-workspace-move")).not.toBeInTheDocument()
  })
})
