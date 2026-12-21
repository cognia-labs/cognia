"use client"

import { useMemo } from "react"
import { safeStringify } from "@/lib/utils/common-helpers"

/** Raw JSON lens over one item of a node's output. */
export function DataJsonView({ item }: { item: unknown }) {
  const text = useMemo(() => safeStringify(item), [item])
  return (
    <pre
      data-testid="data-json-view"
      className="whitespace-pre-wrap rounded-md border border-transparent bg-muted/60 p-3 text-xs font-mono leading-relaxed break-all"
    >
      {text}
    </pre>
  )
}
