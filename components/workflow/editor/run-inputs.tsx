"use client"

/**
 * Start inputs for a run from the editor.
 *
 * A workflow whose "Run manually" trigger declares inputs cannot be tried
 * without them, so Run asks first. Running part of the graph reuses what was
 * entered last and asks only when that is missing or no longer fits.
 */

import { useCallback, useState, type ReactNode } from "react"
import { PlayIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { derivePublishedInterface } from "@/lib/workflow/definition/published-interface"
import type { EditorStore } from "@/lib/workflow/editor/store"
import { validateAgainstJsonSchema } from "@/lib/workflow/nodes/ai/schema-validate"
import type { RunInputs } from "@/lib/workflow/runs/run-inputs-request"
import { SchemaForm, type JsonSchema } from "./inspector/forms/schema-form"

/** Resolves to the inputs to start with, or undefined when the form was closed. */
export type AskRunInputs = (scope: "full" | "partial") => Promise<RunInputs | undefined>

/** Last entered values, for as long as the editor that asked is open. */
const lastEntered = new WeakMap<EditorStore, RunInputs>()

/** A field left blank is an input left out. */
function withoutBlanks(values: RunInputs): RunInputs {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== "" && value !== null)
  )
}

/** What the form shows before anything is typed, so that is also what runs. */
function initialValues(schema: JsonSchema, entered: RunInputs = {}): RunInputs {
  const values: RunInputs = {}
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    if (Object.hasOwn(entered, name)) values[name] = entered[name]
    else if (field.default !== undefined) values[name] = field.default
    else if (field.type === "boolean") values[name] = false
    else if (field.type === "number" || field.type === "integer") values[name] = field.minimum ?? 0
  }
  return values
}

interface PendingRun {
  /** The workflow, where the screen behind the form does not name it. */
  name?: string
  schema: JsonSchema
  entered?: RunInputs
  settle: (inputs: RunInputs | undefined) => void
}

export function useRunInputs(store: EditorStore): { ask: AskRunInputs; dialog: ReactNode } {
  const [pending, setPending] = useState<PendingRun | null>(null)

  const ask = useCallback<AskRunInputs>(
    (scope) => {
      const schema = derivePublishedInterface(store.getState().toWorkflow()).inputSchema as
        JsonSchema | undefined
      if (!schema || Object.keys(schema.properties ?? {}).length === 0) return Promise.resolve({})
      const entered = lastEntered.get(store)
      if (scope === "partial" && entered && validateAgainstJsonSchema(schema, entered).ok) {
        return Promise.resolve(entered)
      }
      return new Promise((resolve) => {
        setPending({
          schema,
          entered,
          settle: (inputs) => {
            if (inputs) lastEntered.set(store, inputs)
            setPending(null)
            resolve(inputs)
          },
        })
      })
    },
    [store]
  )

  return { ask, dialog: pending ? <RunInputsDialog {...pending} /> : null }
}

export function RunInputsDialog({ name, schema, entered, settle }: PendingRun) {
  const t = useTranslations("workflows.runInputs")
  const [values, setValues] = useState(() => initialValues(schema, entered))
  const inputs = withoutBlanks(values)
  const complete = validateAgainstJsonSchema(schema, inputs).ok

  return (
    <Dialog open onOpenChange={(open) => !open && settle(undefined)}>
      <DialogContent data-testid="workflow-run-inputs">
        <DialogHeader>
          <DialogTitle>{name ? t("titleFor", { name }) : t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            // The dialog renders through a portal, but React still bubbles the event.
            event.stopPropagation()
            if (complete) settle(inputs)
          }}
        >
          <SchemaForm schema={schema} params={values} onChange={setValues} />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => settle(undefined)}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={!complete} data-testid="workflow-run-inputs-submit">
              <PlayIcon />
              {t("run")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
