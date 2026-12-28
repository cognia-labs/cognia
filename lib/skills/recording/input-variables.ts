/**
 * Turning the things the user typed into skill inputs.
 *
 * A recording of "search for invoices from March" should become a skill that
 * takes a search term, not one hard-coded to that phrase. But which typed values
 * are parameters is a judgement call the recorder cannot make, so every
 * suggestion here starts **unconfirmed** and blocks generation until the user
 * says which it is.
 *
 * The three outcomes:
 *
 * - `variable` — becomes `{{name}}` in the skill. The recorded sample stays on
 *   device: it is the user's actual data and has no business in a skill body or
 *   in a model prompt.
 * - `literal` — the recorded value is genuinely part of the procedure (a menu
 *   name, a fixed URL) and is written into the skill verbatim.
 * - `sensitive` — a parameter whose value must never be captured at all. The
 *   recorder already refused to transcribe it; this records the *shape* so the
 *   skill can ask for it at run time.
 */

import {
  setStepEdit,
  type InputDecision,
  type RecordedStepView,
  type StepEdits,
} from "./step-model"

export type InputVariableKind = "variable" | "literal" | "sensitive"

export interface InputVariable {
  /** Placeholder name as it appears in the skill body. */
  name: string
  kind: InputVariableKind
  /** The step this was derived from. */
  seq: number
  /**
   * What the user actually typed, cut to a length worth showing. Local-only.
   * Absent for `sensitive`, always.
   */
  sample?: string
  /** Suggestions must be confirmed one by one before generation may run. */
  confirmed: boolean
}

const MAX_SAMPLE_CHARS = 120

/** `Search term` → `search_term`; falls back to a positional name. */
export function slugifyVariableName(source: string, index: number): string {
  const slug = source
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40)
  return slug.length > 0 ? slug : `input_${index + 1}`
}

/**
 * One variable per included step that typed something.
 *
 * Named from the field the text went into rather than from the text itself: the
 * field label is stable across runs, the value is exactly what varies. What the
 * user decided is kept with the step (`StepEdit.input`), so it is still there
 * when an excluded step comes back.
 */
export function deriveInputVariables(views: readonly RecordedStepView[]): InputVariable[] {
  const typed = views.filter((view) => {
    const text = view.captured?.text
    return !view.excluded && text && text.kind !== "keys"
  })
  const used = new Set(typed.map((view) => view.input?.name))

  return typed.map((view, index) => {
    const text = view.captured!.text!
    let name = view.input?.name
    if (name === undefined) {
      const { element } = view.captured!
      const base = slugifyVariableName(
        element?.name ?? element?.automationId ?? view.intent ?? "input",
        index
      )
      // Two fields with the same label in one recording is common (a from/to
      // date pair). Suffixing keeps the placeholders distinguishable.
      name = base
      for (let suffix = 2; used.has(name); suffix += 1) name = `${base}_${suffix}`
      used.add(name)
    }
    const kind = view.input?.kind ?? (text.kind === "sensitive" ? "sensitive" : "variable")
    return {
      name,
      kind,
      seq: view.seq,
      ...(text.kind === "text" && kind !== "sensitive"
        ? { sample: text.value.slice(0, MAX_SAMPLE_CHARS) }
        : {}),
      confirmed: view.input !== null && (kind === "literal" || name.trim().length > 0),
    }
  })
}

/** Record the user's answer for one variable. */
export function decideVariable(
  edits: StepEdits,
  variable: InputVariable,
  patch: Partial<InputDecision> = {}
): StepEdits {
  return setStepEdit(edits, variable.seq, {
    input: { name: variable.name, kind: variable.kind, ...patch },
  })
}

/**
 * The typed text as the skill should show it: a placeholder, or the text itself
 * when the user said it is part of the procedure.
 */
export function applyVariableMapping(
  text: string,
  variables: readonly InputVariable[],
  seq: number
): string {
  const variable = variables.find((v) => v.seq === seq && v.confirmed)
  return variable && variable.kind !== "literal" ? `{{${variable.name}}}` : text
}

/**
 * The `## Inputs` rows: name, kind, and nothing the user typed. Fields the user
 * gave the same name are one input.
 */
export function inputsForSkillBody(
  variables: readonly InputVariable[]
): { name: string; sensitive: boolean }[] {
  const inputs = new Map<string, boolean>()
  for (const { confirmed, kind, name } of variables) {
    if (!confirmed || kind === "literal") continue
    inputs.set(name, inputs.get(name) || kind === "sensitive")
  }
  return [...inputs].map(([name, sensitive]) => ({ name, sensitive }))
}
