/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string, values?: Record<string, unknown>) =>
    values ? `${ns}.${key}:${JSON.stringify(values)}` : `${ns}.${key}`,
}))
// Runs the query once per dependency change, like Dexie's live query does on mount.
jest.mock("dexie-react-hooks", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: (query: () => unknown, deps: unknown[]) => {
      const [value, setValue] = React.useState<unknown>(undefined)
      React.useEffect(() => {
        let alive = true
        void Promise.resolve(query()).then((result) => {
          if (alive) setValue(result)
        })
        return () => {
          alive = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return value
    },
  }
})
const mockGetSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => mockGetSession(id) }))
const mockListRuns = jest.fn()
jest.mock("@/lib/db/agent-team-runtime", () => ({
  listAgentTeamRuns: (teamId: string) => mockListRuns(teamId),
}))
const mockInterrupts = jest.fn()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    executionRunInterrupts: {
      where: () => ({ equals: (runId: string) => ({ toArray: () => mockInterrupts(runId) }) }),
    },
  }),
}))
const mockResume = jest.fn()
jest.mock("@/lib/squads/squad/ssh-squad-resume", () => ({
  ...jest.requireActual("@/lib/squads/squad/ssh-squad-resume"),
  resumeParkedSshSquadRun: (...args: unknown[]) => mockResume(...args),
}))
jest.mock("@/hooks/use-host-profile", () => ({ useHostProfile: () => "desktop" }))
jest.mock("@/lib/device/device-identity", () => ({ getDeviceId: async () => "desktop-id" }))
jest.mock("@/lib/terminal/saved-ssh-hosts", () => ({
  useSavedSshHosts: () => [{ id: "box", name: "Build box", host: "box.example" }],
}))
const readinessProps: Array<Record<string, unknown>> = []
jest.mock("./squad-readiness-card", () => ({
  SquadReadinessCard: (props: Record<string, unknown>) => {
    readinessProps.push(props)
    return <span data-testid="readiness-stub" />
  },
}))
jest.mock("@/components/terminal/ssh-workspace/ssh-workspace-trust-control", () => ({
  SshWorkspaceTrustControl: () => <span data-testid="trust-control-stub" />,
}))
const viewProps: Array<Record<string, unknown>> = []
jest.mock("@/components/source-control/agent-changes/agent-changes-view", () => ({
  AgentChangesView: (props: Record<string, unknown>) => {
    viewProps.push(props)
    return <span data-testid="agent-changes-stub" />
  },
}))
const mockCreateChannel = jest.fn((binding: unknown) => ({ channel: binding }))
jest.mock("@/lib/terminal/ssh-workspace-git", () => ({
  createSshWorkspaceGit: (binding: unknown) => mockCreateChannel(binding),
}))
const mockCreateHost = jest.fn((_channel: unknown, _options: unknown) => ({ host: true }))
jest.mock("@/lib/scm/remote/remote-git-host", () => ({
  createRemoteGitScmHost: (channel: unknown, options: unknown) => mockCreateHost(channel, options),
}))
jest.mock("@/lib/scm/remote/remote-source-control", () => ({
  createRemoteSourceControlService: (channel: unknown, host: unknown) => ({
    service: true,
    channel,
    host,
  }),
}))

import SshSquadFooter, { SSH_SQUAD_FOOTER_SURFACE } from "./ssh-squad-footer"

const BINDING = { kind: "ssh" as const, profileId: "box", remoteRoot: "/srv/app" }

function session(extra: Record<string, unknown> = {}) {
  return {
    id: "s1",
    squadId: "squad-1",
    executionContext: {
      location: "local",
      workspaceBinding: BINDING,
      projectId: "",
      projectRoot: "",
    },
    ...extra,
  }
}

function parkedRun(reason = "ssh_host_unreachable") {
  return {
    id: "run-1",
    teamId: "squad-1",
    status: "needs_input",
    recoveryReason: reason,
    executionConstraints: { version: 1, teamConfig: {}, remoteWorkspace: BINDING },
    updatedAt: 2,
  }
}

function renderFooter(sessionId: unknown = "s1") {
  return render(<SshSquadFooter formFactor="block" context={{ sessionId }} />)
}

beforeEach(() => {
  jest.clearAllMocks()
  readinessProps.length = 0
  viewProps.length = 0
  mockGetSession.mockResolvedValue(session())
  mockListRuns.mockResolvedValue([])
  mockInterrupts.mockResolvedValue([])
})

