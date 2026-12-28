import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"
import type { PairedDeviceRow } from "@cognia/plugin-contract/types/mobile/paired-device"
const mockGetSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => mockGetSession(id) }))
const mockStart = jest.fn()
const mockRemote = jest.fn()
const mockRetry = jest.fn()
const mockWithdraw = jest.fn()
const mockChange = jest.fn()
const mockToast = jest.fn()
let mockSnapshot: Record<string, unknown>
let mockHosts: Array<Record<string, unknown>>
let mockActiveHost: string | null = null
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: (...args: unknown[]) => mockToast(...args) },
}))
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => Promise<unknown>) => {
    void query()
    return mockSnapshot
  },
}))
jest.mock("@/lib/db/paired-devices", () => ({ listPairedDevices: () => mockSnapshot.devices }))
jest.mock("@/lib/db/thread-handoff-tickets", () => ({
  getThreadHandoffTicket: () => mockSnapshot.ticket,
}))
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ hostDispatchQueue: { get: () => mockSnapshot.dispatch } }),
}))
jest.mock("@/lib/thread-handoff/orchestrator", () => ({
  startThreadHandoff: (...args: unknown[]) => mockStart(...args),
  startRemoteThreadHandoff: (...args: unknown[]) => mockRemote(...args),
  retryThreadHandoff: (...args: unknown[]) => mockRetry(...args),
  withdrawThreadHandoff: (...args: unknown[]) => mockWithdraw(...args),
  THREAD_HANDOFF_TARGET_UNCONFIRMED: "thread_handoff_target_unconfirmed",
  ThreadHandoffPreflightBlockedError: class extends Error {
    constructor(readonly preflight: unknown) {
      super("thread_handoff_preflight_blocked")
    }
  },
}))
const mockSettle = jest.fn()
jest.mock("@/lib/thread-handoff/environment", () => ({
  settleHandoffEnvironment: (...args: unknown[]) => mockSettle(...args),
}))
jest.mock("@/hooks/companion/use-paired-host-name", () => ({ usePairedHostName: () => undefined }))
jest.mock("@/stores/remote-host/remote-host-store", () => ({
  useRemoteHostStore: (selector: (value: unknown) => unknown) =>
    selector({ hosts: mockHosts, activeHostId: mockActiveHost }),
}))
const mockWithCode = jest.fn()
let mockRefusal: string | null = null
jest.mock("@/lib/platform/detect", () => ({ isTauri: () => true }))
jest.mock("@/lib/remote-host/code-supply/snapshot-handoff", () => ({
  continueOnHostRefusal: () => mockRefusal,
  continueSessionOnAlwaysOnHost: (...args: unknown[]) => mockWithCode(...args),
  continueOnHostFailure: () => "too-large",
}))
jest.mock("@/components/terminal/ssh-workspace/ssh-workspace-host-guidance", () => ({
  SshWorkspaceHostGuidance: ({ capability }: { capability: string }) => (
    <div data-testid="ssh-host-guidance" data-capability={capability} />
  ),
}))
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import {
  ThreadHandoffSourceDialog,
  threadHandoffTargetUnavailableReason,
} from "./thread-handoff-source-dialog"
const session = {
  id: "session",
  title: "Chat",
  kind: "direct",
  createdAt: 1,
  updatedAt: 1,
} as ChatSession
/** What a Host of this version offers. */
const manifestOf = (kind: string, operations = ["project_environment_list"]) => ({
  schemaVersion: 2,
  hostIdentity: { kind },
  features: { "project.environments": { version: 1, operations } },
  operations: operations.map((name) => ({ name, healthy: true })),
})
const workspace = { projectId: "app", environment: { kind: "none" } }
beforeEach(() => {
  jest.clearAllMocks()
  mockSettle.mockReset().mockResolvedValue({ kind: "settled", workspace })
  mockSnapshot = { devices: [] }
  mockHosts = [
    {
      id: "cloud",
      label: "My Cloud",
      connectionState: "disconnected",
      featureManifest: manifestOf("cloud"),
    },
  ]
  mockActiveHost = null
  mockRemote.mockResolvedValue({})
  mockGetSession.mockResolvedValue(session)
})
function show(value = session) {
  return render(<ThreadHandoffSourceDialog session={value} open onOpenChange={mockChange} />)
}
it("lists configured remote Hosts and transfers only on an explicit action", async () => {
  show()
  expect(mockRemote).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: /My Cloud/ }))
  fireEvent.click(screen.getByRole("button", { name: "continue" }))
  await waitFor(() =>
    expect(mockRemote).toHaveBeenCalledWith(
      session,
      { hostRef: "cloud", kind: "cloud", label: "My Cloud" },
      undefined,
      { workspace }
    )
  )
  expect(mockSettle).toHaveBeenCalledWith(session, "cloud", { travels: false })
  expect(mockChange).toHaveBeenCalledWith(false)
  expect(mockStart).not.toHaveBeenCalled()
})
it("explains how to continue when the target cannot run Minimal", async () => {
  mockRemote.mockRejectedValue(new Error("thread_handoff_ai_sdk_minimal_unsupported"))
  show()
  fireEvent.click(screen.getByRole("button", { name: /My Cloud/ }))
  fireEvent.click(screen.getByRole("button", { name: "continue" }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith("minimalUnsupported"))
  expect(mockChange).not.toHaveBeenCalled()
})
it("keeps a failed preflight visible without closing or claiming success", async () => {
  mockRemote.mockRejectedValue(new Error("workspace unavailable"))
  show()
  fireEvent.click(screen.getByRole("button", { name: /My Cloud/ }))
  fireEvent.click(screen.getByRole("button", { name: "continue" }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith("failed"))
  expect(mockChange).not.toHaveBeenCalled()
})
it("excludes the current Host and blocks revoked targets", () => {
  mockActiveHost = "cloud"
  mockHosts.push({ id: "revoked", label: "Revoked Host", connectionState: "revoked" })
  show()
  expect(screen.queryByRole("button", { name: /My Cloud/ })).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: /Revoked Host/ })).toBeDisabled()
  expect(screen.getByRole("button", { name: "continue" })).toBeDisabled()
})
it("resumes interrupted remote ownership", async () => {
  const target = { hostRef: "cloud", kind: "cloud" }
  mockSnapshot = { devices: [], ticket: { target, state: "frozen" } }
  const locked = { ...session, handoffLock: { ticketId: "ticket", state: "frozen" } } as ChatSession
  mockGetSession.mockResolvedValue(locked)
  show(locked)
  fireEvent.click(screen.getByRole("button", { name: "retry" }))
  await waitFor(() => expect(mockRetry).toHaveBeenCalledWith(locked, mockSnapshot.ticket))
})
it.each([
  [{ revokedAt: 1 }, "revoked"],
  [{ pausedAt: 1 }, "paused"],
  [{ platform: "web" }, "not-mobile"],
  [{ platform: "android" }, "standalone-required"],
  [{ platform: "ios", capabilities: ["thread-handoff-v1"] }, null],
])("checks paired-device eligibility %j", (device, expected) => {
  expect(threadHandoffTargetUnavailableReason(device as PairedDeviceRow)).toBe(expected)
})

