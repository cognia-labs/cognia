/**
 * Headless registration of the desktop sync source (ADR-0059).
 *
 * `installDesktopSyncSource` was already bridge-injectable — the brain
 * reuses it VERBATIM with the socket-backed bridge from the runtime
 * context, so `sync_pull` answers from the brain's Dexie exactly as the
 * desktop WebView answers from its own.
 */
import { registerHeadlessRuntime } from "../registry"

registerHeadlessRuntime({
  name: "desktop-sync-source",
  criticality: "required",
  hosts: ["brain", "person-brain"],
  start: async (ctx) => {
    const [
      { installDesktopSyncSource },
      { installHostTableInvalidation },
      { installAgentTeamProjection },
    ] = await Promise.all([
      import("@/lib/sync/desktop-sync-source"),
      import("@/lib/sync/host-table-invalidation"),
      import("@/lib/db/agent-team-projection"),
    ])
    // The board projection (store → `agentTeamBoard`, v104) must run wherever
    // the sync source answers pulls, or the brain would serve an empty board.
    const uninstallProjection = installAgentTeamProjection()
    // The push half of the protocol. Without it the brain answers `sync_pull`
    // correctly and never tells anyone to call it, so a web or mobile client
    // paired to a headless Host only learned about a change when something
    // else happened to trigger a pull.
    const uninstallInvalidation = installHostTableInvalidation()
    const uninstallSource = await installDesktopSyncSource({
      bridge: ctx.bridge,
      partition: ctx.host === "person-brain",
    })
    return () => {
      uninstallInvalidation()
      uninstallProjection()
      uninstallSource()
    }
  },
})
