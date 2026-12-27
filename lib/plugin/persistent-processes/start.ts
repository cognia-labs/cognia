/**
 * Starting a declared process (ADR-0277), for a plugin and for the Host's own
 * buttons.
 *
 * In order: may the plugin, what would run, where, does it run already, does the
 * user agree, is the program there. The desktop Host then checks the grant, the
 * agreement and the place again: nothing decided here is trusted there, except
 * the parameter values.
 */

import type {
  PersistentProcessStartOptions,
  PluginManifest,
  PluginPermission,
  PluginPersistentProcessDef,
} from "@cognia/plugin-contract/types/plugin/index"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import {
  runPersonalEgressOperation,
  trackPersonalEgressProcess,
} from "@/lib/execution/personal-egress"
import { grantPluginPermission } from "@/lib/plugin/core/transport"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { getPluginRateLimiter } from "@/lib/plugin/security/rate-limiter"

import { requestProcessApproval } from "./approval"
import {
  approvePersistentProcess,
  isLiveProcessState,
  listNativePersistentProcesses,
  PersistentProcessError,
  persistentProcessesSupported,
  readPersistentProcessApproval,
  startNativePersistentProcess,
  type PersistentProcessRecord,
  type RepeatableStartOptions,
} from "./client"
import { noteProcessUse } from "./conversations"
import { captureStartOrigin, conversationOfStart, resolveStartRoot } from "./place"
import { followPersistentProcesses, noteProcessRecord, onProcessRecord } from "./store"
import { bindProcess, describeProcessCommand, type BoundProcess } from "./template"

export const PERSISTENT_PROCESS_PERMISSION: PluginPermission = "process:persistent"

/** The plugin whose declaration is started. */
export interface ProcessPlugin {
  id: string
  manifest: PluginManifest
  /** Its install directory. */
  path: string
}

const starting = new Map<string, Promise<PersistentProcessRecord>>()

function findDeclaration(plugin: ProcessPlugin, id: string): PluginPersistentProcessDef {
  const def = plugin.manifest.persistentProcesses?.find((entry) => entry.id === id)
  if (!def) throw new PersistentProcessError(undefined, `"${id}" is no declared process`)
  return def
}

function requirePermission(pluginId: string): void {
  if (!getPermissionGuard().check(pluginId, PERSISTENT_PROCESS_PERMISSION, "process start")) {
    throw new PersistentProcessError(
      "permission_denied",
      `${pluginId} does not hold ${PERSISTENT_PROCESS_PERMISSION}`
    )
  }
}

/** Start `id`, or return the instance that runs with the same options. */
export async function startPersistentProcess(
  plugin: ProcessPlugin,
  id: string,
  options: PersistentProcessStartOptions = {},
  source: PersonalCredentialContext = {}
): Promise<PersistentProcessRecord> {
  const origin = captureStartOrigin(plugin.id, options)
  // Read now for the same reason: a call that has ended names no conversation.
  const sessionId = conversationOfStart(origin)
  if (!(await persistentProcessesSupported())) {
    throw new PersistentProcessError("not_supported", "This system cannot run persistent processes")
  }
  requirePermission(plugin.id)
  const def = findDeclaration(plugin, id)
  const bound = await bindProcess(def, plugin.path, options)
  const root = def.scope === "workspace" ? await resolveStartRoot(plugin.id, origin) : undefined
  const record = await startIn(plugin, def, root, bound, options, source)
  if (sessionId) noteProcessUse(sessionId, record)
  return record
}

/** Whether the plugin still declares what the instance runs. */
export function mayRepeatStart(plugin: ProcessPlugin, record: PersistentProcessRecord): boolean {
  return !!plugin.manifest.persistentProcesses?.some(({ id }) => id === record.declarationId)
}

/** Start an instance once more, in its place and with the options it had. */
export async function repeatPersistentProcess(
  plugin: ProcessPlugin,
  record: PersistentProcessRecord
): Promise<PersistentProcessRecord> {
  requirePermission(plugin.id)
  const def = findDeclaration(plugin, record.declarationId)
  const options = record.options ?? {}
  const bound = await bindProcess(def, plugin.path, options)
  const root = def.scope === "workspace" ? record.root : undefined
  return startIn(plugin, def, root, bound, options, {})
}

