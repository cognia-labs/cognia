import {
  DOCUMENT_REWRITE_MAX_TOKENS,
  enhancePrompt,
  rewriteDocumentText,
  ENHANCE_MODES,
  ENHANCE_STYLE_PROMPTS,
  ENHANCE_SYSTEM_PROMPT,
  DEFAULT_VARIANT_COUNT,
  MAX_ENHANCED_LEN,
  type EnhanceMode,
} from "./enhance"
import {
  __overridePromptsForTests,
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { validatePromptBody } from "@/lib/prompts/template"
import type { PromptDefinitionV1 } from "@/lib/prompts/types"
import type { LlmClient } from "@/lib/twin/distill/llm"

function stubClient(reply: string | ((prompt: string) => string)): {
  client: LlmClient
  calls: { prompt: string; system?: string }[]
} {
  const calls: { prompt: string; system?: string }[] = []
  const client: LlmClient = {
    complete: async (prompt, options) => {
      calls.push({ prompt, system: options?.system })
      return typeof reply === "function" ? reply(prompt) : reply
    },
  }
  return { client, calls }
}

const safe = () => true
const unsafe = () => false

describe("enhancePrompt", () => {
  it("rewrites a draft for each non-variants mode", async () => {
    for (const mode of ENHANCE_MODES.filter((m) => m !== "variants")) {
      const { client } = stubClient("Cleaned up version of the prompt.")
      const res = await enhancePrompt("make thing", mode as EnhanceMode, {
        client,
        isPiiSafe: safe,
      })
      expect(res).toEqual({ kind: "rewrite", text: "Cleaned up version of the prompt." })
    }
  })

  it("passes a system prompt and a style-specific instruction", async () => {
    const { client, calls } = stubClient("better")
    await enhancePrompt("draft", "technical", { client, isPiiSafe: safe })
    expect(calls[0].system).toMatch(/prompt-editing assistant/i)
    expect(calls[0].prompt).toMatch(/technical terminology/i)
    expect(calls[0].prompt).toContain("draft")
  })

  it("strips markdown fences and wrapping quotes from a rewrite", async () => {
    const { client } = stubClient('```\n"Quoted and fenced"\n```')
    const res = await enhancePrompt("x", "improve", { client, isPiiSafe: safe })
    expect(res).toEqual({ kind: "rewrite", text: "Quoted and fenced" })
  })

  it("skips with reason 'empty' for blank drafts without calling the model", async () => {
    const { client, calls } = stubClient("unused")
    const res = await enhancePrompt("   ", "improve", { client, isPiiSafe: safe })
    expect(res).toEqual({ kind: "skipped", reason: "empty" })
    expect(calls).toHaveLength(0)
  })

  it("skips with reason 'pii' when the draft fails the gate (no model call)", async () => {
    const { client, calls } = stubClient("unused")
    const res = await enhancePrompt("my key is sk-123", "improve", { client, isPiiSafe: unsafe })
    expect(res).toEqual({ kind: "skipped", reason: "pii" })
    expect(calls).toHaveLength(0)
  })

  it("skips with 'no-output' when the rewrite is identical to the draft", async () => {
    const { client } = stubClient("same")
    const res = await enhancePrompt("same", "improve", { client, isPiiSafe: safe })
    expect(res).toEqual({ kind: "skipped", reason: "no-output" })
  })

  it("skips with 'no-output' when the rewrite is empty after cleanup", async () => {
    const { client } = stubClient("```\n```")
    const res = await enhancePrompt("draft", "improve", { client, isPiiSafe: safe })
    expect(res).toEqual({ kind: "skipped", reason: "no-output" })
  })

  it("skips with 'no-output' when the rewrite exceeds the length cap", async () => {
    const { client } = stubClient("x".repeat(MAX_ENHANCED_LEN + 1))
    const res = await enhancePrompt("draft", "improve", { client, isPiiSafe: safe })
    expect(res).toEqual({ kind: "skipped", reason: "no-output" })
  })

  describe("variants mode", () => {
    it("parses a JSON array of variants", async () => {
      const { client, calls } = stubClient('["one", "two", "three"]')
      const res = await enhancePrompt("draft", "variants", { client, isPiiSafe: safe })
      expect(res).toEqual({ kind: "variants", variants: ["one", "two", "three"] })
      expect(calls[0].prompt).toContain(`${DEFAULT_VARIANT_COUNT} alternative`)
    })

    it("tolerates prose around the JSON array", async () => {
      const { client } = stubClient('Here you go:\n["alpha", "beta"]\nHope that helps!')
      const res = await enhancePrompt("draft", "variants", { client, isPiiSafe: safe })
      expect(res).toEqual({ kind: "variants", variants: ["alpha", "beta"] })
    })

    it("drops non-string entries, blanks, and exact-draft echoes", async () => {
      const { client } = stubClient('["draft", "", 42, "good one"]')
      const res = await enhancePrompt("draft", "variants", { client, isPiiSafe: safe })
      expect(res).toEqual({ kind: "variants", variants: ["good one"] })
    })

    it("skips with 'no-output' when the model returns non-JSON", async () => {
      const { client } = stubClient("not json at all")
      const res = await enhancePrompt("draft", "variants", { client, isPiiSafe: safe })
      expect(res).toEqual({ kind: "skipped", reason: "no-output" })
    })

    it("skips with 'no-output' when the JSON is not an array", async () => {
      const { client } = stubClient('{"not": "an array"}')
      const res = await enhancePrompt("draft", "variants", { client, isPiiSafe: safe })
      expect(res).toEqual({ kind: "skipped", reason: "no-output" })
    })

    it("skips with 'no-output' when every variant is filtered out", async () => {
      const { client } = stubClient('["draft", ""]')
      const res = await enhancePrompt("draft", "variants", { client, isPiiSafe: safe })
      expect(res).toEqual({ kind: "skipped", reason: "no-output" })
    })
  })

  it("forwards the abort signal to the client", async () => {
    const ac = new AbortController()
    let seen: AbortSignal | undefined
    const client: LlmClient = {
      complete: async (_p, o) => {
        seen = o?.abortSignal
        return "ok rewrite"
      },
    }
    await enhancePrompt("draft", "improve", { client, isPiiSafe: safe, signal: ac.signal })
    expect(seen).toBe(ac.signal)
  })

  it("defaults to the real PII gate when none is injected", async () => {
    // The shared gate rejects an obvious credential, so this skips without a call.
    const { client, calls } = stubClient("unused")
    const res = await enhancePrompt(
      "token sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "improve",
      { client }
    )
    expect(res.kind).toBe("skipped")
    expect(calls).toHaveLength(0)
  })
})

describe("rewriteDocumentText", () => {
  const FENCE = "```"
  const DOCUMENT = [
    'Run "pnpm build" in `apps/web`.',
    "",
    `${FENCE}ts`,
    'import x from "./lib/x"',
    FENCE,
    "",
    "Then open /etc/hosts.",
  ].join("\n")

  const rewrite = (text: string, reply: string, mode: EnhanceMode = "improve") =>
    rewriteDocumentText(text, mode, { client: stubClient(reply).client, isPiiSafe: safe })

  // The composer's cleanup removed every fence and an outer pair of quotes,
  // which in a document are content (ST64).
  it("hands back fences, quotes and paths exactly as the model returned them", async () => {
    await expect(rewrite(DOCUMENT, DOCUMENT)).resolves.toEqual({ kind: "rewrite", text: DOCUMENT })
  })

  it("keeps a fence and quotes that were part of the selection", async () => {
    const fenced = `${FENCE}js\nconst a = 1\n${FENCE}`
    await expect(rewrite(fenced, fenced)).resolves.toEqual({ kind: "rewrite", text: fenced })
    await expect(rewrite('"Ship it"', '"Release it"')).resolves.toEqual({
      kind: "rewrite",
      text: '"Release it"',
    })
  })

  it("takes off a fence or quotes the model wrapped around the whole answer", async () => {
    await expect(rewrite("plain text", `${FENCE}\nBetter text\n${FENCE}`)).resolves.toEqual({
      kind: "rewrite",
      text: "Better text",
    })
    await expect(rewrite(DOCUMENT, `${FENCE}markdown\n${DOCUMENT}\n${FENCE}`)).resolves.toEqual({
      kind: "rewrite",
      text: DOCUMENT,
    })
    await expect(rewrite("plain text", '"Better text"')).resolves.toEqual({
      kind: "rewrite",
      text: "Better text",
    })
  })

  it("does not mistake two blocks, or two quoted words, for one wrapper", async () => {
    const blocks = `${FENCE}js\na\n${FENCE}\nand\n${FENCE}js\nb\n${FENCE}`
    await expect(rewrite("plain text", blocks)).resolves.toEqual({ kind: "rewrite", text: blocks })
    await expect(rewrite("plain text", '"A" and "B"')).resolves.toEqual({
      kind: "rewrite",
      text: '"A" and "B"',
    })
  })

  it("puts back the whitespace around the selection", async () => {
    await expect(rewrite("  old words\n", "new words")).resolves.toEqual({
      kind: "rewrite",
      text: "  new words\n",
    })
  })

  // 2,048 tokens and 8,000 characters whatever the input (ST65).
  it("asks for room that grows with the text", async () => {
    const budgets: number[] = []
    const client: LlmClient = {
      complete: async (_prompt, options) => {
        budgets.push(options!.maxTokens!)
        return "ok"
      },
    }
    await rewriteDocumentText("short", "improve", { client, isPiiSafe: safe })
    await rewriteDocumentText("字".repeat(4_000), "improve", { client, isPiiSafe: safe })
    expect(budgets[0]).toBeLessThan(1_000)
    expect(budgets[1]).toBeGreaterThanOrEqual(6_000)
    expect(budgets[1]).toBeLessThanOrEqual(DOCUMENT_REWRITE_MAX_TOKENS)
  })

  it("returns a long rewrite whole", async () => {
    const long = "word ".repeat(3_000).trim()
    await expect(rewrite(long, long)).resolves.toEqual({ kind: "rewrite", text: long })
  })

  it("refuses a text that cannot fit, without sending it", async () => {
    const { client, calls } = stubClient("unused")
    await expect(
      rewriteDocumentText("字".repeat(DOCUMENT_REWRITE_MAX_TOKENS + 1), "concise", {
        client,
        isPiiSafe: safe,
      })
    ).resolves.toEqual({ kind: "skipped", reason: "tooLong" })
    expect(calls).toHaveLength(0)
  })

  it.each(["improve", "variants"] as const)(
    "%s: refuses an answer that was cut instead of handing over the part that arrived",
    async (mode) => {
      const client: LlmClient = {
        complete: async (_prompt, options) => {
          options!.onUsage!({
            inputTokens: 1,
            outputTokens: options!.maxTokens!,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          })
          return '["half", "a sent'
        },
      }
      await expect(
        rewriteDocumentText("some words", mode, { client, isPiiSafe: safe })
      ).resolves.toEqual({ kind: "skipped", reason: "tooLong" })
    }
  )

  it("offers variants without the source among them", async () => {
    await expect(
      rewrite("old words", '["old words", "new words", "new words"]', "variants")
    ).resolves.toEqual({ kind: "variants", variants: ["new words"] })
  })

  it("skips blank text and text that fails the PII gate without a call", async () => {
    const { client, calls } = stubClient("unused")
    await expect(
      rewriteDocumentText(" \n ", "improve", { client, isPiiSafe: safe })
    ).resolves.toEqual({ kind: "skipped", reason: "empty" })
    await expect(
      rewriteDocumentText("my key", "improve", { client, isPiiSafe: unsafe })
    ).resolves.toEqual({ kind: "skipped", reason: "pii" })
    expect(calls).toHaveLength(0)
  })

  it("says nothing came back, and throws away an answer that arrives after the abort", async () => {
    await expect(rewrite("words", "  ")).resolves.toEqual({ kind: "skipped", reason: "no-output" })
    const controller = new AbortController()
    const client: LlmClient = {
      complete: async () => {
        controller.abort()
        return "late"
      },
    }
    await expect(
      rewriteDocumentText("words", "improve", {
        client,
        isPiiSafe: safe,
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
  })
})

describe("customized enhance prompts (ADR-0236)", () => {
  afterEach(() => __setPromptOverrideSnapshotForTests(null))

  it("sends the shipped system text and style line with no override", async () => {
    const { client, calls } = stubClient("Better.")
    await enhancePrompt("make it better", "concise", { client, isPiiSafe: safe })
    expect(calls[0].system).toBe(ENHANCE_SYSTEM_PROMPT.defaultBody)
    expect(calls[0].prompt).toContain(
      `Requested style: ${ENHANCE_STYLE_PROMPTS.concise.defaultBody}`
    )
  })

  it("applies a workspace style override to that mode only", async () => {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob",
          promptId: ENHANCE_STYLE_PROMPTS.concise.id,
          scope: "workspace",
          targetId: "ws-1",
          revisionId: "por",
          body: "At most two sentences.",
          contractVersion: ENHANCE_STYLE_PROMPTS.concise.contractVersion,
        },
      ])
    )
    const concise = stubClient("Better.")
    await enhancePrompt("make it better", "concise", {
      client: concise.client,
      isPiiSafe: safe,
      promptContext: { workspaceId: "ws-1" },
    })
    expect(concise.calls[0].prompt).toContain("Requested style: At most two sentences.")

    const detailed = stubClient("Better.")
    await enhancePrompt("make it better", "detailed", {
      client: detailed.client,
      isPiiSafe: safe,
      promptContext: { workspaceId: "ws-1" },
    })
    expect(detailed.calls[0].prompt).toContain(ENHANCE_STYLE_PROMPTS.detailed.defaultBody)
  })
})

