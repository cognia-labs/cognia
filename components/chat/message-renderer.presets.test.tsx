/**
 * @jest-environment jsdom
 *
 * What a reader sees of a finished turn without opening anything, under the
 * display presets the app ships. `message-renderer.test.tsx` stubs the display
 * options and the group; here the presets, the fold, the group, the rows and
 * the cards are the real ones, so a card that works on its own but ends up
 * behind a disclosure fails.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { UIMessage } from "ai"

jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p>,
}))
jest.mock("@/components/chat/streaming-text-part", () => ({
  FINALIZED_MARKDOWN_LAZY_THRESHOLD: Number.POSITIVE_INFINITY,
  FinalizedLongTextPart: () => null,
  StreamingTextPart: ({ text }: { text: string }) => <p>{text}</p>,
}))
jest.mock("@/components/chat/message-parts/reasoning-part", () => ({
  ReasoningPart: ({ text }: { text: string }) => <p>{text}</p>,
}))
jest.mock("@/components/chat/video-generation/video-job-view", () => ({
  VIDEO_JOB_ERROR_KEYS: {},
  videoJobErrorDetail: () => null,
  VideoJobView: ({ jobId }: { jobId: string }) => <div data-testid="video-job">{jobId}</div>,
}))
jest.mock("@/hooks/data", () => ({
  ...jest.requireActual("@/hooks/data"),
  useClientLiveQuery: () => ({ id: "s", projectId: "p1", projectRole: "coordinator" }),
}))
const mockStartThread = jest.fn(async (_input: unknown) => ({ kind: "created" }))
jest.mock("@/lib/project-coordinator/user-actions", () => ({
  startProposedThread: (input: unknown) => mockStartThread(input),
}))
jest.mock("@/hooks/project-coordinator/renderer-host-adapter", () => ({
  ensureRendererProjectCoordinatorHostAdapter: jest.fn(),
}))

import { TooltipProvider } from "@/components/ui/tooltip"
import { resetDisclosureMemory } from "@/lib/chat/disclosure-memory"
import { clearPluginExtensions, createExtensionAPI } from "@/lib/plugin/api/extension-api"
import {
  clearAllToolResultRenderers,
  registerToolResultRenderer,
} from "@/lib/plugin/api/tool-result-renderers"
import { useSettingsStore } from "@/stores/settings"
import { MessageRenderer } from "./message-renderer"

type Part = UIMessage["parts"][number]

const call = (type: string, toolCallId: string, extra: object = {}): Part =>
  ({
    type,
    toolCallId,
    state: "output-available",
    input: {},
    output: "done",
    ...extra,
  }) as unknown as Part
const prose = (text: string): Part => ({ type: "text", text })
const turn = (id: string, parts: Part[]): UIMessage =>
  ({
    id,
    role: "assistant",
    parts,
    metadata: { sessionId: "s", run: { durationMs: 42_000 } },
  }) as UIMessage
const show = (message: UIMessage, props: object = {}) => (
  <TooltipProvider>
    <MessageRenderer message={message} {...props} />
  </TooltipProvider>
)
/** Rows drawn by kind, outside the fold first. */
const rowKinds = (root: HTMLElement) =>
  within(root)
    .queryAllByTestId("structured-tool-part")
    .map((row) => row.getAttribute("data-kind"))

