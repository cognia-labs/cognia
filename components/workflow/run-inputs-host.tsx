"use client"

/** Shows the form `askRunInputs` asks for. Mounted once, at the app root. */

import { lazy, Suspense, useSyncExternalStore } from "react"

import type { JsonSchema } from "./editor/inspector/forms/schema-form"
import { pendingRunInputs, subscribeRunInputs } from "@/lib/workflow/runs/run-inputs-request"

const RunInputsDialog = lazy(() =>
  import("./editor/run-inputs").then((m) => ({ default: m.RunInputsDialog }))
)

export function RunInputsHost() {
  const pending = useSyncExternalStore(subscribeRunInputs, pendingRunInputs, () => null)
  if (!pending) return null
  return (
    <Suspense fallback={null}>
      <RunInputsDialog
        key={pending.id}
        name={pending.name}
        schema={pending.schema as JsonSchema}
        entered={pending.entered}
        settle={pending.settle}
      />
    </Suspense>
  )
}