it("uses the existing mobile carrier for an eligible paired device", async () => {
  mockHosts = []
  mockSnapshot = {
    devices: [
      {
        deviceId: "phone",
        label: "My phone",
        platform: "android",
        capabilities: ["thread-handoff-v1"],
      },
    ],
  }
  show()
  fireEvent.click(screen.getByRole("button", { name: /My phone/ }))
  fireEvent.click(screen.getByRole("button", { name: "continue" }))
  await waitFor(() =>
    expect(mockStart).toHaveBeenCalledWith(session, {
      hostRef: "phone",
      label: "My phone",
      kind: "mobile",
    })
  )
})
it("offers a failed mobile dispatch again and displays preflight blockers", async () => {
  mockSnapshot = {
    devices: [],
    ticket: {
      target: { kind: "mobile" },
      state: "frozen",
      preflight: {
        blockers: [{ kind: "workspace-unavailable", ref: "workspace", severity: "blocking" }],
      },
    },
    dispatch: { id: "ticket", status: "failed" },
  }
  const locked = { ...session, handoffLock: { ticketId: "ticket", state: "frozen" } } as ChatSession
  show(locked)
  expect(screen.getByText("blocker.workspace-unavailable")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "retry" }))
  await waitFor(() => expect(mockRetry).toHaveBeenCalledWith(session, mockSnapshot.ticket))
})
it("names what the destination refused, with the conversation still writable (H02)", async () => {
  const { ThreadHandoffPreflightBlockedError } = jest.requireMock(
    "@/lib/thread-handoff/orchestrator"
  )
  mockRemote.mockRejectedValueOnce(
    new ThreadHandoffPreflightBlockedError({
      blockers: [{ kind: "model-unavailable", ref: "gpt", severity: "blocking" }],
    })
  )
  show()
  fireEvent.click(screen.getByText("My Cloud"))
  fireEvent.click(screen.getByRole("button", { name: "continue" }))
  expect(await screen.findByText("blocker.model-unavailable")).toBeInTheDocument()
  expect(mockToast).toHaveBeenCalledWith("preflightBlocked")
  expect(screen.getByRole("button", { name: "continue" })).toBeEnabled()
})
describe("taking a conversation back (H02)", () => {
  const frozen = {
    ...session,
    handoffLock: { ticketId: "ticket", state: "frozen" },
  } as ChatSession
  beforeEach(() => {
    mockSnapshot = {
      devices: [],
      ticket: { ticketId: "ticket", target: { kind: "cloud", label: "Box" }, state: "frozen" },
    }
  })

  it("does it in one step when the other device could be asked", async () => {
    mockWithdraw.mockResolvedValue({})
    show(frozen)
    fireEvent.click(screen.getByRole("button", { name: "withdraw" }))
    await waitFor(() => expect(mockChange).toHaveBeenCalledWith(false))
    expect(mockWithdraw).toHaveBeenCalledWith("ticket", { unconfirmed: false })
  })

  it("asks first when it could not, and says what is left there", async () => {
    mockWithdraw.mockRejectedValueOnce(new Error("thread_handoff_target_unconfirmed"))
    show(frozen)
    fireEvent.click(screen.getByRole("button", { name: "withdraw" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("withdrawUnconfirmed")
    expect(mockChange).not.toHaveBeenCalled()
    mockWithdraw.mockResolvedValueOnce({})
    fireEvent.click(screen.getByRole("button", { name: "withdrawAnyway" }))
    await waitFor(() =>
      expect(mockWithdraw).toHaveBeenLastCalledWith("ticket", { unconfirmed: true })
    )
  })

  it("says so when the other device already owns it, and offers nothing once it does", async () => {
    mockWithdraw.mockRejectedValueOnce(new Error("thread_handoff_already_moved"))
    const { unmount } = show(frozen)
    fireEvent.click(screen.getByRole("button", { name: "withdraw" }))
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("alreadyMoved"))
    unmount()
    show({ ...session, handoffLock: { ticketId: "ticket", state: "committed" } } as ChatSession)
    expect(screen.queryByRole("button", { name: "withdraw" })).not.toBeInTheDocument()
  })
})
it("says a handoff that finished after its delivery deadline is complete (H04)", () => {
  mockSnapshot = {
    devices: [],
    ticket: { target: { kind: "mobile" }, state: "committed" },
    dispatch: { id: "ticket", status: "succeeded", terminalCode: "timeout" },
  }
  show({ ...session, handoffLock: { ticketId: "ticket", state: "committed" } } as ChatSession)
  expect(screen.getByText("completedLate")).toBeInTheDocument()
  expect(screen.queryByText("stranded")).not.toBeInTheDocument()
})
it("reports a failed retry of a missing mobile delivery", async () => {
  mockRetry.mockRejectedValueOnce(new Error("offline"))
  mockSnapshot = { devices: [], ticket: { target: { kind: "mobile" }, state: "frozen" } }
  show({ ...session, handoffLock: { ticketId: "ticket", state: "frozen" } } as ChatSession)
  fireEvent.click(screen.getByRole("button", { name: "retry" }))
  await waitFor(() => expect(mockRetry).toHaveBeenCalled())
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith("failed"))
})
it("keeps committed sources read-only and offers remote completion retry", () => {
  mockSnapshot = { devices: [], ticket: { target: { kind: "cloud" }, state: "committed" } }
  show({ ...session, handoffLock: { ticketId: "ticket", state: "committed" } } as ChatSession)
  expect(screen.getByText("committedReadonly")).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "retry" })).toBeEnabled()
  expect(screen.queryByText("stranded")).not.toBeInTheDocument()
})
it("explains an empty destination list", () => {
  mockHosts = []
  show()
  expect(screen.getByText("noDevices")).toBeInTheDocument()
})
it("preflights a desktop Host without cached feature metadata", async () => {
  mockHosts = [{ id: "desktop", label: "Desktop", connectionState: "disconnected" }]
  show()
  fireEvent.click(screen.getByRole("button", { name: /Desktop/ }))
  fireEvent.click(screen.getByRole("button", { name: "continue" }))
  await waitFor(() =>
    expect(mockRemote).toHaveBeenCalledWith(
      session,
      { hostRef: "desktop", kind: "desktop", label: "Desktop" },
      undefined,
      { workspace }
    )
  )
})

