/**
 * Runtime lifecycle for plugin-contributed trigger sources.
 *
 * The registry owns definitions and handles; this module projects persisted
 * workflow nodes into exact `(workflowId, triggerId)` live instances. Keeping
 * orchestration here avoids a registry ↔ dispatch circular dependency.
 */

import { listWorkflows } from "@/lib/db/workflows"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import { dispatchPluginTrigger } from "@/lib/plugin/bridge/plugin-trigger-dispatch"
import { recordSilentFailure } from "@/lib/plugin/contracts/diagnostics-store"
import { recordTriggerRegistration } from "@/lib/workflow/runtime/trigger-registration-health"
import {
  WORKFLOW_NODE_KINDS,
  type VisualWorkflow,
  type WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"
import {
  getPluginTrigger,
  listPluginTriggers,
  pluginTriggerInstanceKey,
  stableParamsSignature,
  startPluginTriggerInstance,
  subscribePluginTriggerRegistry,
  type TriggerInstanceHandle,
  type TriggerRegistration,
} from "./registry"

let registryDisposer: (() => void) | undefined
let reconciliation = Promise.resolve()
let lifecycleEpoch = 0
let lifecycleActive = false
let lifecycleDisposal = Promise.resolve()

interface PendingPluginTriggerStart {
  key: string
  registration: TriggerRegistration
  workflowId: string
  triggerId: string
  paramsSignature: string
  /** Aborted once the source is not, or no longer, the live one of its root. */
  controller: AbortController
}

const pendingStarts = new Map<string, PendingPluginTriggerStart>()

/**
 * How long a source may take to start. Past it the root counts as failed, so
 * one plugin that never answers cannot keep the workflow's next publish, or
 * the schedules of the workflows after it at start-up, waiting for ever.
 */
export const PLUGIN_TRIGGER_START_TIMEOUT_MS = 30_000

/** Sources of one plugin that start at once. One that hangs keeps only its own plugin waiting. */
const STARTS_AT_ONCE = 8

/** Per plugin, the starts under way and the ones waiting for their turn. */
const startLanes = new Map<string, { running: number; waiting: Array<() => void> }>()

async function inStartLane<T>(pluginId: string, start: () => Promise<T>): Promise<T> {
  const lane = startLanes.get(pluginId) ?? { running: 0, waiting: [] }
  startLanes.set(pluginId, lane)
  if (lane.running < STARTS_AT_ONCE) lane.running += 1
  else await new Promise<void>((resolve) => lane.waiting.push(resolve))
  try {
    return await start()
  } finally {
    // The next one takes over the turn.
    const next = lane.waiting.shift()
    if (next) next()
    else if (--lane.running === 0) startLanes.delete(pluginId)
  }
}

/**
 * Give each plugin trigger root of a published workflow its live source, stop
 * the sources it no longer wants, and record per root whether it is served
 * (`getWorkflowTriggerHealth`). Resolves with one message per root that is not.
 */
export async function syncPluginTriggerInstances(workflow: VisualWorkflow): Promise<string[]> {
  const epoch = lifecycleEpoch
  if (!isLifecycleCurrent(epoch)) return []
  await lifecycleDisposal
  if (!isLifecycleCurrent(epoch)) return []
  return syncPluginTriggerInstancesForEpoch(workflow, epoch)
}

function isLifecycleCurrent(epoch: number): boolean {
  return lifecycleActive && epoch === lifecycleEpoch
}

const BUILT_IN_KINDS = new Set<string>(WORKFLOW_NODE_KINDS)

function pluginTriggerRoots(workflow: VisualWorkflow): WorkflowNode[] {
  if (workflow.isTemplate || workflow.isBuiltIn) return []
  return workflow.nodes.filter(
    (node) =>
      node.type.startsWith("trigger.") &&
      !BUILT_IN_KINDS.has(node.type) &&
      node.data.disabled !== true
  )
}

/** Whether a source started as `registration` with these params is the one `root` asks for. */
function serves(
  registration: TriggerRegistration,
  paramsSignature: string,
  root: WorkflowNode | undefined
): boolean {
  return (
    root?.type === registration.kind &&
    root.typeVersion === registration.typeVersion &&
    stableParamsSignature(root.data.params ?? {}) === paramsSignature
  )
}

/** Whether the plugin has since provided another definition of the same trigger, or none. */
function isReplaced(registration: TriggerRegistration): boolean {
  return getPluginTrigger(registration.kind, registration.typeVersion) !== registration
}

async function syncPluginTriggerInstancesForEpoch(
  workflow: VisualWorkflow,
  epoch: number
): Promise<string[]> {
  const roots = pluginTriggerRoots(workflow)
  const rootById = new Map(roots.map((root) => [root.id, root]))
  cancelPendingStarts(
    (pending) =>
      pending.workflowId === workflow.id &&
      (isReplaced(pending.registration) ||
        !serves(pending.registration, pending.paramsSignature, rootById.get(pending.triggerId)))
  )
  await Promise.all(
    listPluginTriggers().flatMap((registration) =>
      [...registration.instances.values()]
        .filter(
          (instance) =>
            instance.workflowId === workflow.id &&
            !serves(registration, instance.paramsSignature, rootById.get(instance.triggerId))
        )
        .map((instance) => stopInstanceSafely(registration, instance, "trigger.stop"))
    )
  )

  if (!isLifecycleCurrent(epoch)) return []
  const failures = await Promise.all(roots.map((root) => serveRoot(workflow.id, root)))
  return failures.filter((failure) => failure !== undefined)
}

/** Give one root its source; resolves with why it has none, or nothing. */
async function serveRoot(workflowId: string, root: WorkflowNode): Promise<string | undefined> {
  const registration = getPluginTrigger(root.type, root.typeVersion)
  if (!registration) {
    const message = `No running plugin provides ${root.type} version ${root.typeVersion}`
    recordTriggerRegistration({
      workflowId,
      triggerId: root.id,
      status: "failed",
      error: message,
    })
    return message
  }
  if (registration.instances.has(pluginTriggerInstanceKey(workflowId, root.id))) {
    recordTriggerRegistration({ workflowId, triggerId: root.id, status: "registered" })
    return undefined
  }
  // Another pass is starting it, and records what comes of that.
  if (pendingStarts.has(pendingStartKey(registration, workflowId, root.id))) return undefined
  return startExactInstance(registration, workflowId, root)
}

async function startExactInstance(
  registration: TriggerRegistration,
  workflowId: string,
  node: WorkflowNode
): Promise<string | undefined> {
  const params = (node.data.params ?? {}) as Record<string, unknown>
  const pending: PendingPluginTriggerStart = {
    key: pendingStartKey(registration, workflowId, node.id),
    registration,
    workflowId,
    triggerId: node.id,
    paramsSignature: stableParamsSignature(params),
    controller: new AbortController(),
  }
  pendingStarts.set(pending.key, pending)
  return inStartLane(registration.pluginId, () => runPendingStart(pending, params))
}

/** Resolves with why the source did not start, or nothing when it runs or was called off. */
async function runPendingStart(
  pending: PendingPluginTriggerStart,
  params: Record<string, unknown>
): Promise<string | undefined> {
  const { registration, workflowId, triggerId, controller, key } = pending
  if (controller.signal.aborted) return undefined
  try {
    const starting = startPluginTriggerInstance(registration.kind, registration.typeVersion, {
      workflowId,
      triggerId,
      params,
      emit: (payload, options) =>
        dispatchPluginTrigger({
          pluginId: registration.pluginId,
          workflowId,
          kind: registration.def.kind,
          triggerId,
          payload,
          ...(options?.eventId ? { eventId: options.eventId } : {}),
          signal: controller.signal,
        }),
      signal: controller.signal,
      logger: pluginTriggerLogger(registration),
    })
    const instance = await startedInTime(controller.signal, starting)
    if (!instance || controller.signal.aborted) {
      controller.abort()
      return undefined
    }
    const stopInstance = instance.stop
    instance.stop = () => {
      controller.abort()
      return stopInstance()
    }
    recordTriggerRegistration({ workflowId, triggerId, status: "registered" })
    return undefined
  } catch (error) {
    const calledOff = controller.signal.aborted
    controller.abort()
    if (calledOff) return undefined
    recordSilentFailure(
      registration.pluginId,
      {
        site: "trigger.start",
        message: `Plugin trigger ${registration.kind}@${registration.typeVersion} failed to start for ${workflowId}/${triggerId}`,
        expected: false,
      },
      error
    )
    const reason = error instanceof Error ? error.message : String(error)
    recordTriggerRegistration({ workflowId, triggerId, status: "failed", error: reason })
    return `Plugin trigger ${registration.kind} did not start: ${reason}`
  } finally {
    if (pendingStarts.get(key) === pending) pendingStarts.delete(key)
  }
}

/**
 * The started source, or nothing as soon as the start is called off: a source
 * that does not heed the signal must not keep its successor waiting. One that
 * comes after that, or after the limit, is stopped by the registry.
 */
async function startedInTime(
  calledOff: AbortSignal,
  starting: Promise<TriggerInstanceHandle | undefined>
): Promise<TriggerInstanceHandle | undefined> {
  let giveUp: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve, reject) => {
    giveUp = () => resolve(undefined)
    calledOff.addEventListener("abort", giveUp, { once: true })
    timer = setTimeout(
      () => reject(new Error(`it took longer than ${PLUGIN_TRIGGER_START_TIMEOUT_MS / 1000} s`)),
      PLUGIN_TRIGGER_START_TIMEOUT_MS
    )
  })
  try {
    return await Promise.race([starting, late])
  } finally {
    clearTimeout(timer)
    if (giveUp) calledOff.removeEventListener("abort", giveUp)
  }
}