function startIn(
  plugin: ProcessPlugin,
  def: PluginPersistentProcessDef,
  root: string | undefined,
  bound: BoundProcess,
  options: RepeatableStartOptions,
  source: PersonalCredentialContext
): Promise<PersistentProcessRecord> {
  // Two calls for the same thing ask once and get the same answer.
  const same = JSON.stringify([plugin.id, def.id, root ?? null, bound.optionsDigest])
  const open = starting.get(same)
  if (open) return open
  const start = (async () => {
    try {
      const { record, fresh } = await admitAndStart(plugin, def, root, bound, options, source)
      noteProcessRecord(record)
      if (fresh) followEgress(source, record)
      return record
    } catch (error) {
      const reason = error instanceof PersistentProcessError ? error.reason : undefined
      getPermissionGuard().recordRefusal(
        plugin.id,
        PERSISTENT_PROCESS_PERMISSION,
        `start ${def.id} refused: ${reason ?? "error"}`
      )
      throw error
    }
  })().finally(() => starting.delete(same))
  starting.set(same, start)
  return start
}

async function admitAndStart(
  plugin: ProcessPlugin,
  def: PluginPersistentProcessDef,
  root: string | undefined,
  bound: BoundProcess,
  options: RepeatableStartOptions,
  source: PersonalCredentialContext
): Promise<{ record: PersistentProcessRecord; fresh: boolean }> {
  void followPersistentProcesses()
  const place = await readPersistentProcessApproval(plugin.id, def.id, root)
  const running = (await listNativePersistentProcesses(plugin.id)).find(
    (record) =>
      record.declarationId === def.id &&
      record.root === place.root &&
      record.key === bound.key &&
      isLiveProcessState(record.state) &&
      // A stop that is under way ends before the next start. The Host waits.
      record.state !== "stopping"
  )
  if (running) {
    if (running.optionsDigest === bound.optionsDigest) return { record: running, fresh: false }
    throw new PersistentProcessError(
      "running_with_other_options",
      `${running.label} runs with other options`
    )
  }
  // Nobody is asked, and no money or data moves, for what runs already.
  getPluginRateLimiter().check(plugin.id, PERSISTENT_PROCESS_PERMISSION)

  await askUser(plugin.id, def, place, bound, root)
  const program = await findProgram(plugin, def)
  const pythonSettings =
    def.program.kind === "plugin-python"
      ? await import("@/lib/db/plugins").then((db) => db.getPythonHostSettings(plugin.id))
      : undefined
  const record = await runPersonalEgressOperation(
    source,
    () => {
      // The user may have revoked the permission while the dialog was open.
      requirePermission(plugin.id)
      return startNativePersistentProcess(
        plugin.id,
        {
          declarationId: def.id,
          ...(root ? { root } : {}),
          ...(bound.directory ? { directory: bound.directory } : {}),
          key: bound.key,
          ...(program ? { program } : {}),
          args: bound.args,
          env: bound.env,
          optionsDigest: bound.optionsDigest,
          options: {
            ...(options.directory ? { directory: options.directory } : {}),
            ...(options.params ? { params: options.params } : {}),
          },
          networkAcknowledged: def.exposure === "network",
        },
        pythonSettings
      )
    },
    true
  )
  getPermissionGuard().recordUsage(
    plugin.id,
    PERSISTENT_PROCESS_PERMISSION,
    `start ${def.id}: ${record.command} ports=${JSON.stringify(record.ports)}`
  )
  return { record, fresh: true }
}

