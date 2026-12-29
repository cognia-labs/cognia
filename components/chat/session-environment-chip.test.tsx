import { fireEvent, render, screen } from "@testing-library/react"

// The SSH workspace's trust as the chip reads it: no binding, no answer.
type MockTrustView = {
  profile: { id: string; name: string } | null
  profileProblem: null
  trust: { state: string; key: string | null; fingerprints: string[] } | null
  pending: boolean
  error: string | null
  refresh: () => void
  trustFolder: () => Promise<boolean>
  revokeFolder: () => Promise<boolean>
}
const mockTrustFolder = jest.fn(async () => true)
let mockTrustView: MockTrustView
const trustBindings: unknown[] = []
jest.mock("@/hooks/terminal/use-ssh-workspace-trust", () => ({
  useSshWorkspaceTrust: (binding: unknown) => {
    trustBindings.push(binding)
    return mockTrustView
  },
}))

const mockRun = jest.fn()
jest.mock("@/hooks/chat/use-session-run-place", () => ({
  useSessionRunPlace: (session: unknown) => mockRun(session),
}))
const mockSandbox = jest.fn()
jest.mock("@/hooks/sandbox/use-chat-sandbox-state", () => ({
  useChatSandboxState: () => mockSandbox(),
}))
jest.mock("@/lib/data-hooks/context", () => ({ useCharacter: () => undefined }))
jest.mock("@/components/chat/session-environment-choice", () => ({
  SessionEnvironmentChoice: (props: { projectId: string; disabled: boolean }) => (
    <div data-testid="choice" data-disabled={props.disabled}>
      {props.projectId}
    </div>
  ),
}))
jest.mock("@/hooks/companion/use-paired-host-name", () => ({ usePairedHostName: () => undefined }))
jest.mock("@/components/devices/execution-host-switcher", () => ({
  useExecutionHostTargets: () => ({ hosts: [{ id: "mini", label: "mac-mini" }] }),
  executionHostOriginLabel: () => "mac-mini",
}))

import type { ChatSession } from "@cognia/agent-config-types"
import type { SandboxForecast } from "@/lib/sandbox/run-forecast"
import type { SessionRunPlace } from "@/hooks/chat/use-session-run-place"

import { SessionEnvironmentChip } from "./session-environment-chip"

const sessionWith = (executionContext: unknown) =>
  ({ id: "s", title: "", createdAt: 0, updatedAt: 0, executionContext }) as unknown as ChatSession

const inApp = sessionWith({ location: "local", projectId: "app", projectRoot: "/repo" })
const onMini = { kind: "remote", hostId: "mini" } as const
const inContainer: SandboxForecast = {
  kind: "placed",
  target: { kind: "local", reason: "requested" },
  tier: "gvisor",
  image: "Node",
  imageFrom: "deployment-default",
  size: "Standard",
  network: "on",
  specDigest: "digest",
  notices: [],
}
const onProvider: SandboxForecast = {
  ...inContainer,
  target: { kind: "remote", providerId: "k8s", reason: "requested" },
  provider: "Shanghai cluster",
  tier: "vm",
}

function runIs(run: Partial<SessionRunPlace>, host = { alwaysOn: true, multiTenant: false }) {
  mockRun.mockReturnValue({
    origin: { kind: "local" },
    reach: "ok",
    external: true,
    loading: false,
    refresh: jest.fn(),
    ...(run.expected && { forecast: { host, next: run.expected } }),
    ...run,
  })
}

function openCard(session = inApp) {
  render(<SessionEnvironmentChip session={session} onManage={jest.fn()} />)
  fireEvent.click(screen.getByTestId("session-environment-chip"))
}
const place = () => screen.getByTestId("session-environment-placement")

function noTrust(): MockTrustView {
  return {
    profile: null,
    profileProblem: null,
    trust: null,
    pending: false,
    error: null,
    refresh: jest.fn(),
    trustFolder: mockTrustFolder,
    revokeFolder: jest.fn(async () => true),
  }
}

beforeEach(() => {
  runIs({ external: false, expected: { kind: "off" } }, { alwaysOn: false, multiTenant: false })
  mockSandbox.mockReturnValue({ state: "off", decidedByHost: false })
  mockTrustView = noTrust()
  trustBindings.length = 0
  mockTrustFolder.mockClear()
})

