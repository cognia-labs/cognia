// ADR-0028 §UI surfaces — SandboxShield unit tests.

import { fireEvent, render, screen } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { NextIntlClientProvider } from "next-intl"

import { SandboxShield } from "./sandbox-shield"
import type { ChatSession } from "@cognia/agent-config-types"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"

jest.mock("@/lib/db/characters", () => ({ resolveCharacterById: jest.fn() }))
import { resolveCharacterById } from "@/lib/db/characters"
jest.mock("./computer-use-target-picker", () => ({
  SessionComputerUseTargetPicker: jest.fn(() => <span aria-label="session-target-picker" />),
}))
import { SessionComputerUseTargetPicker } from "./computer-use-target-picker"

jest.mock("@/stores/settings", () => ({
  useSettingsStore: jest.fn(),
}))
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: jest.fn(),
}))
const mockAvailability = {
  os: { available: true, backend: "mock", detail: "ok", reason: "available" },
  microvm: { available: true, reason: "workspace-required", requiresWorkspace: true },
  container: { available: false, reason: "always-on-host-only", requiresWorkspace: true },
}
jest.mock("@/hooks/sandbox/use-sandbox-runtime-availability", () => ({
  useSandboxRuntimeAvailability: () => mockAvailability,
}))

// The shield is a Popover trigger (the repo's `status-bar-usage` pattern). Render
// the content inline so the pin controls are assertable without driving a
// portal; the Tooltip wrapper only needs a provider, supplied by `renderUI`.
jest.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock("@/components/terminal/ssh-workspace/ssh-workspace-host-guidance", () => ({
  SshWorkspaceHostGuidance: ({
    binding,
    capability,
  }: {
    binding: { profileId: string }
    capability: string
  }) => (
    <div data-testid="ssh-host-guidance" data-capability={capability}>
      {binding.profileId}
    </div>
  ),
}))

const updateSessionMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/sessions", () => ({
  updateSession: (...args: unknown[]) => updateSessionMock(...args),
}))

import { useSettingsStore } from "@/stores/settings"
import { useLiveQuery } from "dexie-react-hooks"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"

const mockUseSettings = useSettingsStore as unknown as jest.Mock
const mockUseLiveQuery = useLiveQuery as unknown as jest.Mock

const MESSAGES = {
  chat: {
    composer: {
      sandboxShield: {
        label: {
          os: "OS active",
          microvm: "microVM active",
          container: "Runtime environment active",
          off: "Off",
        },
        tooltip: {
          os: "OS tier tooltip",
          microvm: "microVM tooltip",
          container: "Container tooltip",
          off: "Off tooltip",
        },
        unavailableDetail: {
          os: "Verify OS confinement",
          microvm: "Enable E2B",
          container: "Always-on host only",
          "cua-desktop": "No desktop workspace adapter",
        },
        unavailableLabel: {
          os: "OS unavailable",
          microvm: "microVM unavailable",
          container: "Runtime environment unavailable",
          "cua-desktop": "Desktop unavailable",
        },
        inheritedDetail: "Inherited",
        pinnedDetail: "Pinned",
        unpin: "Unpin",
      },
    },
  },
}

function withIntl(ui: React.ReactElement) {
  return renderUI(
    <NextIntlClientProvider locale="en" messages={MESSAGES}>
      {ui}
    </NextIntlClientProvider>
  )
}

const session: ChatSession = {
  id: "s1",
  title: "x",
  characterId: "c1",
  createdAt: 0,
  updatedAt: 0,
}

it("mounts the session target picker alongside the sandbox control", () => {
  withIntl(<SandboxShield session={session} />)
  expect(screen.getByLabelText("session-target-picker")).toBeInTheDocument()
  expect(SessionComputerUseTargetPicker).toHaveBeenCalledWith({ session }, undefined)
})

beforeEach(() => {
  mockUseSettings.mockReset()
  mockUseLiveQuery.mockReset()
  updateSessionMock.mockClear()
  useAgentRuntimeStore.getState().rememberSessionChoices([{ id: "s1" }])
  resetNewChatDraft()
})

// Radix tooltips throw without a provider — app/layout mounts one in production.
const renderUI = (ui: Parameters<typeof render>[0]) =>
  render(<TooltipProvider>{ui}</TooltipProvider>)

