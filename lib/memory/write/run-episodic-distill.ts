/**
 * Episodic distillation — runs once a conversation has gone quiet (NOT per
 * turn: a mid-conversation turn has no complete "episode"). Summarizes what
 * was said since the last time into 0–3 episodic memories (notable decisions /
 * outcomes) and feeds them through the SAME consolidator as everything else.
 *
 * An empty result means there was nothing notable. A model that could not be
 * reached or answered in another format is an error the job retries: read as
 * "nothing", it would lose the conversation for good.
 */

import { extractJson, type LlmClient } from "@/lib/twin/distill/llm"
import type {
  MemoryConfig,
  MemoryProvenance,
  MemoryScope,
} from "@cognia/plugin-contract/types/memory/memory"
import {
  MemoryExtractionError,
  type ConsolidateInput,
  type ConsolidationOp,
  type MemoryCandidate,
} from "@cognia/memory/write"
import { hasNoLeakingPii, redactText } from "@cognia/redact"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import { definePrompt } from "@/lib/prompts/types"

/**
 * The distiller's identity (ADR-0236). Account scope only: the distill step
 * receives the redacted transcript and nothing that names its workspace.
 */
export const EPISODIC_DISTILL_SYSTEM_PROMPT = definePrompt({
  id: "knowledge.memory.episodic-distill",
  contractVersion: 1,
  kind: "feature-template",
  group: "knowledge",
  operation: "replace-template",
  scopes: ["account"],
  activation: "next-operation",
  // The reply is parsed as JSON; a reply that is not JSON fails the attempt.
  risk: "protocol",
  hosts: ["app"],
  maxChars: 4_000,
  requiredFragments: ["JSON"],
  outputContract:
    "Sent as the system prompt of the idle-time episodic distill; the reply is parsed as JSON and a parse failure fails the attempt, which is retried.",
  consumers: ["lib/memory/write/run-episodic-distill.ts"],
  defaultBody:
    "You distill a finished conversation into a few EPISODIC memories — discrete " +
    "decisions, outcomes, or events worth recalling in a later session " +
    "(e.g. 'Decided to use X for Y', 'Fixed the Z bug by …'). Return STRICT JSON only.",
})

/**
 * The distill request around the transcript. `{{conversation}}` is the
 * already-redacted transcript, one `[number] role: text` line per message.
 * Messages an earlier distill covered come first, as `[earlier] role: text`.
 */
export const EPISODIC_DISTILL_REQUEST_PROMPT = definePrompt({
  id: "knowledge.memory.episodic-distill.request",
  contractVersion: 1,
  kind: "feature-template",
  group: "knowledge",
  operation: "replace-template",
  scopes: ["account"],
  activation: "next-operation",
  risk: "protocol",
  hosts: ["app"],
  maxChars: 4_000,
  variables: [{ name: "conversation", required: true, maxChars: 1_000_000 }],
  requiredFragments: ['"episodes"', '"text"', '"importance"'],
  outputContract:
    'One JSON object {"episodes": [{"text", "importance", "from"}]}; empty texts are dropped, importance is rounded and clamped to 1–10 (default 5), "from" (optional) lists the numbers of the messages it is drawn from, and every text passes the PII gate before consolidation.',
  consumers: ["lib/memory/write/run-episodic-distill.ts"],
  defaultBody: [
    `Conversation:\n{{conversation}}`,
    ``,
    `Distill 0–3 episodic memories. Skip anything trivial; return {"episodes":[]}`,
    `if nothing notable. Each: a single self-contained sentence in the user's`,
    `language, importance 1–10.`,
    `Return JSON: {"episodes":[{"text","importance","from"}]}, where "from" lists`,
    `the numbers of the messages it is drawn from. Lines marked [earlier] only`,
    `explain the rest; distill nothing from them.`,
  ].join("\n"),
})

interface RawEpisodes {
  episodes?: Array<{ text?: unknown; importance?: unknown; from?: unknown } | null>
}

/** One message of the stretch being distilled. `id` is what an episode cites. */
export interface DistillMessage {
  id: string
  role: string
  text: string
  /** Covered by an earlier distill, and here only to explain what follows. */
  earlier?: boolean
}

const toDistill = (transcript: readonly DistillMessage[]) =>
  transcript.filter((message) => !message.earlier)