describe("SessionEnvironmentChip", () => {
  it("shows the managed root and base, then opens environment management", async () => {
    const onManage = jest.fn()
    render(
      <SessionEnvironmentChip
        session={sessionWith({
          location: "managedWorktree",
          projectId: "project-1",
          projectRoot: "/repo",
          branch: "feature/workspace",
          execution: {
            mode: "managed",
            base: { kind: "remoteDefault" },
            roots: [
              {
                logicalRootId: "root-1",
                role: "primary",
                aliasPath: "/tmp/cognia/workspace-1",
              },
            ],
          },
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
          lifecycle: { state: "active", createdAt: 1, updatedAt: 2, pinned: false },
        })}
        onManage={onManage}
      />
    )

    fireEvent.click(screen.getByLabelText("Worktree execution environment"))
    expect(await screen.findByText("/tmp/cognia/workspace-1")).toBeInTheDocument()
    expect(screen.getByText("Remote default")).toBeInTheDocument()
    expect(screen.getByText("feature/workspace")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Manage environment" }))
    expect(onManage).toHaveBeenCalledTimes(1)
  })

  it("surfaces a conflict state in the persistent chip", () => {
    render(
      <SessionEnvironmentChip
        session={sessionWith({
          location: "managedWorktree",
          projectId: "project-1",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
          lifecycle: { state: "conflict", createdAt: 1, updatedAt: 2, pinned: false },
        })}
        onManage={jest.fn()}
      />
    )

    expect(screen.getByLabelText("Worktree execution environment")).toHaveClass("text-destructive")
  })
  it("never names the source checkout for a managed workspace that is not on this device", async () => {
    // `worktreePath` is a legacy mirror the bundle path no longer writes, and
    // `projectRoot` is stripped from managed sync rows — reading either made
    // the chip name a directory this device does not have.
    render(
      <SessionEnvironmentChip
        session={sessionWith({
          location: "managedWorktree",
          workspaceBinding: { kind: "managed", workspaceId: "workspace-9" },
          managedWorkspace: { availability: "missing-on-device" },
          projectId: "project-1",
          projectRoot: "/repo",
          worktreePath: "/stale/worktree",
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-9" },
        })}
        onManage={jest.fn()}
      />
    )

    fireEvent.click(screen.getByLabelText("Worktree execution environment"))
    expect(screen.queryByText("/stale/worktree")).not.toBeInTheDocument()
    expect(screen.queryByText("/repo")).not.toBeInTheDocument()
  })

  it("prefers the leased alias over the legacy worktreePath mirror", async () => {
    render(
      <SessionEnvironmentChip
        session={sessionWith({
          location: "managedWorktree",
          projectId: "project-1",
          projectRoot: "/repo",
          worktreePath: "/stale/worktree",
          execution: {
            mode: "managed",
            base: { kind: "workingState" },
            roots: [{ logicalRootId: "root-1", role: "primary", aliasPath: "/bundles/alias" }],
          },
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        })}
        onManage={jest.fn()}
      />
    )

    fireEvent.click(screen.getByLabelText("Worktree execution environment"))
    expect(await screen.findByText("/bundles/alias")).toBeInTheDocument()
    expect(screen.queryByText("/stale/worktree")).not.toBeInTheDocument()
  })

  it("is a real button, so it is reachable by keyboard on either device", () => {
    render(
      <SessionEnvironmentChip
        session={sessionWith({
          location: "local",
          projectId: "p",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        })}
        onManage={jest.fn()}
      />
    )

    expect(screen.getByTestId("session-environment-chip").tagName).toBe("BUTTON")
  })

  it("derives lightweight SSH placement from the conversation's binding, with its trust (D1.2, D3.4)", async () => {
    mockSandbox.mockReturnValue({ state: "ssh", decidedByHost: false })
    mockTrustView = {
      ...noTrust(),
      profile: { id: "ssh-1", name: "prod-bastion" },
      trust: { state: "restricted", key: "k", fingerprints: ["SHA256:a"] },
    }
    render(
      <SessionEnvironmentChip
        session={sessionWith({
          location: "local",
          projectId: "",
          projectRoot: "",
          workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        })}
        onManage={jest.fn()}
      />
    )

    const trigger = screen.getByTestId("session-environment-chip")
    expect(trigger).toHaveAttribute("data-placement", "lightweight-ssh")
    expect(trigger).toHaveAttribute("data-isolation", "no-sandbox-ssh")
    expect(trigger).toHaveAttribute("data-trust-state", "restricted")
    expect(trigger).toHaveTextContent("SSH workspace · app")
    expect(screen.getByTestId("session-environment-restricted")).toHaveTextContent("Restricted")
    expect(trustBindings.at(-1)).toMatchObject({ profileId: "ssh-1", remoteRoot: "/srv/app" })

    fireEvent.click(trigger)
    expect(screen.queryByTestId("choice")).toBeNull()
    expect(await screen.findByTestId("session-environment-placement")).toHaveTextContent(
      "Lightweight SSH · prod-bastion"
    )
    expect(screen.getByTestId("session-environment-isolation-badge")).toHaveTextContent(
      "No Sandbox · Shell-Equivalent"
    )
    expect(screen.getByText("/srv/app")).toBeInTheDocument()
    // Worktree management is this device's; the remote folder's trust is changed here instead.
    expect(screen.queryByRole("button", { name: "Manage environment" })).toBeNull()
    fireEvent.click(screen.getByTestId("ssh-workspace-trust-folder"))
    expect(mockTrustFolder).toHaveBeenCalled()
    expect(screen.getByTestId("session-environment-devices-link")).toHaveAttribute(
      "href",
      "/devices"
    )
  })

  it("drops the restricted mark once the folder is trusted", () => {
    mockTrustView = {
      ...noTrust(),
      profile: { id: "ssh-1", name: "prod-bastion" },
      trust: { state: "trusted", key: "k", fingerprints: ["SHA256:a"] },
    }
    render(
      <SessionEnvironmentChip
        session={sessionWith({
          location: "local",
          projectId: "",
          projectRoot: "",
          workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        })}
        onManage={jest.fn()}
      />
    )
    expect(screen.getByTestId("session-environment-chip")).toHaveAttribute(
      "data-trust-state",
      "trusted"
    )
    expect(screen.queryByTestId("session-environment-restricted")).toBeNull()
  })

  it("reads no SSH trust for a local conversation", () => {
    render(
      <SessionEnvironmentChip
        session={sessionWith({
          location: "local",
          projectId: "p",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "task-1", workspaceKey: "workspace-1" },
        })}
        onManage={jest.fn()}
      />
    )
    const trigger = screen.getByTestId("session-environment-chip")
    expect(trigger).toHaveAttribute("data-placement", "local")
    expect(trigger).not.toHaveAttribute("data-trust-state")
    expect(trustBindings.every((binding) => binding === null)).toBe(true)
  })
})

