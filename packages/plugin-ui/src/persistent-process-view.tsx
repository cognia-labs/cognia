"use client"

import type { ComponentType } from "react"

export interface PersistentProcessViewProps {
  /** `instanceId` of a snapshot from `ctx.persistentProcesses`. */
  instanceId: string
  /**
   * False while the view is out of sight, for example the `active` of a context
   * panel. It then reads no output and drops the page after a minute.
   */
  active?: boolean
  className?: string
}

let HostView: ComponentType<PersistentProcessViewProps> | undefined

/** Host port; the author package remains independent of host stores and native APIs. */
export function bindPersistentProcessView(view: ComponentType<PersistentProcessViewProps>): void {
  HostView = view
}

/**
 * A persistent process as the Host draws it: state, ports, the declared page,
 * output, restart and stop. It is the view of a `kind: "process"` context panel,
 * for a plugin that places it in a panel of its own. Renders nothing where the
 * Host has no such view.
 */
export function PersistentProcessView(props: PersistentProcessViewProps) {
  return HostView ? <HostView {...props} /> : null
}
