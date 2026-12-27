import { estimateTokens } from "@cognia/primitives/token-estimate"

import type { FinishedPart } from "@/lib/ai/generation/summarize-material"
import type { LlmClient, LlmClientCallOptions } from "@/lib/twin/distill/llm"
import { __setHostHistoryReferenceClientForTests } from "@/lib/chat/mentions/host-references"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  LOCAL_PERSON_RUN,
  startToolExecutionRun,
  finishToolExecutionRun,
} from "@/lib/execution/acting-authority"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import {
  SELECTION_ACTION_MAX_TOKENS,
  SELECTION_EXPLAIN_PROMPT,
  SELECTION_TRANSLATE_MAX_TOKENS,
  SELECTION_TRANSLATE_PROMPT,
  promptLanguageName,
  readSelectionSource,
  runSelectionAction,
  type RunSelectionActionInput,
} from "./run-selection-action"

let mockHostProfile = "web-standalone"
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  detectHostProfile: () => mockHostProfile,
}))

afterEach(() => {
  __setPromptOverrideSnapshotForTests(null)
  __resetPromptVerdictsForTests()
})

type Call = { prompt: string; options: LlmClientCallOptions | undefined }

describe("canonical selection visibility", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it.each(["explain", "translate", "summarize"] as const)(
    "%s withholds the selected message, its quote and context for a run without a personal reader",
    async (action) => {
      await getDb().messages.put({
        id: "private",
        sessionId: "source",
        role: "assistant",
        createdAt: 1,
        parts: [{ type: "text", text: "private canonical source" }],
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "test", markedAt: 1 }],
        },
      } as never)
      const client = completeClient(() => "Withheld source.")
      const outcome = await runSelectionAction(
        input({
          action,
          client,
          text: "private selected quote",
          context: "private source context",
          segments: ["private selected segment"],
          source: { sessionId: "source", messageIds: ["private"] },
        })
      )
      expect(outcome).toEqual({ kind: "unavailable", reason: "source-unavailable" })
      expect(client.calls).toHaveLength(0)
    }
  )

  it("allows the separately admitted owner to explain their own personal selection", async () => {
    const run = await startToolExecutionRun(undefined, { localAuthorization: LOCAL_PERSON_RUN })
    await getDb().messages.put({
      id: "private",
      sessionId: "source",
      role: "assistant",
      createdAt: 1,
      parts: [{ type: "text", text: "owner canonical source" }],
      metadata: {
        personalMarks: [{ person: { kind: "local-person" }, source: "test", markedAt: 1 }],
      },
    } as never)
    const client = completeClient(() => "An explanation.")
    await runSelectionAction(
      input({
        client,
        text: "owner selected quote",
        context: "rendered text with a timestamp",
        source: { sessionId: "source", messageIds: ["private"], executionRunId: run.id },
      })
    )
    expect(client.calls[0].prompt).toContain("owner selected quote")
    // What the message says, not what the page drew around it.
    expect(client.calls[0].prompt).toContain("owner canonical source")
    expect(client.calls[0].prompt).not.toContain("rendered text with a timestamp")
    await finishToolExecutionRun(run.id)
  })

  it("does not trust flattened text after its selected canonical source disappears", async () => {
    const run = await startToolExecutionRun(undefined, { localAuthorization: LOCAL_PERSON_RUN })
    const client = completeClient(() => "Withheld source.")
    const outcome = await runSelectionAction(
      input({
        client,
        text: "deleted private quote",
        context: "deleted private context",
        source: { sessionId: "source", messageIds: ["deleted"], executionRunId: run.id },
      })
    )
    expect(outcome).toEqual({ kind: "unavailable", reason: "source-unavailable" })
    expect(client.calls).toHaveLength(0)
    await finishToolExecutionRun(run.id)
  })
})

function completeClient(reply: (prompt: string) => string): LlmClient & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    complete: jest.fn(async (prompt: string, options?: LlmClientCallOptions) => {
      calls.push({ prompt, options })
      return reply(prompt)
    }),
  }
}