async function buildPrompt(transcript: readonly DistillMessage[]): Promise<string> {
  let number = 0
  const conversation = transcript
    .map(({ earlier, role, text }) => `[${earlier ? "earlier" : ++number}] ${role}: ${text}`)
    .join("\n")
  return (await resolvePromptAsync(EPISODIC_DISTILL_REQUEST_PROMPT, { values: { conversation } }))
    .text
}

/** The messages an episode says it comes from; all of them when it names none that exist. */
function citedMessageIds(from: unknown, transcript: readonly DistillMessage[]): string[] {
  const cited = (Array.isArray(from) ? from : []).flatMap((number) => {
    const message = transcript[Number(number) - 1]
    return message ? [message.id] : []
  })
  return cited.length > 0 ? [...new Set(cited)] : transcript.map((message) => message.id)
}

/** The model step: a stretch of conversation → episodic candidates. */
export async function distillEpisodes(
  transcript: readonly DistillMessage[],
  client: LlmClient
): Promise<MemoryCandidate[]> {
  const cited = toDistill(transcript)
  if (cited.length === 0) return []
  const [prompt, system] = await Promise.all([
    buildPrompt(transcript),
    resolvePromptAsync(EPISODIC_DISTILL_SYSTEM_PROMPT),
  ])
  let raw: string
  try {
    raw = await client.complete(prompt, { system: system.text, temperature: 0, maxTokens: 512 })
  } catch (error) {
    throw new MemoryExtractionError("extraction_provider_failed", error)
  }
  let episodes: NonNullable<RawEpisodes["episodes"]>
  try {
    const parsed = extractJson<RawEpisodes>(raw)
    if (!Array.isArray(parsed?.episodes)) throw new Error("invalid_episodes_array")
    episodes = parsed.episodes
  } catch (error) {
    throw new MemoryExtractionError("extraction_parse_failed", error)
  }
  return episodes.flatMap((episode): MemoryCandidate[] => {
    const text = typeof episode?.text === "string" ? episode.text.trim() : ""
    if (!text) return []
    const importance = typeof episode?.importance === "number" ? episode.importance : 5
    return [
      {
        type: "episodic",
        text,
        importance: Math.min(10, Math.max(1, Math.round(importance))),
        sourceMessageIds: citedMessageIds(episode?.from, cited),
      },
    ]
  })
}

export interface RunEpisodicDistillInput {
  transcript: readonly DistillMessage[]
  scope: MemoryScope
  characterId?: string
  projectId?: string
  agentId?: string
  branch?: string
  pathPattern?: string
  provenance: MemoryProvenance
  source?: { sessionId?: string }
  config: MemoryConfig
}

export interface RunEpisodicDistillDeps {
  distill: (transcript: readonly DistillMessage[]) => Promise<MemoryCandidate[]>
  consolidate: (input: ConsolidateInput) => Promise<{ applied: ConsolidationOp[] }>
  redact?: (text: string) => string
  isPiiSafe?: (text: string) => boolean
}

/** Throws when a stage fails: only a result that was really empty may read as one. */
export async function runEpisodicDistill(
  input: RunEpisodicDistillInput,
  deps: RunEpisodicDistillDeps
): Promise<{ applied: ConsolidationOp[] }> {
  const empty = { applied: [] as ConsolidationOp[] }
  const { config } = input
  if (!config.enabled || !config.learnFromChats || config.temporary) return empty
  if (input.provenance === "inbound") return empty

  const redact = deps.redact ?? ((text: string) => redactText(text).redacted)
  const isPiiSafe = deps.isPiiSafe ?? hasNoLeakingPii
  // A message redaction cannot clean stays out, and the others still go.
  const safeTranscript = input.transcript
    .map((message) => ({ ...message, text: redact(message.text) }))
    .filter((message) => isPiiSafe(message.text))
  if (toDistill(safeTranscript).length === 0) return empty

  const candidates = (await deps.distill(safeTranscript)).filter((candidate) =>
    isPiiSafe(candidate.text)
  )
  if (candidates.length === 0) return empty

  try {
    return await deps.consolidate({
      candidates,
      scope: input.scope,
      characterId: input.characterId,
      projectId: input.projectId,
      agentId: input.agentId,
      branch: input.branch,
      pathPattern: input.pathPattern,
      provenance: input.provenance,
      source: input.source,
    })
  } catch (error) {
    throw new MemoryExtractionError("extraction_consolidation_failed", error)
  }
}
