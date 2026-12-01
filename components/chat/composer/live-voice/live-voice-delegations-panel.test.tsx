/**
 * @jest-environment jsdom
 */
import React from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LiveVoiceDelegationsPanel, shortRunId } from "./live-voice-delegations-panel"
import type { LiveVoiceDelegationRecord } from "@/lib/voice/live/delegation"

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key

describe("LiveVoiceDelegationsPanel", () => {
  it("renders nothing when there are no delegations", () => {
    const { container } = render(
      <LiveVoiceDelegationsPanel delegations={[]} onCancelDelegation={jest.fn()} t={t} />
    )
    expect(container.firstChild).toBeNull()
  })

  it("displays run id, pending approval badge, latest detail, and cancel action for active runs", async () => {
    const onCancel = jest.fn()
    const items: LiveVoiceDelegationRecord[] = [
      {
        runId: "execution:delegation:voice:chat-1:c1:abcdef123456",
        delegationId: "voice:chat-1:c1:abcdef123456",
        sessionId: "chat-1",
        summary: "Run release audit",
        status: "waiting",
        createdAt: 1000,
        created: true,
        dispatchedToChat: true,
        pendingApprovals: 2,
        latestDetail: "Awaiting tool approval",
      },
      {
        runId: "execution:delegation:voice:chat-1:c1:done99999999",
        delegationId: "voice:chat-1:c1:done99999999",
        sessionId: "chat-1",
        summary: "Summarize PR",
        status: "completed",
        createdAt: 900,
        created: true,
        dispatchedToChat: true,
      },
    ]
    const user = userEvent.setup()
    render(<LiveVoiceDelegationsPanel delegations={items} onCancelDelegation={onCancel} t={t} />)

    const panel = screen.getByTestId("live-voice-delegations")
    expect(panel).toHaveTextContent("Run release audit")
    expect(panel).toHaveTextContent('delegation.pendingApprovals:{"count":2}')
    expect(panel).toHaveTextContent("cdef123456")
    expect(panel).toHaveTextContent("delegation.statusWaiting")
    expect(panel).toHaveTextContent("Awaiting tool approval")
    expect(panel).toHaveTextContent("delegation.statusCompleted")

    const cancelButtons = screen.getAllByRole("button", { name: "delegation.cancelTask" })
    expect(cancelButtons).toHaveLength(1)
    await user.click(cancelButtons[0])
    expect(onCancel).toHaveBeenCalledWith("execution:delegation:voice:chat-1:c1:abcdef123456")
  })

  it("formats shortRunId from the colon-delimited tail", () => {
    expect(shortRunId("execution:delegation:abc")).toBe("abc")
    expect(shortRunId("execution:delegation:0123456789abcdef")).toBe("6789abcdef")
  })
})