describe.each(["balanced", "focused"] as const)("the %s preset", (preset) => {
  beforeEach(() => {
    mockStartThread.mockClear()
    resetDisclosureMemory()
    act(() => useSettingsStore.setState({ settings: { messageDisplay: { preset } } as never }))
  })
  afterEach(() => {
    act(() => {
      clearAllToolResultRenderers()
      clearPluginExtensions("acme")
      useSettingsStore.setState({ settings: null as never })
    })
  })

  it("shows a generated video between the folded steps and the answer", () => {
    const { container } = render(
      show(
        turn("t-video", [
          prose("First a storyboard."),
          call("tool-look_up", "c1"),
          call("tool-look_up", "c2"),
          call("tool-video_generate", "c3", { output: { ok: true, jobId: "vjob_1" } }),
          call("tool-look_up", "c4"),
          prose("Here is the clip."),
        ])
      )
    )
    expect(screen.getByTestId("video-job")).toHaveTextContent("vjob_1")
    expect(screen.getByText("Here is the clip.")).toBeInTheDocument()
    // The steps are folded, and the header counts only what opening it shows.
    expect(rowKinds(container)).toEqual(["video_generate"])
    fireEvent.click(screen.getByTestId("turn-process-fold-toggle"))
    const fold = screen.getByTestId("turn-process-fold")
    expect(rowKinds(fold)).toEqual(["look_up", "look_up", "look_up"])
    expect(screen.getAllByTestId("video-job")).toHaveLength(1)
  })

  it("lets a proposal be answered from the keyboard without opening anything", async () => {
    const user = userEvent.setup()
    render(
      show(
        turn("t-propose", [
          call("tool-look_up", "c1"),
          call("tool-mcp__cognia-plugin-tools__propose_threads", "c2", {
            output: JSON.stringify({
              ok: true,
              proposals: [{ title: "Split the parser", tldr: "Two files" }],
            }),
          }),
          prose("Shall I start it?"),
        ])
      )
    )
    const start = screen.getByTestId("suggested-thread-start-0")
    while (document.activeElement !== start) {
      const before = document.activeElement
      await user.tab()
      if (document.activeElement === before || document.activeElement === document.body) break
    }
    expect(start).toHaveFocus()
    await user.keyboard("{Enter}")
    await waitFor(() =>
      expect(mockStartThread).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "p1",
          coordinatorSessionId: "s",
          brief: expect.objectContaining({ title: "Split the parser" }),
        })
      )
    )
  })

  it("says on the fold that a task update was refused, and shows which inside", () => {
    render(
      show(
        turn("t-refused", [
          call("tool-TaskCreate", "c1", {
            input: { subject: "Ship" },
            output: "Task #1 created successfully: Ship",
          }),
          call("tool-TaskUpdate", "c2", {
            input: { taskId: "1", status: "completed" },
            output: "Interrupted: the task was not changed.",
          }),
          prose("Done."),
        ])
      )
    )
    expect(screen.getByTestId("turn-process-fold")).toHaveTextContent(/1 failed/i)
    fireEvent.click(screen.getByTestId("turn-process-fold-toggle"))
    expect(screen.getByTestId("task-update-row")).toHaveAttribute("data-status", "warning")
    fireEvent.click(screen.getByTestId("task-update-row-toggle"))
    expect(screen.getByTestId("task-update-refusals")).toHaveTextContent(
      "Interrupted: the task was not changed."
    )
  })

  it("never draws a fold that opens to nothing while a run is half settled", () => {
    const parts = (last: string) => [
      call("tool-look_up", "c1"),
      call("tool-look_up", "c2", { state: last }),
    ]
    const { container, rerender } = render(
      show(turn("t-live", parts("input-available")), { isStreaming: true })
    )
    // One settled call in the fold, the running one on screen.
    expect(rowKinds(container)).toEqual(["look_up"])
    fireEvent.click(screen.getByTestId("turn-process-fold-toggle"))
    expect(rowKinds(screen.getByTestId("turn-process-fold"))).toEqual(["look_up"])
    rerender(show(turn("t-live", parts("output-available"))))
    expect(rowKinds(screen.getByTestId("turn-process-fold"))).toEqual(["look_up", "look_up"])
  })

  it("opens a registered result card beside other calls, also when it arrives late", () => {
    const onApprove = jest.fn()
    const Brief = () => (
      <button type="button" onClick={onApprove}>
        Approve the brief
      </button>
    )
    const message = turn("t-plugin", [
      call("tool-look_up", "c1"),
      call("tool-brief", "c2"),
      call("tool-look_up", "c3"),
      prose("Please check the brief."),
    ])
    render(show(message))
    expect(screen.queryByRole("button", { name: "Approve the brief" })).toBeNull()
    act(() => {
      registerToolResultRenderer("acme", "brief", Brief, { opensRow: true })
    })
    fireEvent.click(screen.getByRole("button", { name: "Approve the brief" }))
    expect(onApprove).toHaveBeenCalledTimes(1)
    // The reader's own choice still wins over the card's.
    fireEvent.click(screen.getByTestId("structured-tool-part-toggle"))
    expect(screen.queryByRole("button", { name: "Approve the brief" })).toBeNull()
  })

  it("mounts a plugin's footer control under the message", () => {
    const onClick = jest.fn()
    act(() => {
      createExtensionAPI("acme").registerExtension("chat.message.footer", (({
        context,
      }: {
        context?: { messageId?: string }
      }) => (
        <button type="button" onClick={() => onClick(context?.messageId)}>
          Translate
        </button>
      )) as never)
    })
    render(show(turn("t-footer", [prose("Hello.")])))
    fireEvent.click(screen.getByRole("button", { name: "Translate" }))
    expect(onClick).toHaveBeenCalledWith("t-footer")
  })
})