describe("an always-on Host can take the code along (ADR-0224 A11b)", () => {
  beforeEach(() => {
    mockRefusal = null
    mockHosts = [
      {
        id: "studio",
        label: "Studio Mac",
        alwaysOn: true,
        connectionState: "ready",
        featureManifest: manifestOf("desktop"),
      },
    ]
    mockWithCode.mockResolvedValue({ checkout: { branch: "cognia/handoff-abc" } })
  })

  it("brings the code by default and hands over through the code path", async () => {
    show()
    fireEvent.click(screen.getByRole("button", { name: /Studio Mac/ }))
    expect(screen.getByRole("checkbox", { name: "withCode" })).toBeChecked()
    fireEvent.click(screen.getByRole("button", { name: "continue" }))
    await waitFor(() =>
      expect(mockWithCode).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ id: "studio" }),
        { environment: { kind: "none" }, onProgress: expect.any(Function) }
      )
    )
    expect(mockSettle).toHaveBeenCalledWith(session, "studio", { travels: true })
    expect(mockRemote).not.toHaveBeenCalled()
    expect(mockChange).toHaveBeenCalledWith(false)
  })

  it("continues without the code when the person unticks it", async () => {
    show()
    fireEvent.click(screen.getByRole("button", { name: /Studio Mac/ }))
    fireEvent.click(screen.getByRole("checkbox", { name: "withCode" }))
    fireEvent.click(screen.getByRole("button", { name: "continue" }))
    await waitFor(() => expect(mockRemote).toHaveBeenCalled())
    expect(mockWithCode).not.toHaveBeenCalled()
  })

  it("explains a Host that cannot take the code and does not offer it", async () => {
    mockRefusal = "host-unsupported"
    show()
    fireEvent.click(screen.getByRole("button", { name: /Studio Mac/ }))
    expect(screen.getByRole("checkbox", { name: "withCode" })).toBeDisabled()
    expect(screen.getByText("withCodeUnsupported")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "continue" }))
    await waitFor(() => expect(mockRemote).toHaveBeenCalled())
    expect(mockWithCode).not.toHaveBeenCalled()
  })

  it("names what failed and keeps the dialog open", async () => {
    mockWithCode.mockRejectedValue(new Error("code_snapshot_too_large"))
    show()
    fireEvent.click(screen.getByRole("button", { name: /Studio Mac/ }))
    fireEvent.click(screen.getByRole("button", { name: "continue" }))
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("codeFailure.too-large"))
    expect(mockChange).not.toHaveBeenCalledWith(false)
  })
})