describe("a lightweight SSH workspace (ADR-0082 D1.2)", () => {
  const sshSession = {
    ...session,
    sandboxEnabled: true,
    sandboxTier: "os",
    executionContext: {
      location: "local",
      projectId: "",
      projectRoot: "",
      workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
    },
  } as ChatSession

  it("says there is no sandbox there and offers the Host installer for that machine", () => {
    mockUseSettings.mockReturnValue({ sandboxDefaultEnabled: true })
    mockUseLiveQuery.mockReturnValue(undefined)
    withIntl(<SandboxShield session={sshSession} />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-state", "ssh")
    expect(shield).toHaveAttribute("data-pinned", "false")
    expect(shield).toHaveAttribute("aria-label", "No sandbox: SSH workspace")
    expect(screen.getByTestId("ssh-host-guidance")).toHaveAttribute(
      "data-capability",
      "sandboxIsolation"
    )
    expect(screen.queryByTestId("sandbox-shield-unpin")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("session-target-picker")).not.toBeInTheDocument()
  })
})

describe("SandboxShield component", () => {
  it("does not claim 'Sandbox off' for a session on an external agent", () => {
    mockUseSettings.mockReturnValue({})
    mockUseLiveQuery.mockReturnValue(undefined)
    useAgentRuntimeStore
      .getState()
      .rememberSessionChoices([{ id: "s1", runtimeRef: { kind: "external", agentId: "pi-agent" } }])
    withIntl(<SandboxShield session={{ ...session, sandboxTier: "os" }} />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-state", "external")
    expect(shield).toHaveAttribute("aria-label", "Agent sandbox — external engine")
    expect(shield).toHaveAttribute("data-pinned", "false")
    expect(screen.queryByTestId("sandbox-shield-unpin")).not.toBeInTheDocument()
    expect(screen.getByText(/built-in sandbox setting does not apply here/)).toBeInTheDocument()
  })

  // ADR-0270 §7: before a conversation exists the shield reads the character
  // the welcome starts as, whose sandbox the first send will run under.
  it("reads the welcome draft's character before a conversation exists", async () => {
    mockUseSettings.mockReturnValue({})
    mockUseLiveQuery.mockReturnValue({ sandboxEnabled: true, sandboxTier: "os" })
    useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_ada" })
    withIntl(<SandboxShield session={null} />)
    await mockUseLiveQuery.mock.calls.find(([, deps]) => deps[0] === "c_ada")![0]()
    expect(resolveCharacterById).toHaveBeenCalledWith("c_ada")
    expect(screen.getByTestId("sandbox-shield")).toHaveAttribute("data-state", "os")
  })

  it("renders the 'off' state when nothing enables the sandbox", () => {
    mockUseSettings.mockReturnValue({})
    mockUseLiveQuery.mockReturnValue(undefined)
    withIntl(<SandboxShield session={session} forceState="off" />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-state", "off")
    // Test config loads the real en.json, so assert against production
    // labels rather than the (unused) test-MESSAGES overrides.
    expect(shield).toHaveAttribute("aria-label", expect.stringContaining("off"))
  })

  it("renders the 'os' state when sandbox is enabled with OS tier", () => {
    withIntl(<SandboxShield session={session} forceState="os" />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-state", "os")
    expect(shield).toHaveAttribute("aria-label", expect.stringMatching(/OS/))
  })

  it("renders the 'microvm' state with the dashed shield", () => {
    withIntl(<SandboxShield session={session} forceState="microvm" />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-state", "microvm")
    expect(shield).toHaveAttribute("aria-label", expect.stringMatching(/microVM/))
  })

  it("does not claim an unavailable persisted microVM tier is active", () => {
    mockAvailability.microvm.available = false
    withIntl(<SandboxShield session={session} forceState="microvm" />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-available", "false")
    expect(shield).toHaveAttribute("aria-label", expect.stringMatching(/unavailable.*microVM/i))
    mockAvailability.microvm.available = true
  })

  describe("a chat on an always-on host (ADR-0224)", () => {
    beforeEach(() => {
      mockUseSettings.mockReturnValue({})
      setRuntimeSnapshot({
        target: { id: "c1", kind: "companion", platform: "web" },
        host: { compatible: true, platform: "headless", operations: [] },
      } as never)
    })
    afterEach(() => __resetRuntimeSnapshotForTesting())

    it("shows the container the host uses, and offers no setting it does not follow", () => {
      withIntl(<SandboxShield session={{ ...session, sandboxTier: "os" }} />)
      const shield = screen.getByTestId("sandbox-shield")
      expect(shield).toHaveAttribute("data-state", "container")
      // This device cannot run the tier. The host does.
      expect(shield).toHaveAttribute("data-available", "true")
      expect(shield).toHaveAttribute("data-pinned", "false")
      expect(screen.getByText(/The always-on host decides this/)).toBeInTheDocument()
      expect(screen.queryByTestId("sandbox-shield-unpin")).not.toBeInTheDocument()
    })

    it("does not claim a container for a setting made on another device", () => {
      mockUseLiveQuery.mockReturnValue("unknown")
      withIntl(<SandboxShield session={session} />)
      const shield = screen.getByTestId("sandbox-shield")
      expect(shield).toHaveAttribute("data-state", "host")
      expect(shield).toHaveAttribute("aria-label", "Set on the always-on host")
    })
  })

  it("renders the 'container' tier as inert on a device that cannot run it", () => {
    const { container } = withIntl(<SandboxShield session={session} forceState="container" />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-state", "container")
    expect(shield).toHaveAttribute("data-available", "false")
    expect(shield).toHaveAttribute(
      "aria-label",
      expect.stringMatching(/unavailable.*runtime environment/i)
    )
    expect(container.querySelector("svg.lucide-shield")).toBeNull()
    expect(container.querySelector("svg")).toHaveClass("text-muted-foreground")
  })

  it("renders the 'container' tier as active on the always-on host", () => {
    mockAvailability.container.available = true
    const { container } = withIntl(<SandboxShield session={session} forceState="container" />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-available", "true")
    expect(shield).toHaveAttribute(
      "aria-label",
      expect.stringMatching(/active.*runtime environment/i)
    )
    expect(container.querySelector("svg")).toHaveClass("text-teal-500")
    mockAvailability.container.available = false
  })

  it("renders the 'cua-desktop' state with a distinct glyph, not a shield", () => {
    const { container } = withIntl(<SandboxShield session={session} forceState="cua-desktop" />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-state", "cua-desktop")
    expect(shield.getAttribute("aria-label")).toBeTruthy()
    // Execution moving to another machine is a bigger claim than "isolated
    // here" — it must not be a recoloured shield.
    expect(container.querySelector("svg.lucide-shield")).toBeNull()
    // The tier is withdrawn (`SandboxSessionRuntime` refuses the binding), so
    // the badge must read as inert rather than as active protection.
    expect(container.querySelector("svg")).toHaveClass("text-muted-foreground")
    expect(container.querySelector("svg")).not.toHaveClass("text-violet-500")
  })

  it("resolves state from store hooks when forceState is omitted", () => {
    mockUseSettings.mockImplementation((selector?: (s: { settings?: unknown }) => unknown) => {
      const state = {
        settings: { sandboxDefaultEnabled: true, sandboxTier: "microvm" as const },
      }
      return selector ? selector(state) : state
    })
    mockUseLiveQuery.mockReturnValue(undefined)
    withIntl(<SandboxShield session={session} />)
    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-state", "microvm")
  })
})

describe("SandboxShield tier pin", () => {
  beforeEach(() => {
    mockUseSettings.mockReturnValue({})
    mockUseLiveQuery.mockReturnValue(undefined)
  })

  it("reports a session-stored tier as pinned and offers to release it", () => {
    // `lib/sandbox/pin-session-tier.ts` writes the tier onto the session so a
    // default changed elsewhere cannot re-tier a live conversation. A pin with
    // no way out would be worse than the drift, so the release lives here.
    const pinnedSession = { ...session, sandboxEnabled: true, sandboxTier: "microvm" as const }
    withIntl(<SandboxShield session={pinnedSession} />)

    expect(screen.getByTestId("sandbox-shield")).toHaveAttribute("data-pinned", "true")
    fireEvent.click(screen.getByTestId("sandbox-shield-unpin"))
    // Both halves: clearing the tier alone leaves the session looking like one
    // that was never pinned, and the next send pins it straight back.
    expect(updateSessionMock).toHaveBeenCalledWith("s1", {
      sandboxTier: undefined,
      sandboxTierFollowsDefault: true,
    })
  })

  it("does not claim a pin for a tier that is merely inherited", () => {
    mockUseLiveQuery.mockReturnValue({ sandboxEnabled: true, sandboxTier: "microvm" })
    withIntl(<SandboxShield session={session} />)

    const shield = screen.getByTestId("sandbox-shield")
    expect(shield).toHaveAttribute("data-state", "microvm")
    expect(shield).toHaveAttribute("data-pinned", "false")
    expect(screen.queryByTestId("sandbox-shield-unpin")).toBeNull()
  })

  it("offers no pin control at all when the sandbox is off", () => {
    withIntl(<SandboxShield session={{ ...session, sandboxTier: "microvm" }} forceState="off" />)
    expect(screen.getByTestId("sandbox-shield")).toHaveAttribute("data-pinned", "false")
    expect(screen.queryByTestId("sandbox-shield-unpin")).toBeNull()
  })
})
