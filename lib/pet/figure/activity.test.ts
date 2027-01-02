import type { UIMessage } from "ai"
import {
  PET_FIGURE_ACTIVITIES,
  isPetFigureActivity,
  petFigureActivityOf,
  petFigureExpressionOf,
} from "./activity"

const user: UIMessage = { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }

function assistant(parts: UIMessage["parts"]): UIMessage {
  return { id: "a1", role: "assistant", parts }
}

describe("petFigureActivityOf", () => {
  it("is idle without a slice or with an idle one", () => {
    expect(petFigureActivityOf(undefined)).toBe("idle")
    expect(petFigureActivityOf({ status: "idle", messages: [user] })).toBe("idle")
  })

  it("is thinking while a turn runs before any reply text", () => {
    expect(petFigureActivityOf({ status: "streaming", messages: [user] })).toBe("thinking")
    expect(petFigureActivityOf({ status: "streaming", messages: [] })).toBe("thinking")
    expect(
      petFigureActivityOf({
        status: "streaming",
        messages: [user, assistant([{ type: "reasoning", text: "hmm", state: "streaming" }])],
      })
    ).toBe("thinking")
  })

  it("is speaking while the reply's text streams in", () => {
    expect(
      petFigureActivityOf({
        status: "streaming",
        messages: [user, assistant([{ type: "text", text: "Sure", state: "streaming" }])],
      })
    ).toBe("speaking")
  })

  it("distinguishes a finished text segment from the tool that follows it", () => {
    expect(
      petFigureActivityOf({
        status: "streaming",
        messages: [user, assistant([{ type: "text", text: "Let me look.", state: "done" }])],
      })
    ).toBe("thinking")
    expect(
      petFigureActivityOf({
        status: "streaming",
        messages: [
          user,
          assistant([
            { type: "text", text: "Let me look.", state: "streaming" },
            {
              type: "tool-Read",
              toolCallId: "t1",
              state: "input-available",
              input: { path: "a.md" },
            } as UIMessage["parts"][number],
          ]),
        ],
      })
    ).toBe("using-tool")
  })

  it("reads an idle slice as idle even when its last text part never closed", () => {
    expect(
      petFigureActivityOf({
        status: "idle",
        messages: [user, assistant([{ type: "text", text: "cut", state: "streaming" }])],
      })
    ).toBe("idle")
  })

  it("is waiting on an approval and error after a failed turn", () => {
    expect(petFigureActivityOf({ status: "awaiting_approval", messages: [user] })).toBe("waiting")
    expect(petFigureActivityOf({ status: "error", messages: [user] })).toBe("error")
  })
})

describe("the activity tray behind a quiet conversation", () => {
  it("shows its highest state while the pet conversation rests", () => {
    const idle = { status: "idle" as const, messages: [user] }
    for (const slice of [undefined, idle]) {
      expect(petFigureActivityOf(slice, "needs-you")).toBe("needs-you")
      expect(petFigureActivityOf(slice, "unread")).toBe("review")
      expect(petFigureActivityOf(slice, "working")).toBe("working")
      expect(petFigureActivityOf(slice, null)).toBe("idle")
    }
  })

  it("gives way to the pet conversation", () => {
    expect(petFigureActivityOf({ status: "streaming", messages: [user] }, "needs-you")).toBe(
      "thinking"
    )
    expect(petFigureActivityOf({ status: "error", messages: [user] }, "unread")).toBe("error")
  })
})

describe("a voice call", () => {
  it("listens, thinks and speaks along with the call", () => {
    const at = (phase: Parameters<typeof petFigureActivityOf>[2]) =>
      petFigureActivityOf({ status: "idle", messages: [user] }, "unread", phase)
    expect(at("listening")).toBe("listening")
    expect(at("speaking")).toBe("listening")
    expect(at("responding")).toBe("speaking")
    expect(at("thinking")).toBe("thinking")
    expect(at("connecting")).toBe("thinking")
    expect(at("reconnecting")).toBe("thinking")
    expect(at("error")).toBe("error")
    expect(at("idle")).toBe("review")
    expect(at(null)).toBe("review")
  })

  it("still shows an approval the call waits for", () => {
    expect(
      petFigureActivityOf({ status: "awaiting_approval", messages: [user] }, null, "thinking")
    ).toBe("waiting")
  })
})

describe("petFigureExpressionOf", () => {
  it("maps each activity to a resting state, moving the mouth only while speaking", () => {
    const expressions = Object.fromEntries(
      PET_FIGURE_ACTIVITIES.map((activity) => [
        activity,
        petFigureExpressionOf({ activity, dndActive: false }),
      ])
    )
    expect(expressions).toEqual({
      idle: { state: "idle", speaking: false },
      thinking: { state: "thinking", speaking: false },
      speaking: { state: "idle", speaking: true },
      waiting: { state: "waiting", speaking: false },
      error: { state: "error", speaking: false },
      listening: { state: "review", speaking: false },
      "needs-you": { state: "waiting", speaking: false },
      review: { state: "review", speaking: false },
      working: { state: "thinking", speaking: false },
      searching: { state: "thinking", speaking: false },
      commanding: { state: "thinking", speaking: false },
      editing: { state: "thinking", speaking: false },
      testing: { state: "thinking", speaking: false },
      "using-tool": { state: "thinking", speaking: false },
    })
  })

  it("rests the figure under do not disturb whatever the conversation does", () => {
    for (const activity of PET_FIGURE_ACTIVITIES) {
      expect(petFigureExpressionOf({ activity, dndActive: true })).toEqual({
        state: "sleeping",
        speaking: false,
      })
    }
  })
})

describe("isPetFigureActivity", () => {
  it("accepts the known activities and nothing else", () => {
    for (const activity of PET_FIGURE_ACTIVITIES) expect(isPetFigureActivity(activity)).toBe(true)
    for (const value of ["hearing", "", null, 1, undefined] as unknown[]) {
      expect(isPetFigureActivity(value)).toBe(false)
    }
  })
})

it.each([
  ["WebSearch", "searching"],
  ["Bash", "commanding"],
  ["Edit", "editing"],
  ["run_tests", "testing"],
  ["arbitrary_custom_tool", "using-tool"],
])("identifies an active %s tool without sending tool data", (name, activity) => {
  const messages = [
    assistant([
      {
        type: "dynamic-tool",
        toolName: name,
        toolCallId: "a",
        state: "input-available",
        input: {},
      },
    ]),
  ]
  expect(petFigureActivityOf({ status: "streaming", messages })).toBe(activity)
  expect(petFigureActivityOf({ status: "awaiting_approval", messages })).toBe("waiting")
})

it("keeps the still executing tool when a parallel one has already finished", () => {
  const open = {
    type: "dynamic-tool" as const,
    toolName: "WebSearch",
    toolCallId: "s",
    state: "input-available" as const,
    input: {},
  }
  const done = {
    ...open,
    toolName: "Edit",
    toolCallId: "e",
    state: "output-available" as const,
    output: {},
  }
  expect(petFigureActivityOf({ status: "streaming", messages: [assistant([open, done])] })).toBe(
    "searching"
  )
  expect(petFigureActivityOf({ status: "streaming", messages: [assistant([done])] })).toBe(
    "thinking"
  )
})
