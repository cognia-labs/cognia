/**
 * The `prompt-slot` evaluation target (ADR-0236): one version of a Prompt
 * Center slot, frozen, run over a dataset beside the slot's other versions.
 *
 * Each case renders the frozen template with the case's `inputVars` through
 * the kernel's one template renderer (`renderPromptTemplate`, the same
 * substitution and `maxChars` clipping the owning builder applies) and sends
 * the result as the system prompt of a direct model call whose user turn is
 * the case input. Everything but the slot text is held fixed, so the versions'
 * scores differ by the wording alone. A case without a value for a required
 * variable fails before anything is sent: rendering it empty would score a
 * prompt the consumer never builds.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { EvalCase } from "@/types/eval/eval"
import type { PromptSlotTargetSpec, PromptSlotVariable } from "@/types/eval/run-config"
import type { EvalTarget } from "@cognia/eval-core"
import type { ProviderSettingsEntry, RichCustomProviderEntry } from "@/lib/ai/provider-consumption"
import { renderPromptTemplate } from "@/lib/prompts/template"
import { resolveEvalProviderLocality } from "../project-inputs"
import {
  createPureModelEvalTarget,
  type PureModelEvalTargetConfig,
  type PureModelEvalTargetDeps,
} from "./model"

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

export interface PromptSlotTargetDeps {
  /** Provider configuration the direct model call resolves against. */
  settings: PureModelEvalTargetConfig["settings"]
  /** Whether the provider is a confirmed local endpoint (original text stays unredacted). */
  isLocal(providerId: string): boolean
  /** Test seam for the underlying direct model call. */
  model?: Partial<PureModelEvalTargetDeps>
}

/** The real dependencies, from the app settings the run was configured with. */
export function promptSlotTargetDeps(appSettings: AppSettings | null): PromptSlotTargetDeps {
  return {
    settings: {
      defaultProvider: appSettings?.defaultProvider,
      providerSettings: appSettings?.providerSettings as
        Record<string, ProviderSettingsEntry> | undefined,
      customProviders: appSettings?.customProviders as RichCustomProviderEntry[] | undefined,
    },
    isLocal: (providerId) => resolveEvalProviderLocality(providerId, appSettings),
  }
}

export function createPromptSlotTarget(
  spec: PromptSlotTargetSpec,
  deps: PromptSlotTargetDeps
): EvalTarget {
  return createPureModelEvalTarget(
    {
      label: spec.label,
      providerId: spec.providerId,
      modelId: spec.model,
      isLocal: deps.isLocal(spec.providerId),
      settings: deps.settings,
      systemPrompt: (evalCase) => renderPromptSlotCase(spec, evalCase),
    },
    deps.model
  )
}
