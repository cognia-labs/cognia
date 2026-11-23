/**
 * Coverage for `IndexPageAgent` — LLM-driven (with mock) + the markdown
 * post-processing exposed via `__TESTING__`.
 */

import {
  __TESTING__,
  assembleIndexPage,
  runIndexPageAgent,
  type ArticleSummary,
} from "./index-page-agent"
import type { LlmClient } from "@/lib/twin/distill/llm"
import { WikiPiiBlockedError } from "./module-article-agent"
import { WIKI_SYSTEM_VOICE_PROMPT } from "../prompts"
import {
  __overridePromptsForTests,
  __setPromptOverrideSnapshotForTests,
} from "@/lib/prompts/snapshot"
import { validatePromptBody } from "@/lib/prompts/template"

const ARTICLES: ArticleSummary[] = [
  { slug: "lib-twin", module: "lib/twin", summary: "twin runtime", pageRank: 0.9 },
  { slug: "lib-wiki", module: "lib/wiki", summary: "wiki indexer", pageRank: 0.7 },
]

const SAMPLE_INDEX = [
  "# Cognia code wiki",
  "",
  "Overview paragraph.",
  "",
  "## Twin",
  "- **`lib/twin/`** — runtime. See [[lib-twin]].",
  "",
  "## Wiki",
  "- **`lib/wiki/`** — indexer. See [[lib-wiki]].",
].join("\n")

describe("runIndexPageAgent", () => {
  it("invokes the LLM with articles ordered by pageRank descending", async () => {
    const calls: { prompt: string }[] = []
    const llm: LlmClient = {
      async complete(prompt) {
        calls.push({ prompt })
        return SAMPLE_INDEX
      },
    }
    // Pass articles in reverse order; the agent should re-sort them in the prompt.
    const draft = await runIndexPageAgent({ llm }, [...ARTICLES].reverse())
    expect(calls).toHaveLength(1)
    const prompt = calls[0].prompt
    const idxA = prompt.indexOf("[[lib-twin]]")
    const idxB = prompt.indexOf("[[lib-wiki]]")
    expect(idxA).toBeGreaterThanOrEqual(0)
    expect(idxA).toBeLessThan(idxB)
    expect(draft.contentMd).toContain("# Cognia code wiki")
    expect(draft.referencedSlugs.sort()).toEqual(["lib-twin", "lib-wiki"])
  })
})

// X13: every module path is part of the index request.
describe("runIndexPageAgent PII gate", () => {
  it("sends nothing when a module path carries PII", async () => {
    const complete = jest.fn(async () => SAMPLE_INDEX)
    await expect(
      runIndexPageAgent({ llm: { complete } }, [
        ...ARTICLES,
        { slug: "c", module: "customers/jane.doe@acme.com", summary: "notes", pageRank: 0.1 },
      ])
    ).rejects.toBeInstanceOf(WikiPiiBlockedError)
    expect(complete).not.toHaveBeenCalled()
  })
})

describe("assembleIndexPage", () => {
  it("strips a leading ```markdown fence", () => {
    const fenced = "```markdown\n" + SAMPLE_INDEX + "\n```"
    const draft = assembleIndexPage(ARTICLES, fenced)
    expect(draft.contentMd).not.toContain("```markdown")
    expect(draft.contentMd).toContain("# Cognia code wiki")
  })

  it("collects every [[slug]] reference into referencedSlugs", () => {
    const draft = assembleIndexPage(ARTICLES, SAMPLE_INDEX)
    expect(draft.referencedSlugs.sort()).toEqual(["lib-twin", "lib-wiki"])
  })

  it("dedupes repeated [[slug]] references", () => {
    const draft = assembleIndexPage(ARTICLES, SAMPLE_INDEX + "\n[[lib-twin]] again")
    expect(draft.referencedSlugs.filter((s) => s === "lib-twin")).toHaveLength(1)
  })

  it("throws when the body references a slug that doesn't exist", () => {
    const broken = SAMPLE_INDEX + "\n- [[ghost]]"
    expect(() => assembleIndexPage(ARTICLES, broken)).toThrow(/unresolved slugs/)
  })
})

describe("internal helpers", () => {
  it("stripFencedBody returns the inner body", () => {
    expect(__TESTING__.stripFencedBody("```\nbody\n```")).toBe("body")
  })

  it("stripFencedBody passes through unfenced input", () => {
    expect(__TESTING__.stripFencedBody("plain")).toBe("plain")
  })

  it("collectReferencedSlugs returns sorted unique slugs", () => {
    expect(__TESTING__.collectReferencedSlugs("[[zebra]] [[apple]] [[apple]]")).toEqual([
      "apple",
      "zebra",
    ])
  })

  it("MAX_OUTPUT_TOKENS is exposed", () => {
    expect(__TESTING__.MAX_OUTPUT_TOKENS).toBeGreaterThan(500)
  })
})

describe("runIndexPageAgent (published wiki voice reaches the model, ADR-0236)", () => {
  afterEach(() => __setPromptOverrideSnapshotForTests(null))

  it("sends the published knowledge.wiki.voice system prompt, not the shipped one", async () => {
    const def = WIKI_SYSTEM_VOICE_PROMPT
    const body = "SENTINEL-knowledge.wiki.voice-index-page Write terse Markdown for agents."
    expect(validatePromptBody(def, body)).toEqual([])
    __overridePromptsForTests([[def, body]])

    let seenSystem = ""
    const llm: LlmClient = {
      async complete(_prompt, options) {
        seenSystem = options?.system ?? ""
        return SAMPLE_INDEX
      },
    }
    await runIndexPageAgent({ llm }, ARTICLES)
    expect(seenSystem).toContain("SENTINEL-knowledge.wiki.voice-index-page")
    expect(seenSystem).not.toContain(def.defaultBody.slice(0, 80))
  })
})
