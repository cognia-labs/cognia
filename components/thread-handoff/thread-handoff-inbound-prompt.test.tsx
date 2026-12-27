/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "fake-indexeddb/auto"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

let mockLiveRecoveryTickets: import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket[] =
  []
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => mockLiveRecoveryTickets }))

const mockCompleteInbound = jest.fn()
const mockResumeAccepted = jest.fn()
const mockPrepareInbound = jest.fn()
const mockDecline = jest.fn()
const mockToastInfo = jest.fn()
let subscribedOfferHandler: ((frame: unknown) => void) | undefined

jest.mock("sonner", () => ({ toast: { info: (...args: unknown[]) => mockToastInfo(...args) } }))
const mockReceiver = {
  deviceId: "phone-1",
  onOffer: (handler: (frame: unknown) => void) => {
    subscribedOfferHandler = handler
    return () => {
      subscribedOfferHandler = undefined
    }
  },
}
let mockCurrentReceiver: typeof mockReceiver | null = mockReceiver
const mockReceiverListeners = new Set<() => void>()
jest.mock("@/lib/thread-handoff/receiver", () => ({
  getThreadHandoffReceiver: () => mockCurrentReceiver,
  subscribeThreadHandoffReceiver: (listener: () => void) => {
    mockReceiverListeners.add(listener)
    return () => mockReceiverListeners.delete(listener)
  },
}))
jest.mock("@/lib/thread-handoff/standalone-receiver", () => ({
  ThreadHandoffWithdrawnError: class ThreadHandoffWithdrawnError extends Error {},
  completeInboundThreadHandoff: (...args: unknown[]) => mockCompleteInbound(...args),
  declineInboundThreadHandoff: (...args: unknown[]) => mockDecline(...args),
  prepareInboundThreadHandoff: (...args: unknown[]) => mockPrepareInbound(...args),
  resumeAcceptedThreadHandoff: (...args: unknown[]) => mockResumeAccepted(...args),
}))

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { ThreadHandoffWithdrawnError } from "@/lib/thread-handoff/standalone-receiver"
import {
  ThreadHandoffInboundPrompt,
  ThreadHandoffInboundPromptProvider,
} from "./thread-handoff-inbound-prompt"

const ticket: import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket = {
  ticketVersion: 1,
  ticketId: "ticket-1",
  state: "frozen",
  role: "target",
  source: {
    hostRef: "desktop-1",
    kind: "desktop",
    sessionId: "session-1",
    title: "Planning",
    messageCount: 0,
  },
  target: { hostRef: "phone-1", kind: "mobile" },
  transport: "companion",
  project: {},
  requirements: {
    capabilities: [],
    hostOperations: [],
    providerRefs: [],
    models: [],
    credentialProfileRefs: [],
  },
  continuation: {
    sourceRuntime: "claude-code",
    fidelity: "native-exact",
    sequenceDigest: "digest",
  },
  attachments: [],
  pendingApprovals: [],
  history: [],
  createdAt: 1,
  updatedAt: 1,
  expiresAt: 2,
}
const prepared: import("@/lib/thread-handoff/standalone-receiver").PreparedInboundThreadHandoff = {
  ticket,
  frame: {
    ticket,
    envelope: {
      header: {
        canonicalVersion: 1,
        canonicalSessionId: "session-1",
        sourceRuntime: "claude-code",
        createdAt: "2026-09-10T00:00:00Z",
        updatedAt: "2026-09-10T00:00:00Z",
        turnCount: 0,
        importFidelity: "native-exact",
        sequenceDigest: "digest",
      },
      turns: [],
    },
  },
  preflight: {
    ok: true,
    checkedAt: 1,
    achievableFidelity: "contextual",
    blockers: [
      { kind: "host-operation-missing", ref: "runtime:claude-code", severity: "degraded" },
    ],
  },
}

test("shows the inbound loss and permission-reset disclosure", () => {
  render(
    <ThreadHandoffInboundPrompt prepared={prepared} onAccept={jest.fn()} onDecline={jest.fn()} />
  )
  expect(screen.getByRole("dialog")).toHaveTextContent("permissionReset")
  expect(screen.getByRole("dialog")).toHaveTextContent("fidelityLoss")
  expect(screen.getByRole("button", { name: "accept" })).toBeEnabled()
  expect(screen.getByRole("button", { name: "decline" })).toBeEnabled()
})

test("blocks acceptance when preflight has a blocking reason", () => {
  render(
    <ThreadHandoffInboundPrompt
      prepared={{
        ...prepared,
        preflight: {
          ...prepared.preflight,
          ok: false,
          blockers: [{ kind: "credential-missing", ref: "profile-1", severity: "blocking" }],
        },
      }}
      onAccept={jest.fn()}
      onDecline={jest.fn()}
    />
  )
  expect(screen.getByRole("button", { name: "accept" })).toBeDisabled()
})

