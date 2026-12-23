/**
 * A workflow's start inputs in the terminal: the form that asks for them and
 * the words for a line or a field that does not fit.
 */
import { inputText, type InputArgError } from "@/lib/workflow/definition/input-args"
import { declaredInputs } from "@/lib/workflow/definition/published-interface"

import type { CommandArgSpec } from "../commands/types"
import { createForm, type FormOverlayState } from "../state/form"

type Translate = (key: string, params?: Record<string, string | number>) => string

export function inputErrorText(error: InputArgError, t: Translate): string {
  const { name } = error
  switch (error.code) {
    case "unknown-input":
      return error.known.length > 0
        ? t("unknownInput", { name, known: error.known.map((k) => `--${k}`).join(", ") })
        : t("noInputs")
    case "missing-value":
      return t("missingValue", { name })
    case "wrong-type":
      return t("wrongType", { name, expected: t(`types.${error.expected}`) })
    case "not-an-option":
      return t("notAnOption", { name, options: error.options.join(", ") })
    case "does-not-fit":
      return t("doesNotFit", { name, detail: error.detail })
  }
}

/** The form for `/workflow run <id>`, starting from what the line already gave. */
export function workflowInputsForm(
  workflow: { id: string; name: string },
  schema: Record<string, unknown>,
  values: Record<string, unknown>,
  t: Translate
): FormOverlayState {
  const specs = declaredInputs(schema).map(
    ({ name, title, description, type, options, required }): CommandArgSpec => {
      const isJson = type === "object" || type === "array"
      const placeholder = [description, isJson ? t("asJson") : undefined]
        .filter(Boolean)
        .join(" · ")
      const value = Object.hasOwn(values, name)
        ? inputText(values[name])
        : // The box starts unticked, so that is what an untouched one says.
          type === "boolean"
          ? "false"
          : undefined
      return {
        name,
        label: title ?? name,
        type: options ? "enum" : type === "boolean" ? "boolean" : "string",
        required,
        ...(options ? { options: options.map(String) } : {}),
        ...(value !== undefined ? { default: value } : {}),
        ...(placeholder ? { placeholder } : {}),
      }
    }
  )
  const form = createForm(
    specs,
    t("formTitle", { name: workflow.name }),
    "workflow",
    `run ${workflow.id}`
  )
  return { ...form, inputs: schema }
}