describe("SshSquadFooter", () => {
  it("renders nothing for a conversation without a Squad or outside an SSH folder", async () => {
    mockGetSession.mockResolvedValue(session({ squadId: undefined }))
    const { container, unmount } = renderFooter()
    await waitFor(() => expect(mockGetSession).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
    unmount()
    mockGetSession.mockResolvedValue(session({ executionContext: { location: "local" } }))
    const local = renderFooter()
    await waitFor(() => expect(mockGetSession).toHaveBeenCalledTimes(2))
    expect(local.container).toBeEmptyDOMElement()
    expect(renderFooter(null).container).toBeEmptyDOMElement()
    expect(mockGetSession).toHaveBeenCalledTimes(2)
    expect(mockCreateHost).not.toHaveBeenCalled()
  })

  it("shows what blocks the Squad in the folder before a run, quiet when ready", async () => {
    renderFooter()
    await waitFor(() => expect(screen.getByTestId("readiness-stub")).toBeInTheDocument())
    expect(readinessProps.at(-1)).toMatchObject({
      squadId: "squad-1",
      remoteWorkspace: BINDING,
      quietWhenReady: true,
    })
    expect(mockListRuns).toHaveBeenCalledWith("squad-1")
  })

  it("shows nothing about readiness while a run is underway", async () => {
    mockListRuns.mockResolvedValue([
      { ...parkedRun(), status: "running", recoveryReason: undefined },
    ])
    renderFooter()
    await waitFor(() => expect(screen.getByTestId("ssh-squad-footer")).toBeInTheDocument())
    await waitFor(() => expect(mockListRuns).toHaveBeenCalled())
    expect(screen.queryByTestId("readiness-stub")).toBeNull()
    expect(screen.queryByTestId("ssh-squad-footer-waiting")).toBeNull()
  })

  it("says the run waits for the host and resumes it through the gate on Retry now", async () => {
    mockListRuns.mockResolvedValue([parkedRun()])
    mockInterrupts.mockResolvedValue([
      { id: "rev-1", runId: "execution:team:run-1", type: "team_recovery", status: "pending" },
    ])
    mockResume.mockResolvedValue("host_unreachable")
    renderFooter()
    const waiting = await screen.findByTestId("ssh-squad-footer-waiting")
    expect(waiting).toHaveAttribute("data-reason", "ssh_host_unreachable")
    expect(waiting).toHaveTextContent(
      'squads.sshWorkspace.waiting.reasons.ssh_host_unreachable:{"host":"Build box","folder":"/srv/app"}'
    )
    expect(screen.queryByTestId("readiness-stub")).toBeNull()
    expect(screen.queryByTestId("trust-control-stub")).toBeNull()

    fireEvent.click(screen.getByTestId("ssh-squad-footer-retry"))
    await waitFor(() =>
      expect(screen.getByTestId("ssh-squad-footer-outcome")).toHaveAttribute(
        "data-outcome",
        "host_unreachable"
      )
    )
    expect(mockResume).toHaveBeenCalledWith({
      parked: expect.objectContaining({
        runId: "run-1",
        executionRunId: "execution:team:run-1",
        binding: BINDING,
        interruptId: "rev-1",
      }),
      hostProfile: "desktop",
      surface: SSH_SQUAD_FOOTER_SURFACE,
    })
    mockResume.mockResolvedValue("resumed")
    fireEvent.click(screen.getByTestId("ssh-squad-footer-retry"))
    await waitFor(() =>
      expect(screen.getByTestId("ssh-squad-footer-outcome")).toHaveTextContent(
        "squads.sshWorkspace.waiting.outcomes.resumed"
      )
    )
  })

  it("offers the trust control when the folder is no longer trusted", async () => {
    mockListRuns.mockResolvedValue([parkedRun("ssh_workspace_untrusted")])
    renderFooter()
    await screen.findByTestId("ssh-squad-footer-waiting")
    expect(screen.getByTestId("trust-control-stub")).toBeInTheDocument()
  })

  it("treats a resume that throws as not resumable", async () => {
    mockListRuns.mockResolvedValue([parkedRun()])
    mockResume.mockRejectedValue(new Error("gate down"))
    renderFooter()
    fireEvent.click(await screen.findByTestId("ssh-squad-footer-retry"))
    await waitFor(() =>
      expect(screen.getByTestId("ssh-squad-footer-outcome")).toHaveAttribute(
        "data-outcome",
        "not_resumable"
      )
    )
  })

  it("opens the folder's agent changes over the host's Git", async () => {
    renderFooter()
    fireEvent.click(await screen.findByTestId("ssh-squad-footer-changes"))
    await screen.findByTestId("agent-changes-stub")
    expect(mockCreateChannel).toHaveBeenCalledWith(BINDING)
    expect(mockCreateHost).toHaveBeenCalledWith(
      { channel: BINDING },
      expect.objectContaining({ isSensitivePath: expect.any(Function) })
    )
    const options = mockCreateHost.mock.calls[0]![1] as {
      workspace: (id: string) => unknown
      ownerId: () => Promise<string | null>
    }
    expect(options.workspace("anything")).toBeNull()
    await expect(options.ownerId()).resolves.toBe("desktop-id")
    expect(viewProps.at(-1)).toMatchObject({
      rootDir: "/srv/app",
      projectId: null,
      host: { host: true },
      service: { service: true },
    })
    expect(screen.getByTestId("ssh-squad-footer-changes-sheet")).toHaveTextContent(
      'squads.sshWorkspace.changes.title:{"host":"Build box"}'
    )
  })
})