function streamingClient(deltas: (prompt: string) => string[]): LlmClient & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    complete: jest.fn(async () => {
      throw new Error("the streaming path should be used")
    }),
    stream: (prompt: string, options?: LlmClientCallOptions) => {
      calls.push({ prompt, options })
      return (async function* () {
        for (const delta of deltas(prompt)) yield delta
      })()
    },
  }
}

const safe = () => true

function input(over: Partial<RunSelectionActionInput>): RunSelectionActionInput {
  return {
    action: "explain",
    text: "memoize the selector",
    language: "English",
    client: completeClient(() => "It caches the result."),
    isPiiSafe: safe,
    ...over,
  }
}

describe("explain", () => {
  it("explains the passage in the requested language, with the surrounding message as reference", async () => {
    const client = completeClient(() => "It caches the result.")
    const outcome = await runSelectionAction(
      input({
        client,
        language: "Simplified Chinese",
        context: "To stop re-renders, memoize the selector and pass it down.",
      })
    )
    expect(outcome).toEqual({ kind: "result", text: "It caches the result.", parts: 1 })
    const [call] = client.calls
    expect(call!.options?.system).toBe(SELECTION_EXPLAIN_PROMPT.defaultBody)
    expect(call!.prompt).toContain("Surrounding message, for reference only")
    expect(call!.prompt).toContain("Passage to explain:\n\nmemoize the selector")
    expect(call!.prompt).toContain("Write the explanation in Simplified Chinese.")
  })

  it("streams the explanation as it grows", async () => {
    const seen: string[] = []
    const outcome = await runSelectionAction(
      input({
        client: streamingClient(() => ["It ", "caches ", "the result."]),
        onPartial: (text) => seen.push(text),
      })
    )
    // The last report is the settled, trimmed text.
    expect(seen).toEqual(["It ", "It caches ", "It caches the result.", "It caches the result."])
    expect(outcome).toMatchObject({ kind: "result", text: "It caches the result." })
  })

  it("numbers the parts of a passage too long for one call", async () => {
    const client = completeClient((prompt) =>
      prompt.includes("part 1 of 2") ? "First." : "Second."
    )
    const outcome = await runSelectionAction(
      input({ client, text: `${"a".repeat(1_200)}\n\n${"b".repeat(1_200)}`, chunkChars: 1_500 })
    )
    expect(outcome).toEqual({
      kind: "result",
      text: "**1/2**\n\nFirst.\n\n**2/2**\n\nSecond.",
      parts: 2,
    })
  })
})

describe("translate", () => {
  it("translates into the target language with a translation prompt", async () => {
    const client = completeClient(() => "Mémoïser le sélecteur")
    const outcome = await runSelectionAction(
      input({ action: "translate", language: "French", client })
    )
    expect(outcome).toMatchObject({ kind: "result", text: "Mémoïser le sélecteur" })
    expect(client.calls[0]!.options?.system).toBe(
      SELECTION_TRANSLATE_PROMPT.defaultBody.replace("{{language}}", "French")
    )
    expect(client.calls[0]!.options?.system).toMatch(/^You translate a passage .* into French\. /)
    expect(client.calls[0]!.prompt).toBe(
      "Passage to translate into French:\n\nmemoize the selector"
    )
  })

  // A translation is a context-free rendering; sending the message would only
  // invite the model to translate it too.
  it("sends no surrounding message", async () => {
    const client = completeClient(() => "x")
    await runSelectionAction(
      input({ action: "translate", client, context: "the whole message around it" })
    )
    expect(client.calls[0]!.prompt).not.toContain("the whole message around it")
  })

  it("continues a long translation as one text, part after part", async () => {
    const client = completeClient((prompt) => (prompt.includes("part 1 of 2") ? "Un." : "Deux."))
    const outcome = await runSelectionAction(
      input({
        action: "translate",
        client,
        text: `${"a".repeat(1_200)}\n\n${"b".repeat(1_200)}`,
        chunkChars: 1_500,
      })
    )
    expect(outcome).toEqual({ kind: "result", text: "Un.\n\nDeux.", parts: 2 })
  })
})

