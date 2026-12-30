/** @jest-environment jsdom */
/**
 * The link that reaches a scheduled run's actual product.
 *
 * The derivation is covered in `lib/scheduler/run-artifact-link.test.ts`. What
 * matters here is the navigation split: a session is focused in the chat pane
 * rather than routed to, because the pane IS the root route.
 */

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { RunArtifactLinks } from "./run-artifact-links"

const reopen = jest.fn()
jest.mock("@/lib/scheduler/open-run-agent-session", () => ({
  openRunAgentSession: (...args: unknown[]) => reopen(...args),
}))
const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (text: string) => toastError(text) } }))

const focusInWorkspace = jest.fn(async (_sessionId: string) => true)
jest.mock("@/lib/chat/focus-session", () => ({
  focusSessionInItsWorkspace: (id: string) => focusInWorkspace(id),
}))

beforeEach(() => {
  push.mockClear()
})

it("renders nothing when the run produced nothing addressable", () => {
  const { container } = render(<RunArtifactLinks output={{ exit_code: 0 }} />)
  expect(container).toBeEmptyDOMElement()
})

it("focuses the session AND routes to the chat pane", async () => {
  const onOpenSession = jest.fn()
  render(<RunArtifactLinks output={{ sessionId: "sess-1" }} onOpenSession={onOpenSession} />)

  await userEvent.click(screen.getByTestId("run-artifact-session"))

  expect(onOpenSession).toHaveBeenCalledWith("sess-1")
  // Focus first, route second. Routing first would render the pane against
  // whatever session was previously active.
  expect(push).toHaveBeenCalledWith("/")
  expect(onOpenSession.mock.invocationCallOrder[0]).toBeLessThan(push.mock.invocationCallOrder[0])
})

it("routes to the owning surface for everything that has one", async () => {
  render(<RunArtifactLinks output={{ planId: "plan-1" }} />)
  await userEvent.click(screen.getByTestId("run-artifact-plan"))
  expect(push).toHaveBeenCalledWith("/agent-runs")
})

it("offers both when a goal run also names its session", async () => {
  const onOpenSession = jest.fn()
  render(
    <RunArtifactLinks output={{ goalId: "g1", sessionId: "s1" }} onOpenSession={onOpenSession} />
  )
  expect(screen.getByTestId("run-artifact-goal")).toBeInTheDocument()
  expect(screen.getByTestId("run-artifact-session")).toBeInTheDocument()
})

describe("an external agent's conversation", () => {
  const agentSession = { agentId: "agent-1", sessionId: "native-1" }
  const button = () => screen.getByTestId("run-artifact-agent-session")

  beforeEach(() => {
    reopen.mockReset()
    toastError.mockClear()
    focusInWorkspace.mockClear()
  })

  it("asks the agent for it, then goes to the conversation bound to it", async () => {
    let opened!: (value: unknown) => void
    reopen.mockReturnValue(new Promise((resolve) => (opened = resolve)))
    render(
      <RunArtifactLinks
        output={{ agentSession, waiting: { reason: "input-required", message: "Which region?" } }}
        title="Nightly"
      />
    )
    expect(button()).toHaveTextContent("runArtifacts.answer")
    await userEvent.click(button())
    expect(reopen).toHaveBeenCalledWith(
      { ...agentSession, waiting: true, lastReply: "Which region?" },
      "Nightly"
    )
    // A second click would open a second conversation.
    expect(button()).toBeDisabled()
    expect(push).not.toHaveBeenCalled()

    await act(async () => opened({ ok: true, chatSessionId: "chat-1" }))
    expect(push).toHaveBeenCalledWith("/?session=chat-1")
    expect(focusInWorkspace).not.toHaveBeenCalled()
    expect(button()).toBeEnabled()
  })

  it("offers a finished run's conversation to go on with", () => {
    render(<RunArtifactLinks output={{ agentSession, finalResponse: "done" }} />)
    expect(button()).toHaveTextContent("runArtifacts.agent-session")
  })

  it.each([
    [{ ok: false, reason: "agent-missing" }, "runArtifacts.agentMissing"],
    [{ ok: false, reason: "resume-unsupported" }, "runArtifacts.resumeUnsupported"],
    [{ ok: false, reason: "failed", detail: "offline" }, "runArtifacts.reopenFailed"],
  ])("says why it could not be opened: %j", async (result, message) => {
    reopen.mockResolvedValue(result)
    render(<RunArtifactLinks output={{ agentSession }} />)
    await userEvent.click(button())
    expect(toastError).toHaveBeenCalledWith(message)
    expect(push).not.toHaveBeenCalled()
    expect(button()).toBeEnabled()
  })
})

describe("without an injected opener", () => {
  beforeEach(() => focusInWorkspace.mockClear())

  // Following the row into its workspace is `lib/chat/focus-session.test.ts`'s.
  it("routes to the chat pane only after the session is focused", async () => {
    const user = userEvent.setup()
    render(<RunArtifactLinks output={{ sessionId: "sess-1" }} />)
    await user.click(screen.getByRole("button"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(focusInWorkspace).toHaveBeenCalledWith("sess-1")
    expect(push).toHaveBeenCalledWith("/")
    expect(focusInWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
      push.mock.invocationCallOrder[0]
    )
  })
})
