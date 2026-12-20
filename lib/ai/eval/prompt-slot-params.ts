import type { EvalCase } from "@cognia/plugin-contract/types/eval/eval"
import type { PromptSlotTargetSpec, PromptSlotVariable } from "@cognia/eval-core/domain/run-config"
import { renderPromptTemplate } from "@/lib/prompts/template"

export class PromptSlotVariableMissingError extends Error {
  readonly code = "prompt_slot_variable_missing"
  constructor(readonly names: readonly string[]) {
    super(`The case has no value for the required prompt variable(s): ${names.join(", ")}`)
    this.name = "PromptSlotVariableMissingError"
  }
}

/**
 * A case variable as template text: a string as written, a scalar printed, a
 * structure as JSON. `undefined` and `null` are no value.
 */
export function promptVariableText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return String(value)
  return JSON.stringify(value)
}

/** The required variables `evalCase` has no value for, in declaration order. */
export function missingPromptVariables(
  variables: readonly PromptSlotVariable[],
  evalCase: Pick<EvalCase, "inputVars">
): string[] {
  return variables
    .filter(
      (spec) => spec.required && promptVariableText(evalCase.inputVars?.[spec.name]) === undefined
    )
    .map((spec) => spec.name)
}

/** The system prompt one case sends: the frozen template rendered with its variables. */
export function renderPromptSlotCase(
  spec: Pick<PromptSlotTargetSpec, "template" | "variables">,
  evalCase: Pick<EvalCase, "inputVars">
): string {
  const missing = missingPromptVariables(spec.variables, evalCase)
  if (missing.length > 0) throw new PromptSlotVariableMissingError(missing)
  const values: Record<string, string | undefined> = {}
  for (const variable of spec.variables)
    values[variable.name] = promptVariableText(evalCase.inputVars?.[variable.name])
  return renderPromptTemplate({ variables: spec.variables }, spec.template, values)
}

/**
 * The frozen slot version an Eval Lab model variant carries in
 * `parameters.promptSlot`: the run-config spec's slot fields, so both systems
 * render and link a version the same way.
 */
export type PromptSlotVariantParameter = Pick<
  PromptSlotTargetSpec,
  "promptId" | "versions" | "template" | "templateDigest" | "variables"
>

const PROMPT_SLOT_VERSIONS: ReadonlySet<string> = new Set(["shipped", "published", "draft"])

function isPromptSlotVariable(value: unknown): value is PromptSlotVariable {
  if (!value || typeof value !== "object") return false
  const spec = value as Record<string, unknown>
  return (
    typeof spec.name === "string" &&
    typeof spec.required === "boolean" &&
    typeof spec.maxChars === "number" &&
    Number.isFinite(spec.maxChars) &&
    spec.maxChars >= 0
  )
}

/**
 * The slot version a variant's parameters carry, `undefined` when they carry
 * none. A malformed one throws: running the variant without its template
 * would score a different prompt under the slot's name.
 */
export function readPromptSlotParameter(
  parameters: Record<string, unknown> | undefined
): PromptSlotVariantParameter | undefined {
  const value = parameters?.promptSlot
  if (value === undefined) return undefined
  const slot = (value && typeof value === "object" ? value : {}) as Record<string, unknown>
  if (
    typeof slot.promptId !== "string" ||
    !slot.promptId ||
    typeof slot.template !== "string" ||
    typeof slot.templateDigest !== "string" ||
    !slot.templateDigest ||
    !Array.isArray(slot.versions) ||
    slot.versions.length === 0 ||
    !slot.versions.every(
      (version) => typeof version === "string" && PROMPT_SLOT_VERSIONS.has(version)
    ) ||
    !Array.isArray(slot.variables) ||
    !slot.variables.every(isPromptSlotVariable)
  )
    throw new Error("The evaluation variant carries a malformed prompt slot version")
  return {
    promptId: slot.promptId,
    versions: slot.versions as PromptSlotTargetSpec["versions"],
    template: slot.template,
    templateDigest: slot.templateDigest,
    variables: (slot.variables as PromptSlotVariable[]).map(({ name, required, maxChars }) => ({
      name,
      required,
      maxChars,
    })),
  }
}
