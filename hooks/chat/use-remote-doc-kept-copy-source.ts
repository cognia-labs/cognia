"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { parseRemoteDocumentProvenance } from "@/lib/docs-providers/document-provenance"
import { resolveKeptCopySource } from "@/lib/docs-providers/kept-copy-source"
import { useDocsProvidersRevision } from "./use-docs-providers"
import { useStorelessRender } from "@/components/chat/message-render-context"

/** Re-evaluate on local connection/capture changes and provider registration changes. */
export function useKeptCopySource(value: unknown) {
  const provenance = parseRemoteDocumentProvenance(value)
  const revision = useDocsProvidersRevision()
  // Resolving reads this device's connections; a store-less window (the pet
  // card) has none, so a connection-scoped copy stays unresolved there.
  const storeless = useStorelessRender()
  const resolved = useLiveQuery(
    () =>
      storeless
        ? Promise.resolve("not-on-this-device" as const)
        : resolveKeptCopySource(provenance),
    [
      provenance?.captureId,
      provenance?.connectionScoped,
      provenance?.providerId,
      revision,
      storeless,
    ]
  )
  const status = provenance?.connectionScoped ? resolved : "unknown"
  return {
    status,
    // A connection-scoped copy is inert until this device has resolved its source.
    canReopen: !provenance?.connectionScoped || status === "available",
  }
}
