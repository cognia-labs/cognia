/**
 * What the app's own upkeep tasks are called on screen.
 *
 * The subsystem that owns a task creates its row with an English name, which
 * logs and skills read. Nobody typed that name, so the scheduler pages show
 * these keys (under `scheduler`) in the viewer's language instead. A row the
 * user has renamed no longer carries the shipped name and keeps theirs.
 */

import type { UnifiedScheduledItem } from "@/types/scheduler/unified"
import type { ScheduledTask } from "@/types/scheduler"

interface MaintenanceTaskName {
  /** The name the owning subsystem creates the row with. */
  shipped: string
  nameKey: string
}

export const MAINTENANCE_TASK_NAMES: Readonly<Record<string, MaintenanceTaskName>> = {
  "provider-diagnostics-refresh": {
    shipped: "Provider diagnostics refresh",
    nameKey: "unifiedNames.providerDiagnosticsRefresh",
  },
  "conversation-auto-archive": {
    shipped: "Conversation auto-archive",
    nameKey: "unifiedNames.conversationAutoArchive",
  },
  "files-trash-purge": {
    shipped: "Files Trash purge",
    nameKey: "unifiedNames.filesTrashPurge",
  },
  "harness-evolution-sweep": {
    shipped: "Harness evolution sweep",
    nameKey: "unifiedNames.harnessEvolutionSweep",
  },
  "github-issue-sync": {
    shipped: "Issues — external sync",
    nameKey: "unifiedNames.issueSync",
  },
  "external-sync-renewal": {
    shipped: "External sync renewal (inert; no shipped provider)",
    nameKey: "unifiedNames.externalSyncRenewal",
  },
  "connection:housekeeping:clock": {
    shipped: "Connector housekeeping clock",
    nameKey: "unifiedNames.connectorClock",
  },
  "connection:housekeeping:outbound-retention": {
    shipped: "Connector outbound retention",
    nameKey: "unifiedNames.connectorOutboundRetention",
  },
  "connection:housekeeping:callback-bindings": {
    shipped: "Connector callback binding cleanup",
    nameKey: "unifiedNames.connectorCallbackBindings",
  },
  "connection:housekeeping:execution-runs": {
    shipped: "Connector execution-run retention",
    nameKey: "unifiedNames.connectorExecutionRuns",
  },
  "connection:housekeeping:connector-retention": {
    shipped: "Connector inbound, audit and heartbeat retention",
    nameKey: "unifiedNames.connectorRetention",
  },
  "connection:housekeeping:attachment-cache": {
    shipped: "Connector attachment cache upkeep",
    nameKey: "unifiedNames.connectorAttachmentCache",
  },
}

/** One task per connector account, named after it: `Usage presence · <account>`. */
const PRESENCE_TASK_TYPE = "connection:presence:refresh"
export const PRESENCE_TASK_NAME_PREFIX = "Usage presence · "

/** The localised name for `task`; nothing for a name the user gave it. */
export function maintenanceTaskName(
  task: Pick<ScheduledTask, "type" | "name">
): Pick<UnifiedScheduledItem, "nameKey" | "nameValues"> {
  if (task.type === PRESENCE_TASK_TYPE && task.name.startsWith(PRESENCE_TASK_NAME_PREFIX)) {
    return {
      nameKey: "unifiedNames.usagePresence",
      nameValues: { account: task.name.slice(PRESENCE_TASK_NAME_PREFIX.length) },
    }
  }
  const known = MAINTENANCE_TASK_NAMES[task.type]
  return known?.shipped === task.name ? { nameKey: known.nameKey } : {}
}