describe("summarize", () => {
  it("delegates to the material summarizer and reports its parts", async () => {
    const client = completeClient(() => "A summary.")
    const progress: unknown[] = []
    const outcome = await runSelectionAction(
      input({ action: "summarize", client, onProgress: (p) => progress.push(p) })
    )
    expect(outcome).toEqual({ kind: "result", text: "A summary.", parts: 1 })
    expect(progress).toContainEqual({ done: 1, total: 1, combining: false })
  })

  it("maps the combining pass onto progress", async () => {
    const client = completeClient(() => "part")
    const progress: { combining: boolean }[] = []
    await runSelectionAction(
      input({
        action: "summarize",
        client,
        text: `${"a".repeat(1_200)}\n\n${"b".repeat(1_200)}`,
        chunkChars: 1_500,
        onProgress: (p) => progress.push(p),
      })
    )
    expect(progress.some((p) => p.combining)).toBe(true)
  })

  // Whole messages: a chunk boundary must fall between two of them, never on a
  // blank line inside one.
  it("splits between the segments it is given, not between paragraphs", async () => {
    const client = completeClient(() => "part")
    const first = `user: ${"a".repeat(300)}`
    // Fits in one chunk on its own, but not after the first message. Split on
    // blank lines, its first paragraph would be packed in with that message and
    // its second sent on alone.
    const second = `assistant: ${"b".repeat(700)}\n\n${"c".repeat(380)}`
    await runSelectionAction(
      input({
        action: "summarize",
        client,
        text: `${first}\n\n${second}`,
        segments: [first, second],
        chunkChars: 1_200,
      })
    )
    const [chunk1, chunk2] = client.calls.map((call) => call.prompt)
    expect(chunk1).toContain(first)
    expect(chunk1).not.toContain("b".repeat(10))
    expect(chunk2).toContain(second)
  })
})

