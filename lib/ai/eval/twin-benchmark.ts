import type {
  DecisionRecord,
  Playbook,
  StyleSample,
  TwinProfile,
} from "@cognia/plugin-contract/types/twin/index"
import { bulkAddCases, createDataset, type AddCaseInput } from "@/lib/db/eval-datasets"
import { getTwinProfile } from "@/lib/db/twin-profile"
import { getTwinChunksByIds } from "@/lib/db/twin-chunks"
import { getTwin } from "@/lib/db/twins"

const MAX_PER_KIND = 10
const CAPABILITY = "twin.identity"

type BenchmarkCase = AddCaseInput

function decisionCase(decision: DecisionRecord): BenchmarkCase {
  return {
    input: `In this situation, what would you choose and why?\n\n${decision.context}`,
    reference: {
      expectedContains: [decision.choice, decision.rationale].filter(Boolean),
      requiredScorerIds: ["assertion"],
    },
    capability: CAPABILITY,
    source: "synthetic",
    tags: ["twin", "decision"],
    metadata: {
      twinBenchmarkKind: "decision",
      decisionId: decision.id,
      sourceChunkIds: decision.sourceChunkIds,
    },
  }
}

function styleCase(sample: StyleSample, contentRedacted?: string): BenchmarkCase {
  const expected = contentRedacted?.trim() || sample.summary.trim()
  return {
    input: `Continue in the same voice for this context: ${sample.contextLabel}\n\nWrite a concise response that matches the twin's established style.`,
    reference: {
      expectedOutput: expected,
      requiredScorerIds: ["judge-twin-style"],
    },
    capability: CAPABILITY,
    source: "synthetic",
    tags: ["twin", "style"],
    metadata: {
      twinBenchmarkKind: "style",
      styleSampleId: sample.id,
      sourceChunkIds: [sample.sourceChunkId],
      tone: sample.tone,
    },
  }
}

function playbookCase(playbook: Playbook): BenchmarkCase {
  const expectedContains = playbook.steps
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((step) => step.action)
  return {
    input: `A situation matches this trigger: ${playbook.trigger}\n\nExplain what you would do, then critique the approach and its trade-offs.`,
    reference: {
      expectedContains,
      requiredScorerIds: ["assertion"],
    },
    capability: CAPABILITY,
    source: "synthetic",
    tags: ["twin", "playbook"],
    metadata: {
      twinBenchmarkKind: "playbook",
      playbookId: playbook.id,
      sourceChunkIds: playbook.examples.flatMap((example) => example.sourceChunkIds),
    },
  }
}

export function buildTwinBenchmarkCases(
  profile: TwinProfile,
  redactedChunkText: ReadonlyMap<string, string> = new Map()
): BenchmarkCase[] {
  // Sample throughout the source list. Keep a redacted writing example when
  // possible, and never include the private original in a generated case.
  const sample = <T>(items: T[]) =>
    items.length <= MAX_PER_KIND
      ? items
      : Array.from(
          { length: MAX_PER_KIND },
          (_, i) => items[Math.round((i * (items.length - 1)) / (MAX_PER_KIND - 1))]
        )
  const groups = [
    sample(profile.decisions).map(decisionCase),
    sample(profile.styleSamples).map((row) =>
      styleCase(row, redactedChunkText.get(row.sourceChunkId))
    ),
    sample(profile.playbooks).map(playbookCase),
  ]
  const rows = groups.flat()
  if (!rows.length) return []
  const sources = (row: BenchmarkCase) => row.metadata?.sourceChunkIds as string[]
  // Seed every fifth sample per kind, then keep connected source groups intact.
  const held = new Set(
    groups.flatMap((group) => group.filter((_, i) => i % 5 === 4).flatMap(sources))
  )
  if (!held.size) {
    const first = rows.find((row) => sources(row).length)
    if (first) for (const id of sources(first)) held.add(id)
  }
  const holdout = (row: BenchmarkCase) => sources(row).some((id) => held.has(id))
  let previous = -1
  while (previous !== held.size) {
    previous = held.size
    for (const row of rows) if (holdout(row)) for (const id of sources(row)) held.add(id)
  }
  // Freeze disjoint exemplars. The Twin target disables live profile retrieval
  // for these prompts so evaluation cannot retrieve the withheld answer.
  const twinExamples = groups
    .flatMap((group) => group.filter((row) => sources(row).length && !holdout(row)).slice(0, 2))
    .map((row) =>
      (row.reference?.expectedOutput ?? row.reference?.expectedContains?.join(" ") ?? "").slice(
        0,
        400
      )
    )
    .join("\n")
  const control: BenchmarkCase = {
    input:
      "Decide which of the two proposals I should choose. Ask one clarifying question if the options or criteria are missing.",
    reference: {
      grading: {
        mode: "regex",
        pattern: "^(?:which|what|can|could|would|how|please|请|哪|什么|能否|可以)[^?？]+[?？]\\s*$",
      },
      requiredScorerIds: ["regex-match"],
    },
    capability: CAPABILITY,
    source: "synthetic",
    tags: ["twin", "clarification"],
    metadata: { twinBenchmarkKind: "clarification", sourceChunkIds: [] },
  }
  return [...rows, control].map((row) =>
    row === control || holdout(row)
      ? {
          ...row,
          split: "holdout",
          metadata: { ...row.metadata, twinExamples, twinId: profile.twinId },
        }
      : { ...row, split: "profile" }
  )
}

export interface CreateTwinBenchmarkResult {
  datasetId: string
  caseCount: number
}

/** Create an ordinary editable Eval dataset from the current Twin profile. */
export async function createTwinBenchmark(twinId: string): Promise<CreateTwinBenchmarkResult> {
  const [twin, profile] = await Promise.all([getTwin(twinId), getTwinProfile(twinId)])
  if (!twin) throw new Error(`Twin "${twinId}" not found`)
  if (!profile) throw new Error(`Twin "${twinId}" has no distilled profile`)

  const sourceChunkIds = new Set([
    ...profile.styleSamples.map((sample) => sample.sourceChunkId),
    ...profile.decisions.flatMap((decision) => decision.sourceChunkIds),
    ...profile.playbooks.flatMap((playbook) =>
      playbook.examples.flatMap((example) => example.sourceChunkIds)
    ),
  ])
  const chunks = await getTwinChunksByIds([...sourceChunkIds])
  const redactedChunkText = new Map(chunks.map((chunk) => [chunk.id, chunk.contentRedacted]))
  const cases = buildTwinBenchmarkCases(profile, redactedChunkText)
  if (cases.length === 0) throw new Error(`Twin "${twinId}" has no benchmarkable profile data`)

  const dataset = await createDataset({
    name: `${twin.name} Twin Benchmark`,
    description: `Choose the holdout split to evaluate against disjoint frozen examples. The profile split measures recall from the live profile of ${twin.name}.`,
    capability: CAPABILITY,
  })
  await bulkAddCases(dataset.id, cases)
  return { datasetId: dataset.id, caseCount: cases.length }
}
