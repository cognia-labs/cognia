import {
  DEFAULT_MEMORY_CONFIG,
  type MemoryConfig,
} from "@cognia/plugin-contract/types/memory/memory"
import type { LlmClient } from "@/lib/twin/distill/llm"
import type { MemoryCandidate } from "@cognia/memory/write"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import {
  EPISODIC_DISTILL_REQUEST_PROMPT,
  EPISODIC_DISTILL_SYSTEM_PROMPT,
  distillEpisodes,
  runEpisodicDistill,
  type RunEpisodicDistillDeps,
  type RunEpisodicDistillInput,
} from "./run-episodic-distill"

function client(reply: string | (() => Promise<string>)): LlmClient {
  return { complete: jest.fn(async () => (typeof reply === "string" ? reply : reply())) }
}

const transcript = [
  { id: "m1", role: "user", text: "Should we use Postgres or Mongo?" },
  { id: "m2", role: "assistant", text: "Postgres fits better." },
]

describe("distillEpisodes", () => {
  it("parses episodic candidates from JSON", async () => {
    const reply = JSON.stringify({
      episodes: [{ text: "Decided to use Postgres", importance: 7 }],
    })
    const out = await distillEpisodes(transcript, client(reply))
    expect(out).toEqual([
      {
        type: "episodic",
        text: "Decided to use Postgres",
        importance: 7,
        sourceMessageIds: ["m1", "m2"],
      },
    ])
  })

  it("keeps the messages an episode says it comes from, and only ones that exist (M31)", async () => {
    const reply = JSON.stringify({
      episodes: [
        { text: "a", from: [1, 1, 9] },
        { text: "b", from: "nonsense" },
      ],
    })
    const out = await distillEpisodes(transcript, client(reply))
    expect(out.map((episode) => episode.sourceMessageIds)).toEqual([["m1"], ["m1", "m2"]])
  })

  it("clamps importance and defaults it", async () => {
    const reply = JSON.stringify({
      episodes: [{ text: "a", importance: 50 }, { text: "b" }],
    })
    const out = await distillEpisodes(transcript, client(reply))
    expect(out.map((e) => e.importance)).toEqual([10, 5])
  })

  it("drops empty-text episodes", async () => {
    const reply = JSON.stringify({ episodes: [{ text: "  ", importance: 5 }] })
    expect(await distillEpisodes(transcript, client(reply))).toEqual([])
  })

  it("asks nothing about an empty stretch", async () => {
    const c = client("{}")
    expect(await distillEpisodes([], c)).toEqual([])
    expect(c.complete).not.toHaveBeenCalled()
  })

  it("tells nothing notable, a failed call and a bad answer apart (M30)", async () => {
    await expect(distillEpisodes(transcript, client('{"episodes":[]}'))).resolves.toEqual([])
    await expect(distillEpisodes(transcript, client("nope"))).rejects.toMatchObject({
      code: "extraction_parse_failed",
    })
    await expect(distillEpisodes(transcript, client('{"memories":[]}'))).rejects.toMatchObject({
      code: "extraction_parse_failed",
    })
    await expect(
      distillEpisodes(
        transcript,
        client(async () => {
          throw new Error("401")
        })
      )
    ).rejects.toMatchObject({ code: "extraction_provider_failed" })
  })

  it("sends the shipped system prompt and request around the transcript", async () => {
    const c = client(JSON.stringify({ episodes: [] }))
    await distillEpisodes(transcript, c)
    const [prompt, options] = (c.complete as jest.Mock).mock.calls[0]
    expect(options.system).toBe(EPISODIC_DISTILL_SYSTEM_PROMPT.defaultBody)
    expect(prompt).toBe(
      [
        "Conversation:\n[1] user: Should we use Postgres or Mongo?\n[2] assistant: Postgres fits better.",
        "",
        'Distill 0–3 episodic memories. Skip anything trivial; return {"episodes":[]}',
        "if nothing notable. Each: a single self-contained sentence in the user's",
        "language, importance 1–10.",
        'Return JSON: {"episodes":[{"text","importance","from"}]}, where "from" lists',
        "the numbers of the messages it is drawn from. Lines marked [earlier] only",
        "explain the rest; distill nothing from them.",
      ].join("\n")
    )
  })

  it("shows what an earlier distill covered, but never cites it", async () => {
    const c = client(JSON.stringify({ episodes: [{ text: "Chose Postgres", from: [1] }] }))
    const earlier = { id: "u0", role: "user", text: "We need a database", earlier: true }
    const [episode] = await distillEpisodes([earlier, ...transcript], c)
    expect((c.complete as jest.Mock).mock.calls[0][0]).toContain(
      "[earlier] user: We need a database\n[1] user: Should we use Postgres or Mongo?"
    )
    expect(episode?.sourceMessageIds).toEqual([transcript[0]!.id])

    await expect(distillEpisodes([earlier], c)).resolves.toEqual([])
    expect(c.complete).toHaveBeenCalledTimes(1)
  })

  describe("Prompt Center overrides", () => {
    afterEach(() => {
      __setPromptOverrideSnapshotForTests(null)
      __resetPromptVerdictsForTests()
    })

    it("sends a published system and request override", async () => {
      __setPromptOverrideSnapshotForTests(
        buildPromptOverrideSnapshot("test-db", [
          {
            bindingId: "pob-sys",
            promptId: EPISODIC_DISTILL_SYSTEM_PROMPT.id,
            scope: "account",
            targetId: "",
            revisionId: "por-episodic-system",
            body: "Distill episodes as JSON.",
            contractVersion: EPISODIC_DISTILL_SYSTEM_PROMPT.contractVersion,
          },
          {
            bindingId: "pob-req",
            promptId: EPISODIC_DISTILL_REQUEST_PROMPT.id,
            scope: "account",
            targetId: "",
            revisionId: "por-episodic-request",
            body: 'Transcript:\n{{conversation}}\nReply {"episodes":[{"text","importance"}]}',
            contractVersion: EPISODIC_DISTILL_REQUEST_PROMPT.contractVersion,
          },
        ])
      )
      const c = client(JSON.stringify({ episodes: [{ text: "Chose Postgres", importance: 6 }] }))
      const out = await distillEpisodes(transcript, c)
      const [prompt, options] = (c.complete as jest.Mock).mock.calls[0]
      expect(options.system).toBe("Distill episodes as JSON.")
      expect(prompt).toBe(
        'Transcript:\n[1] user: Should we use Postgres or Mongo?\n[2] assistant: Postgres fits better.\nReply {"episodes":[{"text","importance"}]}'
      )
      expect(out).toMatchObject([{ type: "episodic", text: "Chose Postgres", importance: 6 }])
    })
  })
})

