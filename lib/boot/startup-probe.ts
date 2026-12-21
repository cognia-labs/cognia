import { measureOperation } from "@/lib/perf/operation-performance"
import type { CogniaDB } from "@/lib/db/schema"
import { getDb } from "@/lib/db/schema"
import type { BootCapability } from "./capabilities"

interface ScheduledTaskProbeRow {
  status?: string
}

export interface StartupProbeDependencies {
  getDatabase: () => CogniaDB
  listScheduledTasks: () => Promise<ScheduledTaskProbeRow[]>
  getTwinRuntimeSettings: () => Promise<{ workerEnabled?: boolean }>
}

const defaultDependencies: StartupProbeDependencies = {
  getDatabase: getDb,
  // Reads the account database directly. Since schema v219 the schedule lives
  // there as `scheduledTasks`, so pulling in the whole scheduler module to
  // reach it would cost a boot-time import for two fields. Only need to prove
  // at least one active task exists, so use the `status` index + `.limit(1)`.
  listScheduledTasks: async () =>
    getDb().scheduledTasks.where("status").equals("active").limit(1).toArray(),
  getTwinRuntimeSettings: async () => {
    const { getTwinRuntimeSettings } = await import("@/lib/db/twin-runtime-settings")
    return getTwinRuntimeSettings()
  },
}

function isStartupPlugin(plugin: { enabled?: boolean; manifest?: unknown }): boolean {
  if (!plugin.enabled) return false
  const events = (plugin.manifest as { activationEvents?: unknown } | undefined)?.activationEvents
  return (
    Array.isArray(events) && events.some((event) => event === "startup" || event === "onStartup")
  )
}

async function hasQueuedOrRunningJob(table: {
  where?: (index: string) => {
    anyOf: (values: string[]) => { limit: (n: number) => { count: () => Promise<number> } }
  }
  toArray: () => Promise<Array<{ status?: string }>>
}): Promise<boolean> {
  if (typeof table.where === "function") {
    return (await table.where("status").anyOf(["queued", "running"]).limit(1).count()) > 0
  }
  const rows = await table.toArray()
  return rows.some((job) => job.status === "queued" || job.status === "running")
}

async function hasMatchingRow<T>(
  table: {
    filter?: (fn: (row: T) => boolean) => {
      limit?: (n: number) => { count: () => Promise<number> }
      count: () => Promise<number>
    }
    toArray: () => Promise<T[]>
  },
  predicate: (row: T) => boolean
): Promise<boolean> {
  if (typeof table.filter === "function") {
    const filtered = table.filter(predicate)
    if (typeof filtered.limit === "function") {
      return (await filtered.limit(1).count()) > 0
    }
    return (await filtered.count()) > 0
  }
  const rows = await table.toArray()
  return rows.some(predicate)
}

/**
 * Lightweight main-profile probe. Optional runtimes remain dormant when they
 * have no work, while configured connectors, schedules, memory jobs, and
 * enabled startup plugins retain their background semantics.
 */
export function probeConfiguredBootCapabilities(
  dependencies: StartupProbeDependencies = defaultDependencies
): Promise<BootCapability[]> {
  return measureOperation("startup.capability-probe", () => probeCapabilities(dependencies))
}

async function probeCapabilities(
  dependencies: StartupProbeDependencies
): Promise<BootCapability[]> {
  const database = dependencies.getDatabase()
  const [
    hasStartupPlugin,
    hasEnabledAdapter,
    hasMemoryJob,
    hasTwinJob,
    hasPendingGoalVerification,
    scheduledTasks,
    twinSettings,
  ] = await Promise.all([
    hasMatchingRow(database.plugins, isStartupPlugin),
    hasMatchingRow(database.adapterInstances, (adapter) => Boolean(adapter.enabled)),
    hasQueuedOrRunningJob(database.memoryJobs),
    hasQueuedOrRunningJob(database.twinJobs),
    hasMatchingRow(
      database.chatGoals,
      (goal) =>
        Boolean(goal.config.verificationWorkflow) &&
        (goal.verification?.status === "requested" || goal.verification?.status === "running")
    ),
    dependencies.listScheduledTasks(),
    dependencies.getTwinRuntimeSettings(),
  ])
  const capabilities = new Set<BootCapability>()

  if (hasStartupPlugin) {
    capabilities.add("plugin-runtime")
  }
  if (scheduledTasks.some((task) => task.status === "active") || hasPendingGoalVerification) {
    capabilities.add("workflow-automation")
  }
  if (hasEnabledAdapter) {
    capabilities.add("integrations")
  }
  if (hasMemoryJob || hasTwinJob || twinSettings.workerEnabled) {
    capabilities.add("knowledge-agents")
  }
  return [...capabilities]
}
