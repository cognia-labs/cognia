// The `openapi-directory` capability port (ADR-0250 §14): the imported APIs a
// workflow can call, for the step form that picks one. The editor belongs to
// the workflow module, which the openapi-services module builds on, so it
// cannot read them itself. With no provider the form still takes the ids.

export interface OpenApiDirectoryOperation {
  operationId: string
  /** Its summary, or the method and path when the document has none. */
  label: string
  method: string
  path: string
  risk: "read" | "write" | "destructive"
  /** Whether a workflow may run it: a read, or a change allowed in Settings. */
  allowed: boolean
  /** The groups of its input (`path`, `query`, `header`, `cookie`, `body`) with their names. */
  arguments: Record<string, readonly string[]>
}

export interface OpenApiDirectoryEntry {
  connectionId: string
  label: string
  operations: readonly OpenApiDirectoryOperation[]
}

export interface OpenApiDirectoryPort {
  /** The APIs, by name. The same array comes back until something changes. */
  list(): readonly OpenApiDirectoryEntry[]
  /** Calls `onChange` whenever the list may have changed; returns the unsubscribe. */
  subscribe(onChange: () => void): () => void
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "openapi-directory": OpenApiDirectoryPort
  }
}