describe("outcomes that are not results", () => {
  it.each(["explain", "translate", "summarize"] as const)(
    "%s: refuses material that fails the PII gate before any call",
    async (action) => {
      const client = completeClient(() => "never")
      const outcome = await runSelectionAction(
        input({
          action,
          client,
          isPiiSafe: (text) => !text.includes("SECRET"),
          text: "a SECRET value",
        })
      )
      expect(outcome).toEqual({ kind: "unavailable", reason: "pii" })
      expect(client.complete).not.toHaveBeenCalled()
    }
  )

  it("gates the surrounding message an explanation would send", async () => {
    const client = completeClient(() => "never")
    const outcome = await runSelectionAction(
      input({
        client,
        context: "context with a SECRET",
        isPiiSafe: (text) => !text.includes("SECRET"),
      })
    )
    expect(outcome).toEqual({ kind: "unavailable", reason: "pii" })
    expect(client.complete).not.toHaveBeenCalled()
  })

  it.each(["explain", "translate", "summarize"] as const)(
    "%s: screens the unsplit selection before chunking so cross-boundary secrets cannot slip through (#05)",
    async (action) => {
      const client = completeClient(() => "never")
      const { hasNoLeakingPii } =
        jest.requireActual<typeof import("@cognia/redact")>("@cognia/redact")
      // Multi-line PEM block split across paragraph/chunk boundaries.
      const pem = [
        "-----BEGIN PRIVATE KEY-----",
        "a".repeat(600),
        "",
        "b".repeat(600),
        "-----END PRIVATE KEY-----",
      ].join("\n")
      const outcome = await runSelectionAction(
        input({
          action,
          client,
          text: pem,
          chunkChars: 1_000,
          isPiiSafe: hasNoLeakingPii,
        })
      )
      expect(outcome).toEqual({ kind: "unavailable", reason: "pii" })
      expect(client.complete).not.toHaveBeenCalled()
    }
  )

  it("screens the full surrounding context before clamping at 4,000 chars (#05)", async () => {
    const client = completeClient(() => "never")
    const { hasNoLeakingPii } =
      jest.requireActual<typeof import("@cognia/redact")>("@cognia/redact")
    const secret = "alice.tester@example.com"
    const context = `${"x".repeat(3_990)} ${secret} ${"y".repeat(3_990)}`
    const outcome = await runSelectionAction(
      input({
        action: "explain",
        client,
        text: "x".repeat(20),
        context,
        isPiiSafe: hasNoLeakingPii,
      })
    )
    expect(outcome).toEqual({ kind: "unavailable", reason: "pii" })
    expect(client.complete).not.toHaveBeenCalled()
  })

  it.each(["explain", "translate", "summarize"] as const)(
    "%s: says no model can run here",
    async (action) => {
      await expect(runSelectionAction(input({ action, client: null }))).resolves.toEqual({
        kind: "unavailable",
        reason: "no-client",
      })
    }
  )

  it("says there is nothing to act on", async () => {
    await expect(runSelectionAction(input({ text: "  \n\n " }))).resolves.toEqual({
      kind: "unavailable",
      reason: "empty",
    })
  })

  it("says the model answered with nothing", async () => {
    await expect(
      runSelectionAction(input({ client: completeClient(() => "   ") }))
    ).resolves.toEqual({ kind: "unavailable", reason: "no-output" })
  })

  it("stops between parts once aborted", async () => {
    const controller = new AbortController()
    const client = completeClient(() => {
      controller.abort()
      return "first"
    })
    await expect(
      runSelectionAction(
        input({
          client,
          signal: controller.signal,
          text: `${"a".repeat(1_200)}\n\n${"b".repeat(1_200)}`,
          chunkChars: 1_500,
        })
      )
    ).rejects.toThrow()
    expect(client.complete).toHaveBeenCalledTimes(1)
  })
})

/** A client that reports the tokens it spent, as every real one does. */
function meteredClient(
  reply: (prompt: string) => { text: string; outputTokens: number }
): LlmClient & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    complete: jest.fn(async (prompt: string, options?: LlmClientCallOptions) => {
      calls.push({ prompt, options })
      const { text, outputTokens } = reply(prompt)
      options?.onUsage?.({
        inputTokens: 1,
        outputTokens,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      })
      return text
    }),
  }
}

const TWO_PARTS = `${"a".repeat(1_200)}\n\n${"b".repeat(1_200)}`
const THREE_PARTS = `${TWO_PARTS}\n\n${"c".repeat(1_200)}`

