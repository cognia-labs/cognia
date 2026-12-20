/**
 * promptfoo `tests:` → {@link EvalCase}s. Each test carries `vars` (prompt
 * interpolation) + `assert` (typed assertions). We map `vars` → `inputVars`,
 * a sensible var → `input`, and equality/contains assertions → reference.
 */

import type { EvalCase, EvalReference } from "@cognia/plugin-contract/types/eval/eval"
import type { ImportPreview } from "@cognia/eval-core/domain/import"
import type { MappingDeps } from "../field-mapping"
import { asArray, buildCase, str } from "./_shared"

interface PromptfooAssert {
  type?: string
  value?: unknown
}

function pickInput(vars: Record<string, unknown>): string {
  for (const key of ["input", "prompt", "question", "query", "text"]) {
    if (typeof vars[key] === "string") return vars[key] as string
  }
  const first = Object.values(vars)[0]
  return str(first)
}

function toReference(assert: PromptfooAssert[]): EvalReference | string {
  const ref: EvalReference = {}
  const normalize = { caseInsensitive: false, collapseWhitespace: false }
  for (const a of assert) {
    if (a?.type === "equals" && typeof a.value === "string" && a.value && !ref.grading) {
      ref.expectedOutput = a.value
      ref.grading = { mode: "exact", normalize }
    } else if (
      a?.type === "contains-any" &&
      assert.length === 1 &&
      Array.isArray(a.value) &&
      a.value.length &&
      a.value.every((v) => typeof v === "string" && v.length)
    ) {
      ref.expectedContains = a.value
      ref.grading = { mode: "contains-any", normalize }
    } else if (
      ["contains", "icontains", "includes"].includes(a?.type ?? "") &&
      typeof a?.value === "string" &&
      a.value
    ) {
      const sensitive = a.type !== "icontains"
      if (ref.containsCaseSensitive !== undefined && ref.containsCaseSensitive !== sensitive)
        return "mixed contains and icontains"
      ref.containsCaseSensitive = sensitive
      ;(ref.expectedContains ??= []).push(a.value)
    } else return "unsupported assertion or combination: " + (a?.type ?? "unknown")
  }
  return ref
}

export function fromPromptfoo(raw: unknown, deps: MappingDeps): ImportPreview {
  const items = asArray(raw)
  const cases: EvalCase[] = []
  const skipped: { row: number; reason: string }[] = []
  items.forEach((item, index) => {
    if (!item || typeof item !== "object") {
      skipped.push({ row: index, reason: "not an object" })
      return
    }
    const test = item as {
      vars?: Record<string, unknown>
      assert?: PromptfooAssert[]
      description?: string
    }
    const vars = test.vars && typeof test.vars === "object" ? test.vars : {}
    const input = pickInput(vars) || str(test.description)
    if (!input.trim()) {
      skipped.push({ row: index, reason: "no input/vars" })
      return
    }
    if (test.assert !== undefined && !Array.isArray(test.assert)) {
      skipped.push({ row: index, reason: "expected assertion list" })
      return
    }
    const reference = test.assert?.length ? toReference(test.assert) : undefined
    if (typeof reference === "string") {
      skipped.push({ row: index, reason: reference })
      return
    }
    cases.push(
      buildCase(deps, {
        input,
        ...(Object.keys(vars).length > 0 ? { inputVars: vars } : {}),
        ...(reference ? { reference } : {}),
        ...(test.description || !reference
          ? {
              metadata: {
                ...(test.description ? { description: test.description } : {}),
                ...(!reference ? { needsGrading: true } : {}),
              },
            }
          : {}),
      })
    )
  })
  return { cases, skipped }
}