describe("where the conversation's turns run", () => {
  it("shows the Host's forecast as one until a run has started", () => {
    runIs({ origin: onMini, expected: inContainer })
    openCard()
    expect(place()).toHaveTextContent("Container on mac-mini")
    expect(screen.getByText("mac-mini, always-on Host")).toBeInTheDocument()
    expect(screen.getByText(/^Expected\./)).toBeInTheDocument()
    expect(screen.getByTestId("session-environment-isolation-badge")).toHaveTextContent(
      "gVisor isolation"
    )
    expect(screen.getByTestId("session-environment-chip")).toHaveAttribute(
      "data-placement",
      "remote-host"
    )
  })

  it("then shows what the Host reported, by the provider's name", () => {
    runIs({
      expected: onProvider,
      actual: { kind: "sandbox", provider: "k8s", tier: "vm" },
    })
    openCard()
    expect(place()).toHaveTextContent("Shanghai cluster")
    expect(screen.getByText(/^Actual result/)).toBeInTheDocument()
    expect(screen.queryByText(/goes somewhere else/)).toBeNull()
  })

  it("says why the report differs from the forecast", () => {
    runIs({
      expected: inContainer,
      actual: { kind: "process", fallback: "sandbox_fallback_daemon_unreachable" },
    })
    openCard()
    expect(place()).toHaveTextContent("Host process on this computer")
    expect(screen.getByText(/The container daemon was unreachable/)).toBeInTheDocument()
    expect(
      screen.getByText(/goes somewhere else: Runs in a container on this computer/)
    ).toBeInTheDocument()
    expect(screen.getByTestId("session-environment-isolation-badge")).toHaveTextContent(
      "Host process"
    )
  })

  it("marks a conversation that cannot run, whatever its last run did", () => {
    runIs({
      expected: {
        kind: "refused",
        code: "environment_unavailable",
        detail: { environment: "Old" },
        notices: [],
      },
      actual: { kind: "process" },
    })
    openCard()
    expect(screen.getByTestId("session-environment-blocked")).toBeInTheDocument()
    expect(place()).toHaveTextContent("Cannot run")
    expect(screen.getByText(/“Old” is disabled or no longer exists/)).toBeInTheDocument()
    expect(screen.getByTestId("choice")).toHaveAttribute("data-disabled", "false")
  })

  it.each([
    ["unreachable", /Cannot reach mac-mini/],
    ["elsewhere", /This conversation runs on mac-mini/],
  ] as const)("claims nothing about a Host that is %s", (reach, note) => {
    runIs({ origin: onMini, reach })
    openCard()
    expect(place()).toHaveTextContent("Not known")
    expect(screen.getByText(note)).toBeInTheDocument()
    expect(screen.getByTestId("choice")).toHaveAttribute("data-disabled", "true")
  })

  it("keeps the last answer of a Host it cannot reach, as the last one", () => {
    runIs({ origin: onMini, reach: "unreachable", expected: inContainer })
    openCard()
    expect(place()).toHaveTextContent("Last time: Container on mac-mini")
  })

  it("says that the Host was asked, or did not answer", () => {
    runIs({ loading: true })
    const { unmount } = render(<SessionEnvironmentChip session={inApp} onManage={jest.fn()} />)
    fireEvent.click(screen.getByTestId("session-environment-chip"))
    expect(screen.getByText("Asking the Host…")).toBeInTheDocument()
    unmount()
    runIs({ error: "no route" })
    openCard()
    expect(screen.getByText("The Host did not answer: no route")).toBeInTheDocument()
  })

  it.each([
    ["off", "Full Host"],
    ["container", "Container isolation"],
    ["microvm", "Virtual machine isolation"],
  ])("isolates the built-in agent's commands by the conversation's setting: %s", (state, label) => {
    mockSandbox.mockReturnValue({ state, decidedByHost: false })
    openCard()
    expect(place()).toHaveTextContent("Host process on this computer")
    expect(screen.getByText(/^The built-in agent works on the Host itself/)).toBeInTheDocument()
    expect(screen.getByTestId("session-environment-isolation-badge")).toHaveTextContent(label)
  })
})