function pendingStartKey(
  registration: TriggerRegistration,
  workflowId: string,
  triggerId: string
): string {
  return `${registration.kind}@${registration.typeVersion}::${workflowId}::${triggerId}`
}

function cancelPendingStarts(predicate: (pending: PendingPluginTriggerStart) => boolean): void {
  const cancelled = [...pendingStarts.values()].filter(predicate)
  for (const pending of cancelled) {
    pending.controller.abort()
    if (pendingStarts.get(pending.key) === pending) pendingStarts.delete(pending.key)
  }
}

function pluginTriggerLogger(registration: TriggerRegistration) {
  const write =
    (level: "debug" | "info" | "warn" | "error") =>
    (message: string, data?: unknown): void => {
      const method =
        level === "error"
          ? console.error
          : level === "warn"
            ? console.warn
            : level === "info"
              ? console.info
              : console.debug
      method(`[plugin:${registration.pluginId}][${registration.kind}] ${message}`, data)
    }
  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
  }
}

async function stopInstanceSafely(
  registration: TriggerRegistration,
  instance: TriggerInstanceHandle,
  site: string
): Promise<void> {
  try {
    await instance.stop()
  } catch (error) {
    recordSilentFailure(
      registration.pluginId,
      {
        site,
        message: `Plugin trigger ${registration.kind}@${registration.typeVersion} failed to stop for ${instance.workflowId}/${instance.triggerId}`,
        expected: false,
      },
      error
    )
  }
}