describe("the environment the conversation goes on with", () => {
  const question = {
    kind: "ask",
    problem: "missing",
    name: "Node",
    offered: [{ id: "env-x", name: "Python" }],
    copy: { id: "env-1" },
  }
  const choose = () => fireEvent.click(screen.getByRole("button", { name: /My Cloud/ }))
  const goOn = () => fireEvent.click(screen.getByRole("button", { name: "continue" }))

  it("is asked for before anything is sent, and never chosen for the person", async () => {
    mockSettle.mockResolvedValueOnce(question)
    show()
    choose()
    goOn()
    expect(await screen.findByTestId("thread-handoff-environment")).toBeInTheDocument()
    expect(mockRemote).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "continue" })).toBeDisabled()

    fireEvent.click(screen.getByRole("radio", { name: "Python" }))
    goOn()
    await waitFor(() => expect(mockRemote).toHaveBeenCalled())
    expect(mockSettle).toHaveBeenLastCalledWith(session, "cloud", {
      travels: false,
      answer: { kind: "environment", environmentId: "env-x" },
    })
  })

  it("is asked for again when the target or the code changes", async () => {
    mockHosts.push({ id: "other", label: "Other", connectionState: "ready" })
    mockSettle.mockResolvedValueOnce(question)
    show()
    choose()
    goOn()
    await screen.findByTestId("thread-handoff-environment")
    fireEvent.click(screen.getByRole("button", { name: /Other/ }))
    expect(screen.queryByTestId("thread-handoff-environment")).not.toBeInTheDocument()
    goOn()
    await waitFor(() =>
      expect(mockSettle).toHaveBeenLastCalledWith(session, "other", { travels: false })
    )
  })

  it("waits for the Host's owner and goes on with the same answer", async () => {
    mockSettle
      .mockResolvedValueOnce(question)
      .mockRejectedValueOnce(new HostConsentRequiredError("wait", "C0PY"))
    show()
    choose()
    goOn()
    fireEvent.click(await screen.findByRole("radio", { name: "copy" }))
    goOn()
    const notice = await screen.findByTestId("host-approval-notice")
    expect(notice).toHaveTextContent("C0PY")
    expect(mockToast).not.toHaveBeenCalled()
    fireEvent.click(within(notice).getByRole("button"))
    await waitFor(() => expect(mockRemote).toHaveBeenCalled())
    expect(mockSettle.mock.calls[2]).toEqual(mockSettle.mock.calls[1])
    expect(mockSettle.mock.calls[2][2]).toMatchObject({ answer: { kind: "copy" } })
  })

  it("cannot be settled with a Host that is too old to say what it has", async () => {
    mockHosts[0] = { ...mockHosts[0], featureManifest: manifestOf("cloud", []) }
    show()
    choose()
    goOn()
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("hostOutdated"))
    expect(mockSettle).not.toHaveBeenCalled()
  })
})