describe("readSelectionSource (ST75)", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  const seed = (id: string, text: string, { sessionId = "s1", role = "assistant" } = {}) =>
    getDb().messages.put({
      id,
      sessionId,
      role,
      createdAt: 1,
      parts: [{ type: "text", text }],
    } as never)
  const read = (messageIds: string[]) => readSelectionSource({ sessionId: "s1", messageIds })
  const gone = { kind: "unavailable", reason: "source-unavailable" }

  it("reads the stored text of each message, in order", async () => {
    await seed("m1", "the question", { role: "user" })
    await seed("m2", "the answer")
    await expect(read(["m2", "m1"])).resolves.toEqual({
      kind: "ready",
      bodies: ["the answer", "the question"],
    })
  })

  it("is unavailable when a message is missing or belongs to another conversation", async () => {
    await seed("m1", "private", { sessionId: "other" })
    await seed("m2", "the answer")
    await expect(read(["m1"])).resolves.toEqual(gone)
    await expect(read(["m2", "deleted"])).resolves.toEqual(gone)
    await expect(read([])).resolves.toEqual(gone)
  })

  it("leaves out tool inputs and outputs, and a tool-only turn reads as empty (#04)", async () => {
    const tool = {
      type: "tool-Read",
      toolCallId: "t1",
      state: "output-available",
      input: { file_path: "/etc/secrets.env" },
      output: "TOP_SECRET_TOOL_OUTPUT",
    }
    await getDb().messages.bulkAdd([
      {
        id: "m-tools",
        sessionId: "s1",
        role: "assistant",
        parts: [{ type: "text", text: "Visible summary." }, tool],
        createdAt: 3,
      },
      { id: "m-tool-only", sessionId: "s1", role: "assistant", parts: [tool], createdAt: 4 },
    ] as never)
    await expect(read(["m-tools", "m-tool-only"])).resolves.toEqual({
      kind: "ready",
      bodies: ["Visible summary.", ""],
    })
  })

  // A paired device keeps the recent end of a conversation; the rest was
  // refused as if it had been deleted (ST75).
  describe("on a paired device", () => {
    const host = { search: jest.fn(), read: jest.fn(), fingerprint: jest.fn() }

    beforeEach(() => {
      mockHostProfile = "mobile-companion"
      host.read.mockReset()
      __setHostHistoryReferenceClientForTests(host)
    })
    afterEach(() => {
      mockHostProfile = "web-standalone"
      __setHostHistoryReferenceClientForTests(null)
    })

    it("asks the host for a message this device does not have, and only for that one", async () => {
      await seed("recent", "a synced reply")
      host.read.mockImplementation(async (_kind: string, id: string) => ({
        id,
        fingerprint: "fp",
        body: "assistant: an older reply",
      }))
      await expect(read(["older", "recent"])).resolves.toEqual({
        kind: "ready",
        bodies: ["assistant: an older reply", "a synced reply"],
      })
      expect(host.read.mock.calls).toEqual([["message", "s1#older"]])
    })

    it("says the host did not answer rather than that the message is gone", async () => {
      host.read.mockRejectedValue(new Error("offline"))
      await expect(read(["older"])).resolves.toEqual({
        kind: "unavailable",
        reason: "source-unreachable",
      })
    })

    it("keeps what the host withholds or no longer has unavailable", async () => {
      host.read.mockResolvedValueOnce({ id: "s1#older", fingerprint: null, body: null })
      await expect(read(["older"])).resolves.toEqual(gone)
      host.read.mockResolvedValueOnce({
        id: "s1#older",
        fingerprint: "fp",
        body: "assistant: [Withheld: personal content of Host owner]",
      })
      await expect(read(["older"])).resolves.toEqual(gone)
    })

    it("reads a message that only mentions the placeholder, and one with nothing to say", async () => {
      const mention = "assistant: it printed [Withheld: personal content of Host owner] again"
      host.read.mockImplementation(async (_kind: string, id: string) => ({
        id,
        fingerprint: "fp",
        body: id.endsWith("mention") ? mention : null,
      }))
      await expect(read(["mention", "empty"])).resolves.toEqual({
        kind: "ready",
        bodies: [mention, ""],
      })
    })
  })
})