test("switches to recovery resume and refuses not-accepted decline once target accept landed in DB (ADV07)", async () => {
  await getDb().delete()
  __resetDbForTesting()
  mockLiveRecoveryTickets = []
  mockCompleteInbound.mockReset()
  mockResumeAccepted.mockReset()
  mockPrepareInbound.mockReset().mockResolvedValue(prepared)
  mockDecline.mockReset()

  const acceptedTicket: import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket = {
    ...ticket,
    state: "accepted",
    target: { ...ticket.target, sessionId: "handoff-ticket-1" },
  }
  mockCompleteInbound.mockImplementationOnce(async () => {
    await getDb().threadHandoffTickets.put(acceptedTicket)
    throw new Error("source commit network error")
  })
  mockResumeAccepted.mockResolvedValueOnce({ ...acceptedTicket, state: "committed" })

  render(<ThreadHandoffInboundPromptProvider />)
  await act(async () => {
    subscribedOfferHandler?.(prepared.frame)
  })
  await waitFor(() => expect(screen.getByRole("button", { name: "accept" })).toBeEnabled())

  // First accept writes accepted target ticket, then commitSource fails.
  fireEvent.click(screen.getByRole("button", { name: "accept" }))
  await waitFor(() => expect(screen.getByText("failed")).toBeInTheDocument())

  // Even before useLiveQuery updates, tapping Decline must NEVER tell source "not-accepted".
  fireEvent.click(screen.getByRole("button", { name: "decline" }))
  await waitFor(() => expect(mockDecline).not.toHaveBeenCalled())

  // Re-receive the prepared offer while target is already accepted in live query -> resumes instead of re-accepting.
  mockLiveRecoveryTickets = [acceptedTicket]
  const { rerender } = render(<ThreadHandoffInboundPromptProvider />)
  await act(async () => {
    subscribedOfferHandler?.(prepared.frame)
  })
  rerender(<ThreadHandoffInboundPromptProvider />)
  expect(screen.queryByRole("button", { name: "decline" })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "resume" }))
  await waitFor(() => expect(mockResumeAccepted).toHaveBeenCalledWith(acceptedTicket))
  expect(mockCompleteInbound).toHaveBeenCalledTimes(1)
})

describe("the offer on screen", () => {
  beforeEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    mockLiveRecoveryTickets = []
    mockCurrentReceiver = mockReceiver
    subscribedOfferHandler = undefined
    mockCompleteInbound.mockReset()
    mockDecline.mockReset()
    mockToastInfo.mockReset()
    mockPrepareInbound.mockReset().mockResolvedValue(prepared)
  })
  const offered = async () => {
    render(<ThreadHandoffInboundPromptProvider />)
    await act(async () => subscribedOfferHandler?.(prepared.frame))
    return screen.findByRole("button", { name: "decline" })
  }

  it("starts to listen when the phone becomes a receiver, without a reload (H01)", async () => {
    mockCurrentReceiver = null
    render(<ThreadHandoffInboundPromptProvider />)
    expect(subscribedOfferHandler).toBeUndefined()
    act(() => {
      mockCurrentReceiver = mockReceiver
      for (const listener of [...mockReceiverListeners]) listener()
    })
    await act(async () => subscribedOfferHandler?.(prepared.frame))
    expect(mockPrepareInbound).toHaveBeenCalledWith(prepared.frame, "phone-1")
    expect(await screen.findByRole("button", { name: "accept" })).toBeEnabled()
    act(() => {
      mockCurrentReceiver = null
      for (const listener of [...mockReceiverListeners]) listener()
    })
    expect(subscribedOfferHandler).toBeUndefined()
  })

  it("closes on a refusal, also one the other device has not heard yet (H03)", async () => {
    mockDecline.mockResolvedValue("recorded")
    fireEvent.click(await offered())
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(mockDecline).toHaveBeenCalledWith(prepared.ticket)
    expect(mockToastInfo).toHaveBeenCalledWith("declinedLater")
  })

  it("stays when the refusal could not even be recorded", async () => {
    mockDecline.mockRejectedValue(new Error("storage"))
    fireEvent.click(await offered())
    expect(await screen.findByText("failed")).toBeInTheDocument()
  })

  it("ends when the other device took the conversation back (H02)", async () => {
    await offered()
    mockCompleteInbound.mockRejectedValue(new ThreadHandoffWithdrawnError())
    fireEvent.click(screen.getByRole("button", { name: "accept" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(mockToastInfo).toHaveBeenCalledWith("withdrawn")
  })
})
