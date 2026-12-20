/**
 * OpenAI Evals JSONL samples → {@link EvalCase}s. A sample is
 * `{ input: string | ChatMessage[], ideal: string | string[] }`. The last user
 * message (or the string) becomes `input`; `ideal` becomes the reference.
 */

import type { EvalCase, EvalReference } from "@cognia/plugin-contract/types/eval/eval"
import type { ImportPreview } from "@cognia/eval-core/domain/import"
import type { MappingDeps } from "../field-mapping"
import { asArray, buildCase } from "./_shared"

interface ChatMessage {
  role?: string
  content?: unknown
}

function parseInput(input: unknown) {
  if (typeof input === "string") return { input }
  if (!Array.isArray(input) || input.at(-1)?.role !== "user") return undefined
  const history: NonNullable<EvalCase["history"]> = []
  const systemMessages: string[] = []
  for (const m of input.slice(0, -1) as ChatMessage[]) {
    if (typeof m?.content !== "string") return undefined
    if (m.role === "user" || m.role === "assistant")
      history.push({ role: m.role, content: m.content })
    else if (m.role === "system" && !history.length) systemMessages.push(m.content)
    else return undefined
  }
  // Keep foreign instructions visible to the model, privacy check and judge
  // as ordinary user-provided data, without granting them host system priority.
  if (systemMessages.length)
    history.unshift({
      role: "user",
      content: "Imported source context (original system messages):\n" + systemMessages.join("\n"),
    })
  const text = input.at(-1).content
  return typeof text === "string" ? { input: text, history, systemMessages } : undefined
}

function toReference(ideal: unknown): EvalReference | undefined {
  if (typeof ideal === "string" && ideal) return { expectedOutput: ideal }
  if (Array.isArray(ideal)) {
    const contains = ideal.filter((v): v is string => typeof v === "string" && v.length > 0)
    if (contains.length > 0)
      return { expectedContains: contains, grading: { mode: "contains-any" } }
  }
  return undefined
}

export function fromOpenAiEvals(raw: unknown, deps: MappingDeps): ImportPreview {
  const items = asArray(raw)
  const cases: EvalCase[] = []
  const skipped: { row: number; reason: string }[] = []
  items.forEach((item, index) => {
    if (!item || typeof item !== "object") {
      skipped.push({ row: index, reason: "not an object" })
      return
    }
    const sample = item as { input?: unknown; ideal?: unknown }
    const parsed = parseInput(sample.input)
    if (!parsed?.input.trim()) {
      skipped.push({ row: index, reason: "no input or unsupported chat turn" })
      return
    }
    const reference = toReference(sample.ideal)
    const { input, history, systemMessages } = parsed
    cases.push({
      ...buildCase(deps, {
        input,
        reference,
        metadata: {
          ...(!reference?.grading ? { needsGrading: true } : {}),
          ...(systemMessages?.length ? { systemMessages } : {}),
        },
      }),
      ...(history?.length ? { history } : {}),
    })
  })
  return { cases, skipped }
}
