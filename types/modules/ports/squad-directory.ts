// The `squad-directory` capability port (ADR-0250 §14): the Squads this
// device knows, by id and name, for a picker outside the squads module. The
// workflow editor's Squad nodes (run, status, delegate, message, task
// dispatch, the "Squad finished" trigger) name a Squad by id, and their
// executors look it up in the squads module's store, so the editor has to
// offer the same rows. The squads module (`lib/squads/module.ts`) provides it;
// it builds on the workflow module, so the editor cannot import its store.
// With no provider the picker has nothing to list and the field still takes
// an expression.

export interface SquadDirectoryEntry {
  id: string
  name: string
}

export interface SquadDirectoryPort {
  /**
   * The known Squads, sorted by name. The same array comes back until the
   * Squads change, so a React reader can use it as an external-store
   * snapshot.
   */
  list(): readonly SquadDirectoryEntry[]
  /** Calls `onChange` whenever the list may have changed; returns the unsubscribe. */
  subscribe(onChange: () => void): () => void
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "squad-directory": SquadDirectoryPort
  }
}
