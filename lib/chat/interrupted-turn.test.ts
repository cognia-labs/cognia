import { getPromptDefinition } from "@/lib/prompts/catalog"

import {
  INTERRUPTED_TURN_RESUME_PROMPT,
  interruptedTurnMayRepeatEffects,
  interruptedTurnResumeMessage,
  lastFinishedTurnMessageId,
} from "./interrupted-turn"

describe("interrupted turn continuation", () => {
  it.each(["observed-tool-activity", "ambiguous-side-effects", "unconfirmed-attempt"])(
    "asks for confirmation when the turn was parked for %s",
    (reason) => {
      // The turn may already have acted; continuing can repeat it.
      expect(interruptedTurnMayRepeatEffects(reason)).toBe(true)
    }
  )

  it.each([undefined, "corrupt-canonical-log", "missing_frozen_input", "no-candidates"])(
    "continues without asking when the reason (%s) says nothing about effects",
    (reason) => {
      expect(interruptedTurnMayRepeatEffects(reason)).toBe(false)
    }
  )

  it("tells the agent to carry on rather than start over, and to check before acting", () => {
    const text = interruptedTurnResumeMessage()
    expect(text).toContain("Continue that same task from where it stopped")
    expect(text).toContain("do not repeat steps that already completed")
    expect(text).toContain("check its current state")
  })

  it("is listed in the Prompt Center catalog", () => {
    expect(getPromptDefinition(INTERRUPTED_TURN_RESUME_PROMPT.id)).toBe(
      INTERRUPTED_TURN_RESUME_PROMPT
    )
  })
})

describe("lastFinishedTurnMessageId", () => {
  const user = (id: string, metadata?: unknown) => ({ id, role: "user" as const, metadata })
  const reply = (id: string) => ({ id, role: "assistant" as const })
  const steer = { steer: { entryId: "e1", state: "applied" } }

  it.each([
    ["skips the partial reply", [user("u1"), reply("a1"), user("u2"), reply("a2")], "a1"],
    ["works when nothing was answered yet", [user("u1"), reply("a1"), user("u2")], "a1"],
    [
      "keeps a follow-up with the turn it was steered into",
      [user("u1"), reply("a1"), user("u2"), reply("a2"), user("u3", steer), reply("a3")],
      "a1",
    ],
    [
      "passes over a message that was never answered",
      [user("u1"), reply("a1"), user("u2"), user("u3")],
      "a1",
    ],
    ["has nothing before the first turn", [user("u1"), reply("a1")], null],
    ["has nothing in an empty conversation", [], null],
  ])("%s", (_name, messages, expected) => {
    expect(lastFinishedTurnMessageId(messages)).toBe(expected)
  })
})