async function askUser(
  pluginId: string,
  def: PluginPersistentProcessDef,
  place: { approved: boolean; root: string; exposure: "loopback" | "network" },
  bound: BoundProcess,
  root: string | undefined
): Promise<void> {
  const eachTime =
    getPermissionGuard().getTier(pluginId, PERSISTENT_PROCESS_PERMISSION) === "confirm"
  const exposed = place.exposure === "network"
  if (place.approved && !eachTime && !exposed) return
  const allowed = await requestProcessApproval({
    pluginId,
    declarationId: def.id,
    label: def.label,
    command: describeProcessCommand(def, bound.args),
    directory: bound.directory ? `${place.root}/${bound.directory}` : place.root,
    scope: def.scope,
    ...(bound.key ? { key: bound.key } : {}),
    ports: (def.ports ?? []).map(({ name, preferred, fixed }) => ({
      name,
      ...((fixed ?? preferred) !== undefined ? { number: fixed ?? preferred } : {}),
      fixed: fixed !== undefined,
    })),
    passEnv: def.passEnv ?? [],
    exposure: place.exposure,
    opensInput: def.stdin === "open",
    // An open port is asked about at every start.
    remembers: !eachTime && !exposed,
    onlyExposure: exposed && place.approved && !eachTime,
  })
  if (!allowed) {
    throw new PersistentProcessError("approval_declined", "The start was not agreed to")
  }
  // An "ask me each time" permission is held by the native ledger only from here.
  if (eachTime) await grantPluginPermission(pluginId, PERSISTENT_PROCESS_PERMISSION, "user")
  if (!place.approved) await approvePersistentProcess(pluginId, def.id, root)
}

/** The path of a program that the Host cannot find by itself. */
async function findProgram(
  plugin: ProcessPlugin,
  def: PluginPersistentProcessDef
): Promise<string | undefined> {
  const { program } = def
  if (program.kind === "requires") {
    const { getPluginBinaryStatuses } = await import("@/lib/plugin/cli-tools/binary-status")
    const requirement = plugin.manifest.requires?.binaries?.find(
      (binary) => binary.name === program.name
    ) ?? { name: program.name }
    const [found] = await getPluginBinaryStatuses({ requires: { binaries: [requirement] } })
    if (!found?.available || !found.path) {
      throw new PersistentProcessError(
        "program_not_found",
        `${program.name} was not found on this machine`
      )
    }
    if (!found.satisfiesMin) {
      throw new PersistentProcessError(
        "program_not_found",
        `${program.name} ${found.version ?? ""} is older than ${found.minVersion}`
      )
    }
    return found.path
  }
  if (program.kind === "plugin-dir") await trustPluginFile(plugin, program.relPath)
  return undefined
}

/** The same trust decision as for the other executables that a plugin ships. */
async function trustPluginFile(plugin: ProcessPlugin, relPath: string): Promise<void> {
  const [{ evaluateCliBinary }, { confirmBinarySpawn }] = await Promise.all([
    import("@/lib/plugin/cli-tools/cli-binary-policy"),
    import("@/lib/plugin/security/binary-consent"),
  ])
  const binaryPath = `${plugin.path.replace(/[\\/]+$/, "")}/${relPath.replace(/\\/g, "/")}`
  const decision = await evaluateCliBinary({
    pluginId: plugin.id,
    binaryPath,
    pluginPath: plugin.path,
  })
  if (decision.allowed) return
  const outcome = decision.requiresPrompt
    ? await confirmBinarySpawn({
        pluginId: plugin.id,
        permission: PERSISTENT_PROCESS_PERMISSION,
        binaryPath,
        relPath,
        reason: `Run plugin binary ${relPath}: ${decision.reason}`,
      })
    : { granted: false }
  if (!outcome.granted) throw new PersistentProcessError("approval_declined", decision.reason)
}

/** While it runs, the process may still send out what its producer gave it. */
function followEgress(source: PersonalCredentialContext, started: PersistentProcessRecord): void {
  if (!isLiveProcessState(started.state)) return
  let live = true
  const untrack = trackPersonalEgressProcess(source, started.instanceId, () => live)
  const unsubscribe = onProcessRecord((record) => {
    if (record.instanceId !== started.instanceId || isLiveProcessState(record.state)) return
    live = false
    unsubscribe()
    untrack()
  })
}
