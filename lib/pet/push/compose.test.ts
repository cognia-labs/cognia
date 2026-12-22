import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { composeBrief, composeGreeting, composeOffer, composeReminder } from "./compose"
import {
  PET_BRIEF_PROMPT,
  PET_GREETING_PROMPT,
  PET_OFFER_PROMPT,
  PET_REMINDER_PROMPT,
  PET_TOPIC_PROMPT,
} from "./prompts"
import { findTopicToOffer } from "./topic"

/** The account publishes its own text for one prompt. */
function publish(prompt: { id: string; contractVersion: number }, body: string) {
  __setPromptOverrideSnapshotForTests(
    buildPromptOverrideSnapshot("test-db", [
      {
        bindingId: "pob",
        promptId: prompt.id,
        scope: "account",
        targetId: "",
        revisionId: `por-${prompt.id}`,
        body,
        contractVersion: prompt.contractVersion,
      },
    ])
  )
}

afterEach(() => {
  __setPromptOverrideSnapshotForTests(null)
  __resetPromptVerdictsForTests()
})

describe("the hidden prompt of a push", () => {
  it("carries what the pet may mention, as data", async () => {
    await expect(composeGreeting("morning", "Today 09:00 Digest")).resolves.toMatch(
      /morning[\s\S]*<agenda>\nToday 09:00 Digest\n<\/agenda>/
    )
    await expect(composeReminder("Water the plants")).resolves.toContain(
      "<task>Water the plants</task>"
    )
    await expect(composeOffer("curling")).resolves.toContain("curling")
    const brief = await composeBrief("curling", [
      { title: "Final", url: "https://e.org/a", content: "x".repeat(2_000) },
    ])
    expect(brief).toContain("https://e.org/a")
    expect(brief!.length).toBeLessThan(2_500)
  })

  it("leaves personal data behind: a greeting without it, no other push at all", async () => {
    const leak = "Call ann@example.com"
    const greeting = await composeGreeting("evening", leak)
    expect(greeting).not.toContain("ann@example.com")
    await expect(composeReminder(leak)).resolves.toBeNull()
    await expect(composeOffer(leak)).resolves.toBeNull()
    await expect(
      composeBrief("curling", [{ title: leak, url: "https://e.org", content: "" }])
    ).resolves.toBeNull()
  })

  it("uses the account's own text for each", async () => {
    publish(PET_GREETING_PROMPT, "Say {{partOfDay}} in haiku. {{agenda}}")
    await expect(composeGreeting("morning", "")).resolves.toMatch(/^Say morning in haiku/)
    publish(PET_BRIEF_PROMPT, "News on {{topic}}: {{results}}")
    await expect(
      composeBrief("curling", [{ title: "Final", url: "https://e.org", content: "won" }])
    ).resolves.toBe("News on curling: Final\nhttps://e.org\nwon")
    publish(PET_OFFER_PROMPT, "Offer {{topic}}")
    await expect(composeOffer("curling")).resolves.toBe("Offer curling")
    publish(PET_REMINDER_PROMPT, "Nudge: {{task}}")
    await expect(composeReminder("Water")).resolves.toBe("Nudge: Water")

    publish(PET_TOPIC_PROMPT, 'Pick one. JSON {"topic":""}')
    const complete = jest.fn(async (_input: { system: string }) => null)
    await findTopicToOffer(
      {
        session: { id: "c1" } as never,
        settings: null,
        state: { watchList: [], declinedTopics: [] },
      },
      { memories: async () => ["Follows curling"], complete }
    )
    expect(complete.mock.calls[0]![0].system).toMatch(/^Pick one/)
  })
})