export async function unsyncPluginTriggerInstances(workflow: VisualWorkflow): Promise<void> {
  cancelPendingStarts((pending) => pending.workflowId === workflow.id)
  await Promise.all(
    listPluginTriggers().flatMap((registration) =>
      [...registration.instances.values()]
        .filter((instance) => instance.workflowId === workflow.id)
        .map((instance) => stopInstanceSafely(registration, instance, "trigger.stop"))
    )
  )
}

/** Workflows a pass is serving. The next pass does not wait for their sources. */
const passSyncs = new Set<Promise<void>>()

/**
 * Keep live sources in step with the plugins that provide them. A plugin
 * registers its triggers in one go, and one pass over the published workflows
 * serves them all; what registers while a pass runs gets the next one.
 */
export function initPluginTriggerLifecycle(): void {
  registryDisposer?.()
  lifecycleEpoch += 1
  lifecycleActive = true
  const epoch = lifecycleEpoch
  const abandonedReconciliation = reconciliation
  reconciliation = Promise.resolve()
  void abandonedReconciliation.catch((error) => {
    console.warn("Plugin trigger reconciliation failed during reinitialisation:", error)
  })
  let passQueued = false
  const queuePass = () => {
    if (passQueued) return
    passQueued = true
    reconciliation = reconciliation
      .then(async () => {
        passQueued = false
        await reconcilePublishedWorkflows(epoch)
      })
      .catch((error) => {
        console.warn("Plugin trigger reconciliation failed:", error)
      })
  }
  registryDisposer = subscribePluginTriggerRegistry((event) => {
    if (event.type !== "instances")
      cancelPendingStarts((pending) => isReplaced(pending.registration))
    // An unregistration leaves roots nobody serves; the pass records them.
    if (event.type !== "instances") queuePass()
  })
}

async function reconcilePublishedWorkflows(epoch: number): Promise<void> {
  if (!isLifecycleCurrent(epoch)) return
  const workflows = await listWorkflows()
  if (!isLifecycleCurrent(epoch)) return
  await lifecycleDisposal
  for (const workflow of workflows) {
    if (!isLifecycleCurrent(epoch)) return
    try {
      const deployed = await resolveWorkflowDeployment(workflow.id)
      if (!isLifecycleCurrent(epoch)) return
      const syncing: Promise<void> = (
        deployed
          ? syncPluginTriggerInstancesForEpoch(deployed.workflow, epoch)
          : unsyncPluginTriggerInstances(workflow)
      )
        .then(
          () => undefined,
          (error) => warnUnreconciled(workflow.id, error)
        )
        .finally(() => passSyncs.delete(syncing))
      passSyncs.add(syncing)
    } catch (error) {
      warnUnreconciled(workflow.id, error)
    }
  }
}

function warnUnreconciled(workflowId: string, error: unknown): void {
  console.warn(`Plugin trigger reconciliation failed for workflow ${workflowId}:`, error)
}

export async function disposePluginTriggerLifecycle(): Promise<void> {
  lifecycleActive = false
  lifecycleEpoch += 1
  registryDisposer?.()
  registryDisposer = undefined
  const abandonedReconciliation = reconciliation
  reconciliation = Promise.resolve()
  void abandonedReconciliation.catch((error) => {
    console.warn("Plugin trigger reconciliation failed during disposal:", error)
  })
  cancelPendingStarts(() => true)
  const instances = listPluginTriggers().flatMap((registration) =>
    [...registration.instances.values()].map((instance) => ({ registration, instance }))
  )
  const disposal = Promise.all(
    instances.map(({ registration, instance }) =>
      stopInstanceSafely(registration, instance, "trigger.stop")
    )
  ).then(() => undefined)
  lifecycleDisposal = disposal
  await disposal
}

/** Test-only drain for the queued late-registration reconciliation. */
export async function _waitForPluginTriggerReconciliationForTest(): Promise<void> {
  await reconciliation
  await Promise.all(passSyncs)
}
