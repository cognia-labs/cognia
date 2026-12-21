/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ToolUIPart } from "ai"

const toastInfo = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    info: (...a: unknown[]) => toastInfo(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}))
let coordinator: unknown = { id: "coord", projectId: "p1", projectRole: "coordinator" }
jest.mock("@/hooks/data", () => ({ useClientLiveQuery: () => coordinator }))
jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn() }))
jest.mock("@/lib/project-coordinator/user-actions", () => ({
  startProposedThread: jest.fn(async () => ({
    kind: "created",
    thread: { id: "t" },
    start: { kind: "started" },
  })),
}))

import { startProposedThread } from "@/lib/project-coordinator/user-actions"
import { SuggestedThreadsCard } from "./suggested-threads-card"
import { MessageRenderProvider } from "@/components/chat/message-render-context"

const proposal = (title: string, extra = {}) => ({
  title,
  tldr: `${title} tldr`,
  situation: "s",
  codeLocations: [],
  solution: "x",
  caveats: [],
  mode: "aside",
  ...extra,
})
const part = {
  type: "tool-propose_threads",
  state: "output-available",
  output: JSON.stringify({ ok: true, proposals: [proposal("A", { rootId: "r2" }), proposal("B")] }),
} as unknown as ToolUIPart

beforeEach(() => {
  jest.clearAllMocks()
  coordinator = { id: "coord", projectId: "p1", projectRole: "coordinator" }
})

describe("SuggestedThreadsCard", () => {
  it("starts one proposal as the user's thread", async () => {
    render(<SuggestedThreadsCard part={part} sessionId="coord" />)
    fireEvent.click(screen.getByTestId("suggested-thread-start-0"))
    await waitFor(() =>
      expect(startProposedThread).toHaveBeenCalledWith({
        projectId: "p1",
        coordinatorSessionId: "coord",
        brief: expect.objectContaining({ title: "A" }),
        rootId: "r2",
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId("suggested-thread-0").textContent).toContain("Started")
    )
    expect(screen.queryByTestId("suggested-threads-start-all")).toBeNull()
  })

  it("starts all, stopping at a hard refusal", async () => {
    ;(startProposedThread as jest.Mock).mockResolvedValueOnce({
      kind: "refused",
      reason: "daily-cap",
    })
    render(<SuggestedThreadsCard part={part} sessionId="coord" />)
    fireEvent.click(screen.getByTestId("suggested-threads-start-all"))
    await waitFor(() =>
      expect(toastInfo).toHaveBeenCalledWith("The project reached its daily thread limit.")
    )
    expect(startProposedThread).toHaveBeenCalledTimes(1)
  })

  it("disables starting outside a coordinator conversation", () => {
    coordinator = { id: "x", projectId: "p1" }
    render(<SuggestedThreadsCard part={part} sessionId="x" />)
    expect(screen.getByTestId("suggested-thread-start-0")).toBeDisabled()
  })

  it("refuses proposals carrying unsupported host runtimeRefs without starting a thread", async () => {
    toastError.mockClear()
    ;(startProposedThread as jest.Mock).mockClear()
    render(
      <SuggestedThreadsCard
        sessionId="coord"
        part={
          {
            type: "tool-propose_threads",
            state: "output-available",
            output: {
              ok: true,
              proposals: [
                {
                  ...proposal("Remote"),
                  runtime: "Remote Host",
                  runtimeRef: {
                    kind: "host",
                    configId: "h1",
                    revision: "r1",
                    lifecycleGeneration: 1,
                  },
                },
              ],
            },
          } as never
        }
      />
    )
    fireEvent.click(screen.getByTestId("suggested-thread-start-0"))
    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith("This proposal names an unsupported thread runtime.")
    })
    expect(startProposedThread).not.toHaveBeenCalled()
  })
})

describe("SuggestedThreadsCard in a store-less window", () => {
  it("draws the compact row and offers no start", () => {
    render(
      <MessageRenderProvider value={{ storeless: true }}>
        <SuggestedThreadsCard part={part} sessionId="coord" />
      </MessageRenderProvider>
    )
    expect(screen.getByTestId("storeless-part-suggestedThreads")).toBeInTheDocument()
    expect(startProposedThread).not.toHaveBeenCalled()
    expect(
      screen.queryAllByRole("button").filter((b) => b.dataset.testid !== "storeless-part-open")
    ).toHaveLength(0)
  })
})