describe("a part that comes back empty (ST76)", () => {
  it.each(["explain", "translate"] as const)(
    "%s: keeps the finished parts under their numbers and names the missing one",
    async (action) => {
      const client = completeClient((prompt) =>
        prompt.includes("part 2 of 3") ? "" : prompt.includes("part 1 of 3") ? "First." : "Third."
      )
      await expect(
        runSelectionAction(input({ action, client, text: THREE_PARTS, chunkChars: 1_500 }))
      ).resolves.toEqual({
        kind: "incomplete",
        text: "**1/3**\n\nFirst.\n\n**3/3**\n\nThird.",
        parts: 3,
        missing: [2],
      })
    }
  )

  it("summarize: does not merge a summary with a part missing", async () => {
    const client = completeClient((prompt) =>
      prompt.includes("part 2 of 2") ? "" : prompt.includes("part 1 of 2") ? "First." : "Merged."
    )
    await expect(
      runSelectionAction(input({ action: "summarize", client, text: TWO_PARTS, chunkChars: 1_500 }))
    ).resolves.toEqual({ kind: "incomplete", text: "**1/2**\n\nFirst.", parts: 2, missing: [2] })
    expect(client.calls).toHaveLength(2)
  })

  it.each(["explain", "translate", "summarize"] as const)(
    "%s: a retry sends only the missing part",
    async (action) => {
      const finished: FinishedPart[] = []
      const base = { action, text: TWO_PARTS, chunkChars: 1_500 } as const
      await runSelectionAction(
        input({
          ...base,
          client: completeClient((prompt) => (prompt.includes("part 1 of 2") ? "First." : "")),
          onPart: (part) => finished.push(part),
        })
      )
      const retry = completeClient((prompt) =>
        prompt.includes("Combine these") ? "Merged." : "Second."
      )
      const outcome = await runSelectionAction(input({ ...base, client: retry, finished }))
      expect(retry.calls[0]!.prompt).toContain("part 2 of 2")
      expect(retry.calls.some((call) => call.prompt.includes("part 1 of 2"))).toBe(false)
      expect(outcome).toMatchObject({
        kind: "result",
        text: {
          explain: "**1/2**\n\nFirst.\n\n**2/2**\n\nSecond.",
          translate: "First.\n\nSecond.",
          summarize: "Merged.",
        }[action],
      })
    }
  )

  it("does not reuse a part made from other text", async () => {
    const client = completeClient(() => "Fresh.")
    await runSelectionAction(
      input({
        client,
        text: TWO_PARTS,
        chunkChars: 1_500,
        finished: [{ index: 0, source: "something else", text: "Stale." }],
      })
    )
    expect(client.calls).toHaveLength(2)
  })
})

describe("an answer that arrives after the stop (ST77)", () => {
  it.each(["explain", "translate", "summarize"] as const)(
    "%s: is thrown away, not returned as a result",
    async (action) => {
      const controller = new AbortController()
      const client = completeClient(() => {
        controller.abort()
        return "A late answer."
      })
      await expect(
        runSelectionAction(input({ action, client, signal: controller.signal }))
      ).rejects.toMatchObject({ name: "AbortError" })
    }
  )
})

describe("the output budget of a translation (ST78)", () => {
  it("cuts the passage so each part's translation fits", async () => {
    const client = completeClient(() => "ok")
    const text = Array.from({ length: 40 }, (_, i) => `第${i}段。${"译".repeat(300)}`).join("\n\n")
    await runSelectionAction(input({ action: "translate", client, text }))
    expect(client.calls.length).toBeGreaterThan(1)
    for (const { prompt, options } of client.calls) {
      const passage = prompt.slice(prompt.indexOf("\n\n") + 2)
      expect(estimateTokens(passage) * 2).toBeLessThanOrEqual(options!.maxTokens!)
    }
    // Nothing was dropped on the way.
    const sent = client.calls.map((call) => call.prompt).join("\n")
    for (let i = 0; i < 40; i += 1) expect(sent).toContain(`第${i}段。`)
  })

  it("translates a part again in halves when its translation was cut", async () => {
    const paragraph = (mark: string) => `${mark} ${"word ".repeat(100)}`.trim()
    const text = `${paragraph("ALPHA")}\n\n${paragraph("OMEGA")}`
    const client = meteredClient((prompt) =>
      prompt.includes("ALPHA") && prompt.includes("OMEGA")
        ? { text: "cut mid-sen", outputTokens: SELECTION_TRANSLATE_MAX_TOKENS }
        : { text: prompt.includes("ALPHA") ? "Un." : "Deux.", outputTokens: 5 }
    )
    await expect(runSelectionAction(input({ action: "translate", client, text }))).resolves.toEqual(
      {
        kind: "result",
        text: "Un.\n\nDeux.",
        parts: 1,
      }
    )
  })

  it("says so when an answer was cut and cannot be split", async () => {
    const client = meteredClient(() => ({
      text: "It caches the",
      outputTokens: SELECTION_ACTION_MAX_TOKENS,
    }))
    await expect(runSelectionAction(input({ client }))).resolves.toEqual({
      kind: "result",
      text: "It caches the",
      parts: 1,
      truncated: true,
    })
  })

  it("sends a passage that fits as it was selected, indentation included", async () => {
    const client = completeClient(() => "ok")
    const code = "def a():\n    x = 1\n\n\n    return x"
    await runSelectionAction(input({ client, text: code }))
    expect(client.calls[0]!.prompt).toContain(code)
  })
})

