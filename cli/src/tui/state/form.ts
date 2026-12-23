/**
 * Guided argument-form state machine. Pure — drives the {@link FormOverlay}
 * component. Reuses the desktop `buildArgs` / `firstMissingRequired` so the
 * emitted args string matches exactly what the command handlers parse.
 */
import { buildArgs, firstMissingRequired } from "@/lib/slash-commands/build-args"

import {
  formatInputArgs,
  parseInputArgs,
  type InputArgError,
} from "@/lib/workflow/definition/input-args"

import { moveIndex } from "../components/select-list-state"
import { applyInputEdit, deleteForward } from "../input/buffer"
import type { CommandArgSpec } from "../commands/types"
import type { InputBuffer, InputEditOp } from "./types"

export interface FormFieldState {
  spec: CommandArgSpec
  value: string
  /** UTF-16 caret offset inside `value` (defaults to `value.length`). */
  cursor?: number
}

export type FormTextEditOp = Exclude<InputEditOp, { op: "newline" }> | { op: "delete-forward" }

export interface FormOverlayState {
  title: string
  /** The command the collected args are submitted back to. */
  commandName: string
  subcommand?: string
  fields: FormFieldState[]
  /** The JSON schema of the fields, when they are a workflow's start inputs. */
  inputs?: Record<string, unknown>
  activeField: number
  error?: string
}

export function createForm(
  specs: CommandArgSpec[],
  title: string,
  commandName: string,
  subcommand?: string
): FormOverlayState {
  return {
    title,
    commandName,
    subcommand,
    fields: specs.map((spec) => {
      const value = spec.default ?? ""
      return { spec, value, cursor: value.length }
    }),
    activeField: 0,
  }
}

/** Set the active field's value, moving the cursor to the end and clearing any prior error. */
export function formSetValue(form: FormOverlayState, value: string): FormOverlayState {
  const fields = form.fields.map((f, i) =>
    i === form.activeField ? { ...f, value, cursor: value.length } : f
  )
  return { ...form, fields, error: undefined }
}

/** Apply a cursor-aware single-line edit to the active text field by reusing
 * `cli/src/tui/input/buffer.ts`'s shared {@link applyInputEdit} helper. */
export function formEditField(form: FormOverlayState, edit: FormTextEditOp): FormOverlayState {
  const active = form.fields[form.activeField]
  if (!active) return form
  const cursor = Math.max(0, Math.min(active.cursor ?? active.value.length, active.value.length))
  const buf: InputBuffer = { lines: [active.value], cursorRow: 0, cursorCol: cursor }
  const next =
    edit.op === "delete-forward"
      ? deleteForward(buf)
      : applyInputEdit(
          buf,
          edit.op === "insert" ? { op: "insert", text: edit.text.replace(/[\r\n]+/g, " ") } : edit
        )
  const value = next.lines[0] ?? ""
  const fields = form.fields.map((f, i) =>
    i === form.activeField ? { ...f, value, cursor: next.cursorCol } : f
  )
  return { ...form, fields, error: undefined }
}

function moveField(form: FormOverlayState, delta: number): FormOverlayState {
  if (form.fields.length === 0) return form
  return { ...form, activeField: moveIndex(form.activeField, delta, form.fields.length) }
}

export function formNextField(form: FormOverlayState): FormOverlayState {
  return moveField(form, 1)
}

export function formPrevField(form: FormOverlayState): FormOverlayState {
  return moveField(form, -1)
}

export type FormSubmitResult = { ok: true; args: string } | { ok: false; form: FormOverlayState }

/** Validate required fields and, when satisfied, emit the args string. */
export function formSubmit(
  form: FormOverlayState,
  formatMissing?: (label: string) => string,
  formatInputError?: (error: InputArgError) => string
): FormSubmitResult {
  const specs = form.fields.map((f) => f.spec)
  const values = Object.fromEntries(form.fields.map((f) => [f.spec.name, f.value]))
  const missing = firstMissingRequired(specs, values)
  const refuse = (name: string, error: string): FormSubmitResult => {
    const idx = form.fields.findIndex((f) => f.spec.name === name)
    return { ok: false, form: { ...form, activeField: idx >= 0 ? idx : form.activeField, error } }
  }
  if (missing) {
    return refuse(
      missing.name,
      formatMissing ? formatMissing(missing.label) : `${missing.label} is required`
    )
  }
  if (form.inputs) {
    // Read the line back before it leaves, so a wrong value is fixed in the form.
    const args = formatInputArgs(values)
    const parsed = parseInputArgs(args, form.inputs)
    if (parsed.ok) return { ok: true, args }
    const { error } = parsed
    return refuse(
      error.name,
      formatInputError ? formatInputError(error) : `${error.name}: ${error.code}`
    )
  }
  return { ok: true, args: buildArgs(specs, values) }
}
