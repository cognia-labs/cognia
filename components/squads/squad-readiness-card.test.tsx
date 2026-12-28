/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string, values?: Record<string, unknown>) =>
    values ? `${ns}.${key}:${JSON.stringify(values)}` : `${ns}.${key}`,
}))
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

let readiness: {
  ready: boolean
  loading: boolean
  blockers: Array<{ code: string; action?: string; detail?: Record<string, unknown> }>
  evaluatedAt: number
} = { ready: true, loading: false, blockers: [], evaluatedAt: 1 }
let readinessOptions: Array<{ remoteWorkspace?: unknown; refreshKey?: number } | undefined> = []
jest.mock("@/hooks/squads/use-squad-readiness", () => ({
  useSquadReadiness: (
    _id: string,
    options?: { remoteWorkspace?: unknown; refreshKey?: number }
  ) => {
    readinessOptions.push(options)
    return readiness
  },
}))

// The SSH workspace seams (ADR-0082, 2026-12-17 amendment).
let trustState = "trusted"
jest.mock("@/hooks/terminal/use-ssh-workspace-trust", () => ({
  useSshWorkspaceTrust: () => ({
    trust: { state: trustState },
    profile: { id: "box", name: "Build box", host: "box.example" },
  }),
}))
jest.mock("@/components/terminal/ssh-workspace/ssh-workspace-trust-control", () => ({
  SshWorkspaceTrustControl: ({ binding }: { binding: { remoteRoot: string } }) => (
    <span data-testid="ssh-trust-control-stub">{binding.remoteRoot}</span>
  ),
}))
const mockCreateSshWorkspaceGit = jest.fn((binding: unknown) => ({ channelFor: binding }))
const mockInitSshWorkspaceRepository = jest.fn(async (..._args: unknown[]) => ({
  initialized: true,
}))
jest.mock("@/lib/terminal/ssh-workspace-git", () => ({
  createSshWorkspaceGit: (binding: unknown) => mockCreateSshWorkspaceGit(binding),
  initSshWorkspaceRepository: (...args: unknown[]) => mockInitSshWorkspaceRepository(...args),
}))
let trustListeners: Array<() => void> = []
jest.mock("@/lib/workspace/remote-trust", () => ({
  onRemoteTrustChange: (listener: () => void) => {
    trustListeners.push(listener)
    return () => {
      trustListeners = trustListeners.filter((other) => other !== listener)
    }
  },
}))
const mockToastSuccess = jest.fn()
const mockToastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (message: string) => mockToastSuccess(message),
    error: (message: string) => mockToastError(message),
  },
}))

