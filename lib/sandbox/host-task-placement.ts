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
 * A project can opt out with `ProjectRuntimeSelection.hostProcess`. Its turns
 * then follow the ordinary ladder, as on any other host. A selection that
 * cannot be read is not an opt-out, and neither is one on a project that
 * requires isolation: the turn stays in a container.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"
import { isHeadlessHost } from "@/lib/platform/detect"
import { isSessionScratchWorkspace } from "@/lib/task-workspace/managed-workspace"
import {
  hostProcessConflictsWithIsolation,
  type IsolationInput,
} from "@/lib/project-environment/runtime-selection"

export type HostTaskPlacement =
  /** Not an always-on Host: nothing is overridden. */
  | { kind: "not-a-host" }
  /** The project opted out: the ordinary ladder decides. */
  | { kind: "host-process"; projectId: string }
  /** Sandboxed tools on, in the `container` tier. */
  | { kind: "container" }

export interface HostTaskPlacementSources {
  isHost(): boolean
  /** True when this Host runs in multi-tenant organization mode (ADR-0272 §4.2). */
  isMultiTenant?(): boolean | Promise<boolean>
  selection(projectId: string, environment?: EnvironmentChoice): Promise<IsolationInput>
}

export type HostTaskSession = Pick<ChatSession, "projectId" | "executionContext"> & { id?: string }

export async function resolveHostTaskPlacement(
  session: HostTaskSession | null | undefined,
  sources: HostTaskPlacementSources = defaultHostTaskPlacementSources()
): Promise<HostTaskPlacement> {
  if (!sources.isHost()) return { kind: "not-a-host" }
  // Default is data attribution for a private scratch, never a runtime grant.
  if (isSessionScratchWorkspace(session)) return { kind: "container" }
  // Multi-tenant deployments forbid `hostProcess` opt-outs so built-in turns
  // can never escape into the shared Host process.
  const isMultiTenant = (await Promise.resolve(sources.isMultiTenant?.())) === true
  if (isMultiTenant) return { kind: "container" }
  const projectId = session?.executionContext?.projectId || session?.projectId
  if (projectId) {
    const selected = await sources
      .selection(projectId, session?.executionContext?.environment)
      .catch(() => undefined)
    // An opt-out never outranks required isolation; the container honours it.
    if (selected?.runtime?.hostProcess === true && !hostProcessConflictsWithIsolation(selected)) {
      return { kind: "host-process", projectId }
    }
  }
  return { kind: "container" }
}

export function defaultHostTaskPlacementSources(): HostTaskPlacementSources {
  return {
    isHost: isHeadlessHost,
    isMultiTenant: async () => {
      if (
        typeof process !== "undefined" &&
        process.env?.COGNIA_DEPLOYMENT_MODE === "multi-tenant"
      ) {
        return true
      }
      const { defaultRunEnvironmentSources } = await import("./run-environment")
      const catalog = await defaultRunEnvironmentSources()
        .catalog()
        .catch(() => undefined)
      return catalog?.multiTenant === true
    },
    selection: async (projectId, environment) => {
      const { defaultRunEnvironmentSources } = await import("./run-environment")
      return defaultRunEnvironmentSources().selection(projectId, environment)
    },
  }
}
