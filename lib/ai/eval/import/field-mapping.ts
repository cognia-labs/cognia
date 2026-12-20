/**
 * Map parsed rows onto canonical {@link EvalCase}s via a {@link FieldSpec}
 * (Inspect-style column→field mapping). Decouples a case's schema from the
 * source file's column names so any CSV/JSON/YAML imports without reshaping.
 */

import { z } from "zod"
import { GRADING_MODES } from "@cognia/eval-core"
import type { EvalCase } from "@cognia/plugin-contract/types/eval/eval"
import type { FieldSpec, ImportPreview, ParsedRows } from "@cognia/eval-core/domain/import"

export interface MappingDeps {
  datasetId: string
  capability: string
  now: () => number
  id: () => string
}

function cell(row: Record<string, unknown>, col: string): string {
  const v = row[col]
  if (v === undefined || v === null) return ""
  return typeof v === "string" ? v : JSON.stringify(v)
}

/** Resolve the `input` field + optional structured `inputVars`. */
function resolveInput(
  row: Record<string, unknown>,
  spec: FieldSpec
): { input: string; inputVars?: Record<string, unknown> } {
  if (typeof spec.input === "string") {
    return { input: cell(row, spec.input) }
  }
  const cols = spec.input
  if (spec.combine === "json") {
    const vars: Record<string, unknown> = {}
    for (const c of cols) vars[c] = row[c]
    return { input: JSON.stringify(vars), inputVars: vars }
  }
  const joined = cols
    .map((c) => cell(row, c))
    .filter((s) => s.length > 0)
    .join("\n")
  return { input: joined }
}

/**
 * Resolve the optional reference (expected) fields, including the grading rule.
 *
 * One `expected` column → `expectedOutput` (a golden answer). Several →
 * `expectedContains` (an alias set). The grading spec rides along on both, so a
 * deterministic scorer knows HOW to compare — without it `expectedOutput` is
 * inert outside the LLM judge, which is exactly why importing a benchmark used
 * to grade nothing.
 */
function resolveReference(
  row: Record<string, unknown>,
  spec: FieldSpec
): EvalCase["reference"] | string | undefined {
  const grading = spec.grading ? { grading: spec.grading } : {}
  if (!spec.expected) {
    // A grading rule with nothing to compare against is not worth persisting.
    return undefined
  }
  if (spec.grading?.mode === "contains-any") {
    const columns = typeof spec.expected === "string" ? [spec.expected] : spec.expected
    const aliases: string[] = []
    for (const col of columns) {
      const value = row[col]
      for (const alias of Array.isArray(value) ? value : [value]) {
        if (alias == null || (typeof alias === "string" && !alias.trim())) continue
        if (typeof alias !== "string" && typeof alias !== "boolean" && !Number.isFinite(alias))
          return "unsupported alias value in " + col
        aliases.push(String(alias))
      }
    }
    return aliases.length ? { expectedContains: aliases, ...grading } : "missing answer alias"
  }
  if (typeof spec.expected === "string") {
    const out = cell(row, spec.expected)
    return out ? { expectedOutput: out, ...grading } : undefined
  }
  const contains = spec.expected.map((c) => cell(row, c)).filter((s) => s.length > 0)
  return contains.length > 0 ? { expectedContains: contains, ...grading } : undefined
}

const strings = z.array(z.string())
const nativeCase = z.object({
  id: z.string().min(1),
  datasetId: z.string(),
  input: z.string().min(1),
  capability: z.string(),
  source: z.enum(["real-trace", "synthetic", "handwritten"]),
  sourceTraceId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  split: z.string().optional(),
  notes: z.string().optional(),
  failureMode: z.string().optional(),
  tags: strings.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  inputVars: z.record(z.string(), z.unknown()).optional(),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() }))
    .optional(),
  contentParts: z
    .array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({
          type: z.literal("asset"),
          assetId: z.string(),
          mediaType: z.string(),
          name: z.string().optional(),
          privacy: z.enum(["local-only", "manual", "scanned"]),
        }),
      ])
    )
    .optional(),
  reference: z
    .object({
      requiredScorerIds: strings.optional(),
      containsCaseSensitive: z.boolean().optional(),
      expectedOutput: z.string().optional(),
      expectedContains: strings.optional(),
      expectedContext: strings.optional(),
      expectedTools: strings.optional(),
      expectedToolArgs: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
      expectedAbstentions: strings.optional(),
      grading: z
        .object({
          mode: z.enum(GRADING_MODES),
          normalize: z.record(z.string(), z.boolean()).optional(),
          pattern: z.string().optional(),
          tolerance: z.number().optional(),
          alphabet: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
})

export function isNativeEvalCase(row: Record<string, unknown>) {
  return (
    row.schema === "cognia-eval-case/v1" ||
    (row.schema === undefined &&
      typeof row.createdAt === "number" &&
      typeof row.updatedAt === "number" &&
      typeof row.datasetId === "string" &&
      typeof row.source === "string")
  )
}

export function mapRowsToCases(
  parsed: ParsedRows,
  spec: FieldSpec,
  deps: MappingDeps
): ImportPreview {
  const cases: EvalCase[] = []
  const skipped: { row: number; reason: string }[] = []

  parsed.rows.forEach((row, index) => {
    if (
      typeof row.schema === "string" &&
      row.schema.startsWith("cognia-eval-case/") &&
      row.schema !== "cognia-eval-case/v1"
    ) {
      skipped.push({ row: index, reason: "Unsupported evaluation case version" })
      return
    }
    if (isNativeEvalCase(row)) {
      const native = nativeCase.safeParse(row)
      if (!native.success) {
        skipped.push({ row: index, reason: native.error.issues[0].message })
        return
      }
      cases.push({ ...native.data, datasetId: deps.datasetId })
      return
    }
    const { input, inputVars } = resolveInput(row, spec)
    if (!input.trim()) {
      skipped.push({ row: index, reason: "empty input" })
      return
    }
    const reference = resolveReference(row, spec)
    if (typeof reference === "string") {
      skipped.push({ row: index, reason: reference })
      return
    }
    const metadata =
      spec.metadata && spec.metadata.length > 0
        ? Object.fromEntries(spec.metadata.map((c) => [c, row[c]]))
        : undefined
    // A column split wins over the literal, so a file that carries its own
    // train/test column beats whatever the source URI said.
    const split = spec.split ? cell(row, spec.split) || spec.splitLiteral : spec.splitLiteral
    const ts = deps.now()
    cases.push({
      id: spec.id ? cell(row, spec.id) || deps.id() : deps.id(),
      datasetId: deps.datasetId,
      input,
      capability: deps.capability,
      source: spec.sourceKind ?? "handwritten",
      createdAt: ts,
      updatedAt: ts,
      ...(reference ? { reference } : {}),
      ...(inputVars ? { inputVars } : {}),
      ...(metadata ? { metadata } : {}),
      ...(split ? { split } : {}),
    })
  })

  return { cases, skipped }
}