let environments: Array<{ id: string; name: string; isEnabled: boolean; policy?: unknown }> = []
const listProjectEnvironments = jest.fn(async () => environments)
const listProjectEnvironmentVersions = jest.fn(async (_id: string) => [] as unknown[])
const createProjectEnvironmentVersion = jest.fn(async (env: { id: string }) => ({
  id: `${env.id}:v1`,
  environmentId: env.id,
  name: "Default",
}))
type SaveInput = { environment: Record<string, unknown>; baseRevision: number | null }
const stored = async ({ environment }: SaveInput) => ({
  ok: true,
  environment: { ...environment, revision: 1 },
})
const saveHere = jest.fn(stored)
const saveEnvironment = jest.fn(stored)
jest.mock("@/lib/workspace/environment-writes", () => ({
  saveEnvironment: (input: SaveInput) => saveEnvironment(input),
}))
let mockDrivesAnotherHost = false
jest.mock("@/lib/tauri/transport-routing", () => ({
  ...jest.requireActual("@/lib/tauri/transport-routing"),
  isRemoteHostActive: () => mockDrivesAnotherHost,
}))
jest.mock("@/lib/db/project-environments", () => ({
  listProjectEnvironments: (...a: unknown[]) => listProjectEnvironments(...(a as [])),
  listProjectEnvironmentVersions: (id: string) => listProjectEnvironmentVersions(id),
  createProjectEnvironmentVersion: (...a: unknown[]) =>
    createProjectEnvironmentVersion(...(a as [{ id: string }])),
  saveProjectEnvironment: (input: SaveInput) => saveHere(input),
  versionMatchesEnvironment: jest.requireActual("@/lib/db/project-environments")
    .versionMatchesEnvironment,
}))
jest.mock("@/hooks/data/use-client-live-query", () => ({
  useClientLiveQuery: (query: () => Promise<unknown>, deps: unknown[], initial: unknown) => {
    const React = jest.requireActual("react") as typeof import("react")
    const [value, setValue] = React.useState<unknown>(initial)
    React.useEffect(() => {
      let live = true
      void Promise.resolve(query()).then((next) => {
        if (live) setValue(next)
      })
      return () => {
        live = false
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, deps)
    return value
  },
}))

import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { useProjectStore } from "@/stores/project/project-store"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import { SquadReadinessCard } from "./squad-readiness-card"

const team = {
  id: "t1",
  projectId: "ws-1",
  name: "T",
  description: "",
  task: "",
  status: "idle",
  config: {},
  leadId: "lead",
  teammateIds: ["lead"],
  taskIds: [],
  messageIds: [],
  progress: 0,
  totalTokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  createdAt: new Date(),
} as unknown as AgentTeam

beforeEach(() => {
  useAgentTeamStore.getState().reset()
  useAgentTeamStore.getState().upsertTeam(team)
  useProjectStore.setState({
    activeProjectId: "ws-1",
    projects: [{ id: "ws-1", name: "Work", roots: [{ path: "/repo", isPrimary: true }] }],
  } as never)
  environments = []
  readinessOptions = []
  trustState = "trusted"
  trustListeners = []
  jest.clearAllMocks()
})

describe("SquadReadinessCard", () => {
  it("says a ready Squad is ready and names its bindings", async () => {
    readiness = { ready: true, loading: false, blockers: [], evaluatedAt: 1 }
    useAgentTeamStore.getState().updateTeam("t1", {
      config: {
        repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
        environmentRef: { environmentId: "env-1", versionId: "env-1:v1" },
      } as never,
    })
    listProjectEnvironmentVersions.mockResolvedValueOnce([{ id: "env-1:v1", name: "Dev" }])
    render(<SquadReadinessCard squadId="t1" />)
    expect(screen.getByTestId("squad-readiness")).toHaveAttribute("data-ready", "true")
    expect(screen.getByTestId("squad-readiness-ready")).toBeInTheDocument()
    expect(screen.getByText(/bound.repository:.*\/repo/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText(/bound.environment:.*Dev/)).toBeInTheDocument())
  })

  it("renders every blocker through i18n with its detail, never raw codes as copy", () => {
    readiness = {
      ready: false,
      loading: false,
      blockers: [
        { code: "no_teammates", action: "add_teammate" },
        {
          code: "environment_unenforceable",
          action: "configure_environment",
          detail: { missingCapabilities: ["sandbox", "network_policy"] },
        },
        { code: "host_unavailable", action: "open_on_host" },
      ],
      evaluatedAt: 1,
    }
    render(<SquadReadinessCard squadId="t1" />)
    expect(screen.getByTestId("squad-readiness")).toHaveAttribute("data-ready", "false")
    expect(screen.getByTestId("squad-readiness-blocked")).toHaveTextContent('"count":3')
    expect(screen.getByText(/blockers.no_teammates/)).toBeInTheDocument()
    expect(
      screen.getByText(/blockers.environment_unenforceable:.*sandbox, network_policy/)
    ).toBeInTheDocument()
    expect(screen.getByTestId("squad-readiness-add-teammate")).toHaveAttribute(
      "href",
      expect.stringContaining("section=squads")
    )
    // The host blocker's sentence says where to go; there is no pretend button.
    expect(screen.getByText(/blockers.host_unavailable/)).toBeInTheDocument()
    expect(screen.queryByTestId("squad-readiness-open-on-host")).not.toBeInTheDocument()
    expect(screen.queryByText(/actions.openOnHost/)).not.toBeInTheDocument()
  })

  it("names the member a binding blocker is about and links to where its fix lives", () => {
    useAgentTeamStore.setState((state) => ({
      teammates: { ...state.teammates, m1: { id: "m1", name: "Writer" } as never },
    }))
    readiness = {
      ready: false,
      loading: false,
      blockers: [
        {
          code: "member_binding_invalid",
          action: "configure_provider",
          detail: {
            teammateIds: ["m1"],
            binding: {
              issue: "deployment_disabled",
              deploymentRef: "openai",
              providerId: "openai",
            },
          },
        },
        {
          code: "member_binding_invalid",
          action: "configure_routing",
          detail: { teammateIds: ["gone"], binding: { issue: "role_unresolved", role: "fast" } },
        },
        {
          code: "member_binding_invalid",
          action: "configure_teammates",
          detail: { teammateIds: ["m1"], binding: { issue: "pool_empty" } },
        },
      ],
      evaluatedAt: 1,
    }
    render(<SquadReadinessCard squadId="t1" />)
    const items = screen.getAllByText(/blockers.member_binding_invalid/)
    expect(items).toHaveLength(3)
    expect(items[0]).toHaveTextContent('"member":"Writer"')
    expect(items[0]).toHaveTextContent(/bindingIssues.deployment_disabled.*openai/)
    // A member no longer on the roster still gets a sentence.
    expect(items[1]).toHaveTextContent("squads.readiness.memberFallback")
    expect(items[1]).toHaveTextContent(/bindingIssues.role_unresolved.*\\"hasProvider\\":\\"no\\"/)
    expect(screen.getByTestId("squad-readiness-configure_provider")).toHaveAttribute(
      "href",
      "/settings?section=ai-connections&provider=openai"
    )
    expect(screen.getByTestId("squad-readiness-configure_routing")).toHaveAttribute(
      "href",
      "/settings?section=ai-connections&providerWorkspace=routing"
    )
    expect(screen.getByTestId("squad-readiness-configure_teammates")).toHaveAttribute(
      "href",
      expect.stringContaining("focus=squad-roster")
    )
  })

  it("binds the active workspace root as the primary repository in one click", () => {
    readiness = {
      ready: false,
      loading: false,
      blockers: [{ code: "missing_primary_repository", action: "configure_repository" }],
      evaluatedAt: 1,
    }
    render(<SquadReadinessCard squadId="t1" />)
    fireEvent.click(screen.getByTestId("squad-readiness-bind-repository"))
    expect(useAgentTeamStore.getState().teams.t1?.config.repositories).toEqual([
      { id: "primary", role: "primary", path: "/repo", writable: true },
    ])
  })

  it("binds an existing environment's latest version", async () => {
    readiness = {
      ready: false,
      loading: false,
      blockers: [{ code: "missing_environment_ref", action: "configure_environment" }],
      evaluatedAt: 1,
    }
    environments = [{ id: "env-1", name: "Dev", isEnabled: true }]
    listProjectEnvironmentVersions.mockResolvedValue([
      {
        id: "env-1:v3",
        environmentId: "env-1",
        name: "Dev",
        policy: { requiredRuntimeCapabilities: [] },
      },
    ])
    render(<SquadReadinessCard squadId="t1" />)
    await waitFor(() => screen.getByTestId("squad-readiness-bind-environment"))
    fireEvent.click(screen.getByTestId("squad-readiness-bind-environment"))
    await waitFor(() =>
      expect(useAgentTeamStore.getState().teams.t1?.config.environmentRef).toEqual({
        environmentId: "env-1",
        versionId: "env-1:v3",
      })
    )
    expect(createProjectEnvironmentVersion).not.toHaveBeenCalled()
  })

  it("snapshots a new version when the environment changed since its latest one", async () => {
    readiness = {
      ready: false,
      loading: false,
      blockers: [{ code: "missing_environment_ref", action: "configure_environment" }],
      evaluatedAt: 1,
    }
    environments = [
      {
        id: "env-1",
        name: "Dev",
        isEnabled: true,
        setupReuse: { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: ["node_modules"] },
      } as (typeof environments)[number],
    ]
    listProjectEnvironmentVersions.mockResolvedValue([
      {
        id: "env-1:v3",
        environmentId: "env-1",
        name: "Dev",
        policy: { requiredRuntimeCapabilities: [] },
      },
    ])
    render(<SquadReadinessCard squadId="t1" />)
    await waitFor(() => screen.getByTestId("squad-readiness-bind-environment"))
    fireEvent.click(screen.getByTestId("squad-readiness-bind-environment"))
    await waitFor(() =>
      expect(useAgentTeamStore.getState().teams.t1?.config.environmentRef).toEqual({
        environmentId: "env-1",
        versionId: "env-1:v1",
      })
    )
    expect(createProjectEnvironmentVersion).toHaveBeenCalledTimes(1)
  })

  it("creates a default environment when the workspace has none, then binds it", async () => {
    readiness = {
      ready: false,
      loading: false,
      blockers: [{ code: "missing_environment_ref", action: "configure_environment" }],
      evaluatedAt: 1,
    }
    render(<SquadReadinessCard squadId="t1" />)
    fireEvent.click(screen.getByTestId("squad-readiness-create-environment"))
    await waitFor(() => expect(saveEnvironment).toHaveBeenCalledTimes(1))
    expect(saveEnvironment.mock.calls[0]![0]).toMatchObject({
      environment: { projectId: "ws-1", policy: { requiredRuntimeCapabilities: [] } },
      baseRevision: null,
    })
    expect(saveHere).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(useAgentTeamStore.getState().teams.t1?.config.environmentRef?.environmentId).toMatch(
        /^env_/
      )
    )
    expect(screen.getByTestId("squad-readiness-open-environments")).toHaveAttribute(
      "href",
      "/workspace?tab=environments"
    )
  })

  it("creates it here while another Host is driven, because the Squad runs here", async () => {
    readiness = {
      ready: false,
      loading: false,
      blockers: [{ code: "missing_environment_ref", action: "configure_environment" }],
      evaluatedAt: 1,
    }
    mockDrivesAnotherHost = true
    render(<SquadReadinessCard squadId="t1" />)
    fireEvent.click(screen.getByTestId("squad-readiness-create-environment"))
    await waitFor(() => expect(saveHere).toHaveBeenCalledTimes(1))
    expect(saveEnvironment).not.toHaveBeenCalled()
    mockDrivesAnotherHost = false
  })

  it("waits for the Host's owner, then creates and binds the same environment", async () => {
    readiness = {
      ready: false,
      loading: false,
      blockers: [{ code: "missing_environment_ref", action: "configure_environment" }],
      evaluatedAt: 1,
    }
    saveEnvironment.mockRejectedValueOnce(new HostConsentRequiredError("consent", "P4R9"))
    render(<SquadReadinessCard squadId="t1" />)
    fireEvent.click(screen.getByTestId("squad-readiness-create-environment"))
    const notice = await screen.findByTestId("host-approval-notice")
    expect(notice).toHaveTextContent("P4R9")
    expect(mockToastError).not.toHaveBeenCalled()
    fireEvent.click(within(notice).getByRole("button"))
    await waitFor(() =>
      expect(useAgentTeamStore.getState().teams.t1?.config.environmentRef?.environmentId).toMatch(
        /^env_/
      )
    )
    expect(saveEnvironment.mock.calls[1]).toEqual(saveEnvironment.mock.calls[0])
  })

  it("renders nothing for an unknown Squad", () => {
    const { container } = render(<SquadReadinessCard squadId="nope" />)
    expect(container).toBeEmptyDOMElement()
  })

  /**
   * Both hosts give it a titled section already, so its own frame and its own
   * "Readiness" heading said the same word twice inside a box.
   */
  it("carries no frame and no title of its own", () => {
    render(<SquadReadinessCard squadId="t1" />)
    const card = screen.getByTestId("squad-readiness")
    expect(card.className).not.toMatch(/\bborder\b/)
    expect(screen.queryByText("title")).not.toBeInTheDocument()
  })

  /** The overview already holds the answer; reading it again doubled the query. */
  it("renders readiness its host passes in instead of reading its own", () => {
    readiness = { ready: true, loading: false, blockers: [], evaluatedAt: 1 }
    render(
      <SquadReadinessCard
        squadId="t1"
        readiness={{
          ready: false,
          loading: false,
          blockers: [{ code: "no_teammates", action: "add_teammate" }],
          evaluatedAt: 2,
        }}
      />
    )
    expect(screen.getByTestId("squad-readiness")).toHaveAttribute("data-ready", "false")
    expect(screen.getByText(/blockers.no_teammates/)).toBeInTheDocument()
  })

  describe("adding a teammate", () => {
    beforeEach(() => {
      readiness = {
        ready: false,
        loading: false,
        blockers: [{ code: "no_teammates", action: "add_teammate" }],
        evaluatedAt: 1,
      }
    })

    /** From `/squads` it lands on the roster in Settings, not the top of the pane. */
    it("links to the roster in Settings by default", () => {
      render(<SquadReadinessCard squadId="t1" />)
      const link = screen.getByTestId("squad-readiness-add-teammate")
      expect(link).toHaveAttribute("href", expect.stringContaining("focus=squad-roster"))
      expect(link).toHaveAttribute("href", expect.stringContaining("squadTab=squad%3At1"))
    })

    /** In Settings the roster is on the same pane; a link there only reloaded it. */
    it("acts in place when its host can", async () => {
      const onAddTeammate = jest.fn()
      render(<SquadReadinessCard squadId="t1" onAddTeammate={onAddTeammate} />)
      const button = screen.getByTestId("squad-readiness-add-teammate")
      expect(button.tagName).toBe("BUTTON")
      fireEvent.click(button)
      expect(onAddTeammate).toHaveBeenCalled()
    })
  })

  describe("in a lightweight SSH workspace", () => {
    const BINDING = { kind: "ssh" as const, profileId: "box", remoteRoot: "/srv/app" }
    const lastRefreshKey = () => readinessOptions[readinessOptions.length - 1]?.refreshKey

    it("judges the folder, names it, and offers the trust control for a restricted one", () => {
      readiness = {
        ready: false,
        loading: false,
        blockers: [
          {
            code: "remote_workspace_untrusted",
            action: "trust_remote_folder",
            detail: { trustState: "restricted" },
          },
        ],
        evaluatedAt: 1,
      }
      render(<SquadReadinessCard squadId="t1" remoteWorkspace={BINDING} />)
      expect(readinessOptions[0]).toMatchObject({ remoteWorkspace: BINDING, refreshKey: 0 })
      expect(screen.getByTestId("squad-readiness-remote-folder")).toHaveTextContent(
        '"folder":"/srv/app"'
      )
      expect(screen.getByTestId("ssh-trust-control-stub")).toHaveTextContent("/srv/app")
      expect(screen.queryByTestId("squad-readiness-init-repository")).toBeNull()
      // Trusting the folder (here or anywhere) re-reads readiness.
      act(() => trustListeners.forEach((listener) => listener()))
      expect(lastRefreshKey()).toBe(1)
    })

    it("initializes a folder that is not a repository only after a confirmation, once trusted", async () => {
      readiness = {
        ready: false,
        loading: false,
        blockers: [{ code: "remote_not_git_repository", action: "init_remote_repository" }],
        evaluatedAt: 1,
      }
      trustState = "restricted"
      const { rerender } = render(<SquadReadinessCard squadId="t1" remoteWorkspace={BINDING} />)
      expect(screen.getByTestId("squad-readiness-init-repository")).toBeDisabled()
      expect(screen.getByText("squads.readiness.initDialog.trustFirst")).toBeInTheDocument()

      trustState = "trusted"
      rerender(<SquadReadinessCard squadId="t1" remoteWorkspace={{ ...BINDING }} />)
      const open = screen.getByTestId("squad-readiness-init-repository")
      expect(open).toBeEnabled()
      fireEvent.click(open)
      // The confirmation names the host and the folder; nothing ran yet.
      expect(screen.getByTestId("squad-readiness-init-dialog")).toHaveTextContent(
        'squads.readiness.initDialog.description:{"folder":"/srv/app","host":"Build box"}'
      )
      expect(mockInitSshWorkspaceRepository).not.toHaveBeenCalled()
      const before = lastRefreshKey() ?? 0
      fireEvent.click(screen.getByTestId("squad-readiness-init-confirm"))
      await waitFor(() => expect(mockInitSshWorkspaceRepository).toHaveBeenCalledTimes(1))
      const { isSensitiveResourcePath } = await import("@/lib/task-workspace/run-changes")
      expect(mockCreateSshWorkspaceGit).toHaveBeenCalledWith(BINDING)
      expect(mockInitSshWorkspaceRepository).toHaveBeenCalledWith(
        { channelFor: BINDING },
        { exclude: isSensitiveResourcePath }
      )
      await waitFor(() =>
        expect(mockToastSuccess).toHaveBeenCalledWith(
          'squads.readiness.initDialog.done:{"folder":"/srv/app"}'
        )
      )
      expect(lastRefreshKey()).toBe(before + 1)
    })

    it("reports an initialization that failed and checks the folder again", async () => {
      readiness = {
        ready: false,
        loading: false,
        blockers: [{ code: "remote_repository_no_commit", action: "init_remote_repository" }],
        evaluatedAt: 1,
      }
      mockInitSshWorkspaceRepository.mockRejectedValueOnce(new Error("disk full"))
      render(<SquadReadinessCard squadId="t1" remoteWorkspace={BINDING} />)
      fireEvent.click(screen.getByTestId("squad-readiness-init-repository"))
      fireEvent.click(screen.getByTestId("squad-readiness-init-confirm"))
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith(
          'squads.readiness.initDialog.failed:{"reason":"disk full"}'
        )
      )
    })

    it("offers to check again for what is cleared on the host, and never init for a nested folder", () => {
      readiness = {
        ready: false,
        loading: false,
        blockers: [
          {
            code: "remote_not_repository_root",
            detail: { topLevel: "/srv" },
          },
        ],
        evaluatedAt: 1,
      }
      render(<SquadReadinessCard squadId="t1" remoteWorkspace={BINDING} />)
      expect(
        screen.getByText(
          /blockers.remote_not_repository_root:.*"topLevel":"\/srv".*"hasTopLevel":"yes"/
        )
      ).toBeInTheDocument()
      expect(screen.queryByTestId("squad-readiness-init-repository")).toBeNull()
      fireEvent.click(screen.getByTestId("squad-readiness-check-again"))
      expect(lastRefreshKey()).toBe(1)
    })

    it("sends members and delivery a folder cannot carry to the Squad's settings", () => {
      readiness = {
        ready: false,
        loading: false,
        blockers: [
          { code: "remote_external_member", action: "configure_teammates" },
          { code: "remote_github_delivery", action: "configure_delivery" },
        ],
        evaluatedAt: 1,
      }
      render(<SquadReadinessCard squadId="t1" remoteWorkspace={BINDING} />)
      expect(screen.getByTestId("squad-readiness-configure_teammates")).toHaveAttribute(
        "href",
        expect.stringContaining("focus=squad-roster")
      )
      expect(screen.getByTestId("squad-readiness-configure_delivery")).toHaveAttribute(
        "href",
        expect.stringContaining("squadTab=squad%3At1")
      )
    })

    it("stays quiet while loading or ready when its host asks, and speaks up when blocked", () => {
      readiness = { ready: true, loading: false, blockers: [], evaluatedAt: 1 }
      const { container, rerender } = render(
        <SquadReadinessCard squadId="t1" remoteWorkspace={BINDING} quietWhenReady />
      )
      expect(container).toBeEmptyDOMElement()
      readiness = { ready: false, loading: true, blockers: [], evaluatedAt: 1 }
      rerender(<SquadReadinessCard squadId="t1" remoteWorkspace={BINDING} quietWhenReady />)
      expect(container).toBeEmptyDOMElement()
      readiness = {
        ready: false,
        loading: false,
        blockers: [{ code: "remote_host_unreachable" }],
        evaluatedAt: 1,
      }
      rerender(<SquadReadinessCard squadId="t1" remoteWorkspace={BINDING} quietWhenReady />)
      expect(screen.getByTestId("squad-readiness-blocked")).toBeInTheDocument()
    })
  })
})
