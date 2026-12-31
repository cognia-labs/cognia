import type { AgentTask, AgentTaskAttempt, AgentTaskContinuation } from "@/types/agent/agent-task"
import { attemptPrompt, workBrief } from "./continuation"

const attempt = (id: string, over: Partial<AgentTaskAttempt> = {}) =>
  ({ id, taskId: "task", status: "failed", attemptNo: 1, ...over }) as AgentTaskAttempt
const goesOn = (over: Partial<AgentTaskContinuation> = {}): AgentTaskContinuation => ({
  attemptId: "one",
  kind: "rework",
  by: { kind: "human" },
  at: 1,
  reason: "Add the sources",
  ...over,
})
const from = attempt("one", { result: JSON.stringify({ text: "Three findings", sessionId: "s1" }) })
const prompt = "Find primary sources"

it("sends the task as it is when nothing came before", () => {
  expect(attemptPrompt({ prompt, attempt: attempt("one"), sameConversation: false })).toBe(prompt)
})

it("tells the same conversation only what changed", () => {
  const text = attemptPrompt({
    prompt,
    attempt: attempt("two", { continues: goesOn() }),
    from,
    sameConversation: true,
  })
  expect(text).toContain("sent it back")
  expect(text).toContain("What has to change:\n\nAdd the sources")
  // It still has both.
  expect(text).not.toContain(prompt)
  expect(text).not.toContain("Three findings")
})

it("tells a new conversation the task again, with what was handed back", () => {
  const text = attemptPrompt({
    prompt,
    attempt: attempt("two", { continues: goesOn() }),
    from,
    sameConversation: false,
  })
  expect(text.startsWith(prompt)).toBe(true)
  expect(text).toContain("What that run handed back:\n\nThree findings")
  expect(text).toContain("Add the sources")
})

it("words a continued and a reopened attempt for what they are", () => {
  const next = (kind: "continue" | "reopen", reason?: string) =>
    attemptPrompt({
      prompt,
      attempt: attempt("two", { continues: goesOn({ kind, reason }) }),
      from,
      sameConversation: true,
    })
  expect(next("continue")).toMatch(/stopped before it was finished.*without repeating/s)
  expect(next("continue")).not.toContain("A person added")
  expect(next("continue", "Skip the tests")).toContain("A person added:\n\nSkip the tests")
  expect(next("reopen", "Also mobile")).toMatch(/accepted earlier.*Also mobile/s)
})

it("says that an assistant sent it back, not a person", () => {
  const by = { kind: "agent" as const, id: "helper" }
  const next = (over: Partial<AgentTaskContinuation>, sameConversation: boolean) =>
    attemptPrompt({
      prompt,
      attempt: attempt("two", { continues: goesOn({ by, ...over }) }),
      from,
      sameConversation,
    })
  for (const same of [true, false]) {
    const text = next({}, same)
    expect(text).toContain("The agent that gave you this task reviewed")
    expect(text).not.toContain("A person")
  }
  expect(next({ kind: "continue", reason: "Skip the tests" }, true)).toContain(
    "The agent that gave you this task added:\n\nSkip the tests"
  )
})

it("adds the instructions this attempt took over, and no other message", () => {
  const comments = [
    { id: "1", author: "user", text: "A note", createdAt: 1 },
    { id: "2", author: "user", text: "Said live", createdAt: 2, sentTo: "agent", attemptId: "one" },
    { id: "3", author: "user", text: "Earlier", createdAt: 3, sentTo: "next", attemptId: "one" },
    {
      id: "4",
      author: "user",
      text: "Use the new API",
      createdAt: 4,
      sentTo: "next",
      attemptId: "two",
    },
    { id: "5", author: "user", text: "Still waiting", createdAt: 5, sentTo: "next" },
  ] as AgentTask["comments"]
  const first = attemptPrompt({
    prompt,
    attempt: attempt("two"),
    task: { comments },
    sameConversation: false,
  })
  expect(first).toBe(`${prompt}\n\nAlso do this:\n\nUse the new API`)
  const next = attemptPrompt({
    prompt,
    attempt: attempt("two", { continues: goesOn() }),
    from,
    task: { comments },
    sameConversation: true,
  })
  expect(next).toContain("Also do this:\n\nUse the new API")
  expect(next).not.toMatch(/A note|Said live|Earlier|Still waiting/)
})

it("sends the task itself when the attempt before it reached no agent", () => {
  const text = attemptPrompt({
    prompt,
    attempt: attempt("two", { continues: goesOn({ kind: "continue", reason: "Skip the tests" }) }),
    from: attempt("one", { unsent: true }),
    sameConversation: true,
  })
  expect(text).toBe(`${prompt}\n\nAlso do this:\n\nSkip the tests`)
})

it("briefs an engine that starts over, without an endless result", () => {
  const brief = workBrief({
    kind: "rework",
    reason: "Handle the empty case",
    result: "x".repeat(9_000),
  })
  expect(brief).toContain("reviewed the result of an earlier run")
  expect(brief).toContain("Handle the empty case")
  expect(brief.length).toBeLessThan(8_600)
  expect(workBrief({ kind: "continue" })).not.toContain("What that run handed back")
})

describe("work in a window of the desktop", () => {
  const send = (over: Partial<Parameters<typeof attemptPrompt>[0]>) =>
    attemptPrompt({
      prompt,
      attempt: attempt("one"),
      sameConversation: false,
      desktop: { window: "Notes: Groceries" },
      ...over,
    })

  it("is told its limits, and to look whether a step had its effect", () => {
    const text = send({})
    expect(text.startsWith(prompt)).toBe(true)
    expect(text).toContain('one window of the desktop: "Notes: Groceries"')
    expect(text).toContain("Look at the window again after every step")
    expect(text).toContain("never repeat a step that may have worked")
    expect(text).not.toContain("may have worked in the window since")
    expect(send({ desktop: {} })).toContain("one window of the desktop. list_apps")
  })

  it.each([true, false])(
    "reads the window again when it goes on, in its conversation: %s",
    (same) => {
      const text = send({
        attempt: attempt("two", { continues: goesOn({ kind: "continue" }) }),
        from,
        sameConversation: same,
      })
      expect(text).toContain("The user may have worked in the window since")
      expect(text).toContain("read it again first")
    }
  )

  it("is said to nobody else", () => {
    expect(send({ desktop: undefined })).toBe(prompt)
  })
})