describe("the text around the selection (ST79)", () => {
  const body = `FIRST same words ${"x".repeat(6_000)} SECOND same words`

  it("reads around the occurrence that was selected", async () => {
    const client = completeClient(() => "ok")
    await runSelectionAction(
      input({
        client,
        text: "same words",
        context: body,
        position: { rendered: body, offset: body.lastIndexOf("same words") },
      })
    )
    const [{ prompt }] = client.calls
    expect(prompt).toContain("Surrounding message, for reference only")
    expect(prompt).toContain("SECOND same words")
    expect(prompt).not.toContain("FIRST")
  })

  it("does not call text surrounding when it cannot tell where the selection is", async () => {
    const client = completeClient(() => "ok")
    await runSelectionAction(input({ client, text: "same words", context: body }))
    const [{ prompt }] = client.calls
    expect(prompt).not.toContain("Surrounding message")
    expect(prompt).toContain("The beginning of the message the passage was taken from")
  })
})

describe("promptLanguageName", () => {
  it.each([
    ["zh-CN", "Simplified Chinese"],
    ["zh-TW", "Traditional Chinese"],
    ["fr", "French"],
    ["ja", "Japanese"],
    ["", "English"],
  ])("names %s as %s", (tag, name) => {
    expect(promptLanguageName(tag)).toBe(name)
  })

  it("returns a tag it cannot name as the tag", () => {
    expect(promptLanguageName("not a tag!")).toBe("not a tag!")
  })
})

describe("Prompt Center overrides", () => {
  it("sends a published session override of the explain prompt for that conversation only", async () => {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob",
          promptId: SELECTION_EXPLAIN_PROMPT.id,
          scope: "session",
          targetId: "s-1",
          revisionId: "por-selection-explain",
          body: "Explain it like a pirate.",
          contractVersion: SELECTION_EXPLAIN_PROMPT.contractVersion,
        },
      ])
    )
    const inSession = completeClient(() => "Arr.")
    await runSelectionAction(input({ client: inSession, promptContext: { sessionId: "s-1" } }))
    expect(inSession.calls[0]!.options?.system).toBe("Explain it like a pirate.")

    const elsewhere = completeClient(() => "x")
    await runSelectionAction(input({ client: elsewhere, promptContext: { sessionId: "s-2" } }))
    expect(elsewhere.calls[0]!.options?.system).toBe(SELECTION_EXPLAIN_PROMPT.defaultBody)
  })

  it("renders the target language into a translate override", async () => {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob",
          promptId: SELECTION_TRANSLATE_PROMPT.id,
          scope: "workspace",
          targetId: "ws-1",
          revisionId: "por-selection-translate",
          body: "Into {{language}}, formally.",
          contractVersion: SELECTION_TRANSLATE_PROMPT.contractVersion,
        },
      ])
    )
    const client = completeClient(() => "Bonjour")
    await runSelectionAction(
      input({
        action: "translate",
        language: "French",
        client,
        promptContext: { sessionId: "s-1", workspaceId: "ws-1" },
      })
    )
    expect(client.calls[0]!.options?.system).toBe("Into French, formally.")
  })
})