/** A body that meets `def`'s contract and cannot be mistaken for the shipped text. */
function sentinelBody(def: PromptDefinitionV1): string {
  const placeholders = def.variables.filter((v) => v.required).map((v) => `{{${v.name}}}`)
  return [`SENTINEL-${def.id}`, ...placeholders, ...def.requiredFragments].join(" ")
}

/** The longest placeholder-free run of the shipped body: seeing it means the default was sent. */
function shippedMarker(def: PromptDefinitionV1): string {
  const runs = def.defaultBody.split(/\{\{[^}]*\}\}/).map((run) => run.trim())
  return runs.reduce((a, b) => (b.length > a.length ? b : a), "").slice(0, 60)
}

describe("a published style prompt reaches the model (ADR-0236)", () => {
  afterEach(() => __setPromptOverrideSnapshotForTests(null))

  const styles = Object.entries(ENHANCE_STYLE_PROMPTS) as [
    Exclude<EnhanceMode, "variants">,
    PromptDefinitionV1,
  ][]

  it.each(styles)(
    "the %s mode sends its account override, not the shipped style",
    async (mode, def) => {
      const body = sentinelBody(def)
      expect(validatePromptBody(def, body)).toEqual([])
      __overridePromptsForTests([[def, body]])
      const { client, calls } = stubClient("A rewritten draft.")

      const res = await enhancePrompt("make it better", mode, { client, isPiiSafe: safe })

      expect(res).toEqual({ kind: "rewrite", text: "A rewritten draft." })
      expect(calls).toHaveLength(1)
      expect(calls[0].prompt).toContain(`Requested style: SENTINEL-${def.id}`)
      expect(calls[0].prompt).not.toContain(shippedMarker(def))
    }
  )
})
