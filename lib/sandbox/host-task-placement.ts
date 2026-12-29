/**
 * Where an always-on Host runs a dispatched turn's work (ADR-0224).
 *
 * On a headless Host, nothing a task runs may run on the Host by default.
 * Every built-in turn the Host builds (a scheduled task, a Bot, a goal, a
 * teammate, a plugin's agent turn) goes through `resolveSendOptions`, which
 * asks here. A chat sent from a phone or a web page arrives with options that
 * device resolved, so its admission asks here too
 * (`lib/work-submission/paired-turn-adapter.ts`). On such a Host the answer is
 * `container`: sandboxed tools are on and run in the session's runtime
 * environment, whatever the session, character or app default chose. The Host
 * decides, because nobody at a desktop is choosing.
 *
 * A project whose work is a process of the Host (`decideRunPlace`) follows the
 * ordinary ladder instead, as on any other host. A project that cannot run
 * where it says stays in the container tier, whose first command is refused with
 * the same reason an external agent gets. So does one whose setting cannot be
 * read: that is no permission to leave the container.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"
import { isHeadlessHost } from "@/lib/platform/detect"
import { isSessionScratchWorkspace } from "@/lib/task-workspace/managed-workspace"
import {
  decideRunPlace,
  type RunHost,
  type RunPlaceInput,
} from "@/lib/project-environment/runtime-selection"

export type HostTaskPlacement =
  /** Not an always-on Host: nothing is overridden. */
  | { kind: "not-a-host" }
  /** The project's work is a process of the Host: the ordinary ladder decides. */
  | { kind: "host-process"; projectId: string }
  /** Sandboxed tools on, in the `container` tier. */
  | { kind: "container" }

export interface HostTaskPlacementSources {
  isHost(): boolean
  /** The same Host in the terms of `decideRunPlace`. Asked only when it matters. */
  host(): Promise<RunHost>
  selection(projectId: string, environment?: EnvironmentChoice): Promise<RunPlaceInput>
}

export type HostTaskSession = Pick<ChatSession, "projectId" | "executionContext"> & { id?: string }

export async function resolveHostTaskPlacement(
  session: HostTaskSession | null | undefined,
  sources: HostTaskPlacementSources = defaultHostTaskPlacementSources()
): Promise<HostTaskPlacement> {
  if (!sources.isHost()) return { kind: "not-a-host" }
  // Default is data attribution for a private scratch, never a runtime grant.
  if (isSessionScratchWorkspace(session)) return { kind: "container" }
  const projectId = session?.executionContext?.projectId || session?.projectId
  if (projectId) {
    const selected = await sources
      .selection(projectId, session?.executionContext?.environment)
      .catch(() => undefined)
    if (
      selected?.runtime?.target.kind === "process" &&
      decideRunPlace(selected, await sources.host()).kind === "process"
    ) {
      return { kind: "host-process", projectId }
    }
  }
  return { kind: "container" }
}

export function defaultHostTaskPlacementSources(): HostTaskPlacementSources {
  return {
    isHost: isHeadlessHost,
    host: async () => {
      const { defaultRunEnvironmentSources } = await import("./run-environment")
      const sources = defaultRunEnvironmentSources()
      return sources.host(sources.catalog)
    },
    selection: async (projectId, environment) => {
      const { defaultRunEnvironmentSources } = await import("./run-environment")
      return defaultRunEnvironmentSources().selection(projectId, environment)
    },
  }
}
