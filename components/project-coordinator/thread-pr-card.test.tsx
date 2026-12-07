/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ChatSession } from "@cognia/agent-config-types"

import projectCoordinatorMessages from "@/i18n/messages/en/projectCoordinator.json"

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
const mockGetObservation = jest.fn()
const mockSetFeedback = jest.fn(async (_id: string, _feedback: unknown) => undefined)
jest.mock("@/lib/db/session-pr-observations", () => ({
  getSessionPrObservation: (id: string) => mockGetObservation(id),
  setSessionPrFeedback: (id: string, feedback: unknown) => mockSetFeedback(id, feedback),
}))
const mockTrack = jest.fn(async (_thread: unknown) => true)
jest.mock("@/lib/project-coordinator/pr-watch", () => ({
  getThreadPrWatch: () => ({ track: (thread: unknown) => mockTrack(thread) }),
}))
const mockSendInstruction = jest.fn(async (_thread: unknown, _text: string) => true)
const actionProps: Record<string, unknown>[] = []
jest.mock("./thread-pr-actions", () => ({
  sendThreadInstruction: (thread: unknown, text: string) => mockSendInstruction(thread, text),
  ThreadPrActions: (props: Record<string, unknown>) => {
    actionProps.push(props)
    return <span data-testid="thread-pr-actions-stub" />
  },
}))
const mockToastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (message: string) => mockToastError(message) } }))

import ThreadPrCard from "./thread-pr-card"

const conversation = (extra: Partial<ChatSession> = {}) =>
  ({
    id: "s1",
    title: "Login",
    createdAt: 1,
    updatedAt: 1,
    pullRequest: {
      repo: "o/n",
      branch: "feat/login",
      number: 12,
      url: "https://github.com/o/n/pull/12",
    },
    ...extra,
  }) as ChatSession

const feedback = {
  key: "ci:u",
  category: "ci" as const,
  message: "CI is failing on your PR: build.",
  at: 1,
}

function renderCard(sessionId: unknown = "s1") {
  return render(
    <NextIntlClientProvider
      locale="en"
      messages={{ projectCoordinator: projectCoordinatorMessages }}
    >
      <ThreadPrCard formFactor="block" context={{ sessionId }} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  actionProps.length = 0
  mockGetSession.mockResolvedValue(conversation())
  mockGetObservation.mockResolvedValue({ derivedStatus: "ci_failed" })
})

describe("ThreadPrCard", () => {
  it("renders nothing for a conversation without a pull request", async () => {
    mockGetSession.mockResolvedValue(conversation({ pullRequest: undefined }))
    const { container } = renderCard()
    await waitFor(() => expect(mockGetSession).toHaveBeenCalledWith("s1"))
    expect(container).toBeEmptyDOMElement()
    expect(mockTrack).not.toHaveBeenCalled()
  })

  it("names the pull request, shows its actions and has the watch follow it", async () => {
    renderCard()
    const link = await screen.findByTestId("thread-pr-card-link")
    expect(link).toHaveTextContent("Pull request #12")
    expect(link).toHaveAttribute("href", "https://github.com/o/n/pull/12")
    await waitFor(() =>
      expect(actionProps.at(-1)).toMatchObject({ pr: "ci_failed", hideInstructions: false })
    )
    expect(mockTrack).toHaveBeenCalledWith(expect.objectContaining({ id: "s1" }))
  })

  it("leaves a project thread to the coordinator's watch", async () => {
    mockGetSession.mockResolvedValue(conversation({ projectRole: "thread" }))
    renderCard()
    await screen.findByTestId("thread-pr-card")
    expect(mockTrack).not.toHaveBeenCalled()
  })

  it("hands waiting feedback to the agent and clears it", async () => {
    mockGetObservation.mockResolvedValue({ derivedStatus: "ci_failed", pendingFeedback: feedback })
    renderCard()
    expect(await screen.findByText("CI is failing on this pull request")).toBeInTheDocument()
    expect(screen.getByText(feedback.message)).toBeInTheDocument()
    expect(actionProps.at(-1)).toMatchObject({ hideInstructions: true })

    fireEvent.click(screen.getByTestId("thread-pr-feedback-send"))
    await waitFor(() => expect(mockSetFeedback).toHaveBeenCalledWith("s1", null))
    expect(mockSendInstruction).toHaveBeenCalledWith(
      expect.objectContaining({ id: "s1" }),
      feedback.message
    )
  })

  it("keeps the feedback when the agent cannot take it, and dismisses it on request", async () => {
    mockGetObservation.mockResolvedValue({ derivedStatus: "ci_failed", pendingFeedback: feedback })
    mockSendInstruction.mockResolvedValueOnce(false)
    renderCard()
    fireEvent.click(await screen.findByTestId("thread-pr-feedback-send"))
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("The thread could not take the instruction now.")
    )
    expect(mockSetFeedback).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("thread-pr-feedback-dismiss"))
    await waitFor(() => expect(mockSetFeedback).toHaveBeenCalledWith("s1", null))
  })

  it("ignores a slot without a conversation", async () => {
    const { container } = renderCard(null)
    await Promise.resolve()
    expect(container).toBeEmptyDOMElement()
    expect(mockGetSession).not.toHaveBeenCalled()
  })
})
