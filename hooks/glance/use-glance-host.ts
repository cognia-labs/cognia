"use client"

/** Whether this device is paired, and whether its computer serves glance. */

import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { GLANCE_REMOTE_COMMANDS } from "@/lib/glance/remote/commands"

export interface GlanceHost {
  /** Renders a paired computer's data. */
  paired: boolean
  /** The computer serves glance: true, false, or null until its manifest arrives. */
  supported: boolean | null
}

export function useGlanceHost(): GlanceHost {
  const runtime = useRuntimeSnapshot()
  if (runtime.target?.kind !== "companion") return { paired: false, supported: false }
  return {
    paired: true,
    supported: runtime.host
      ? runtime.host.compatible &&
        runtime.host.operations.includes(GLANCE_REMOTE_COMMANDS.subscribe)
      : null,
  }
}