function cfg(over: Partial<MemoryConfig> = {}): MemoryConfig {
  return { ...DEFAULT_MEMORY_CONFIG, learnFromChats: true, ...over }
}

function input(over: Partial<RunEpisodicDistillInput> = {}): RunEpisodicDistillInput {
  return { transcript, scope: "global", provenance: "user", config: cfg(), ...over }
}

function deps(over: Partial<RunEpisodicDistillDeps> = {}): RunEpisodicDistillDeps {
  return {
    distill: jest.fn(async (): Promise<MemoryCandidate[]> => [
      { type: "episodic", text: "Decided to use Postgres", importance: 7 },
    ]),
    consolidate: jest.fn(async () => ({ applied: [{ op: "ADD" } as never] })),
    ...over,
  }
}

describe("runEpisodicDistill", () => {
  it("distills + consolidates a finished session", async () => {
    const d = deps()
    const res = await runEpisodicDistill(input(), d)
    expect(d.distill).toHaveBeenCalled()
    expect(d.consolidate).toHaveBeenCalledWith(
      expect.objectContaining({ provenance: "user", scope: "global" })
    )
    expect(res.applied).toHaveLength(1)
  })

  it("redacts the transcript before sending it to the distiller", async () => {
    const distill = jest.fn(async (): Promise<MemoryCandidate[]> => [])
    const d = deps({
      distill,
      redact: jest.fn((text) => text.replace("sk-ant-secret", "[REDACTED]")),
    })

    await runEpisodicDistill(
      input({ transcript: [{ id: "m1", role: "user", text: "token sk-ant-secret" }] }),
      d
    )

    expect(distill).toHaveBeenCalledWith([{ id: "m1", role: "user", text: "token [REDACTED]" }])
  })

  it("leaves out a message redaction cannot clean, not the whole conversation", async () => {
    const distill = jest.fn(async (): Promise<MemoryCandidate[]> => [])
    await runEpisodicDistill(
      input(),
      deps({ distill, isPiiSafe: (text) => !text.includes("Mongo") })
    )
    expect(distill).toHaveBeenCalledWith([transcript[1]])
  })

  it("skips when disabled / learning off / temporary", async () => {
    for (const c of [{ enabled: false }, { learnFromChats: false }, { temporary: true }]) {
      const d = deps()
      await runEpisodicDistill(input({ config: cfg(c) }), d)
      expect(d.distill).not.toHaveBeenCalled()
    }
  })

  it("skips connector-inbound sessions", async () => {
    const d = deps()
    await runEpisodicDistill(input({ provenance: "inbound" }), d)
    expect(d.distill).not.toHaveBeenCalled()
  })

  it("skips empty transcripts", async () => {
    const d = deps()
    await runEpisodicDistill(input({ transcript: [] }), d)
    expect(d.distill).not.toHaveBeenCalled()
  })

  it("returns empty when nothing notable is distilled", async () => {
    const d = deps({ distill: jest.fn(async () => []) })
    const res = await runEpisodicDistill(input(), d)
    expect(d.consolidate).not.toHaveBeenCalled()
    expect(res.applied).toEqual([])
  })

  it("drops PII-leaking episodes", async () => {
    const d = deps({
      distill: jest.fn(async (): Promise<MemoryCandidate[]> => [
        { type: "episodic", text: "shared key sk-ant-api03-AAAABBBBCCCCDDDD", importance: 6 },
      ]),
    })
    const res = await runEpisodicDistill(input(), d)
    expect(d.consolidate).not.toHaveBeenCalled()
    expect(res.applied).toEqual([])
  })

  it("passes a failed stage on, so the job can retry it (M30)", async () => {
    await expect(
      runEpisodicDistill(
        input(),
        deps({
          distill: jest.fn(async () => {
            throw new Error("boom")
          }),
        })
      )
    ).rejects.toThrow("boom")
    const cause = new Error("claim lost")
    await expect(
      runEpisodicDistill(
        input(),
        deps({
          consolidate: jest.fn(async () => {
            throw cause
          }),
        })
      )
    ).rejects.toMatchObject({ code: "extraction_consolidation_failed", cause })
  })
})