it("shows a frozen conversation's retry waiting for the Host's owner", async () => {
  mockRetry
    .mockRejectedValueOnce(new HostConsentRequiredError("wait", "R3TR"))
    .mockResolvedValueOnce(undefined)
  mockSnapshot = {
    devices: [],
    ticket: { ticketId: "t", state: "frozen", target: { hostRef: "cloud", kind: "cloud" } },
  }
  show({
    ...session,
    handoffLock: { ticketId: "t", state: "frozen", targetHostRef: "cloud", at: 1 },
  } as ChatSession)
  fireEvent.click(screen.getByRole("button", { name: "retry" }))
  const notice = await screen.findByTestId("host-approval-notice")
  expect(notice).toHaveTextContent("R3TR")
  fireEvent.click(within(notice).getByRole("button"))
  await waitFor(() => expect(mockRetry).toHaveBeenCalledTimes(2))
})

it("hydrates encrypted session configuration before handing a projected row to another host", async () => {
  const full = { ...session, systemPrompt: "Secret prompt", sdkSessionId: "sdk-session" }
  mockGetSession.mockResolvedValue(full)
  show()
  fireEvent.click(screen.getByRole("button", { name: /My Cloud/ }))
  fireEvent.click(screen.getByRole("button", { name: "continue" }))
  await waitFor(() => expect(mockRemote.mock.calls[0][0]).toEqual(full))
})

it("offers no other device for a lightweight SSH workspace, and the Host installer instead (ADR-0082 D1.2)", () => {
  mockSnapshot = {
    devices: [
      {
        deviceId: "phone",
        label: "Phone",
        platform: "ios",
        capabilities: ["thread-handoff-v1"],
      },
    ],
  } as never
  show({
    ...session,
    executionContext: {
      location: "local",
      projectId: "",
      projectRoot: "",
      workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
    },
  } as ChatSession)
  expect(screen.getByTestId("thread-handoff-ssh-workspace")).toHaveTextContent("sshWorkspace")
  expect(screen.getByTestId("ssh-host-guidance")).toHaveAttribute("data-capability", "offlineRuns")
  expect(screen.queryByText("Phone")).toBeNull()
  expect(screen.queryByRole("button", { name: "continue" })).toBeNull()
  expect(mockRemote).not.toHaveBeenCalled()
})
