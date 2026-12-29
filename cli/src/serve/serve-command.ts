/**
 * `cognia-agent serve` — the headless Node backend (ADR-0059 / T-B3).
 *
 * Boot order (graceful stop reverses it):
 *
 *   1. env/flags → `__COGNIA_HEADLESS__` marker → fake-indexeddb shim
 *   2. `ensureHeadlessAccount` (registry create-if-missing + activate +
 *      guarded host unlock — `desktop-sync-source` rejects pulls otherwise)
 *   3. durability: the account's SQLite store (`sqlite-v5`, ADR-0059)
 *   4. `setTransport(CompanionTransport)` with an in-memory config provider
 *      (service token, never persisted) — the control plane: `agent_send`
 *      flows brain → RPC → cognia-server → its sidecar
 *   5. `BridgeClient.connect()` + hello — the data plane the three
 *      installers answer on
 *   6. `bootstrapHeadlessRuntimes()` over the registered roster
 *   7. block on SIGINT/SIGTERM or EOF from the supervising Host
 *
 * The sidecar is spawned by cognia-server (R8), NOT by the brain — no
 * transport conflict, and the WebView↔Tauri isomorphism holds exactly.
 */
import { initializePersonChat } from "@/lib/headless/person-chat"
import os from "node:os"
import path from "node:path"
import { readFile } from "node:fs/promises"

// `serveCommand` is also imported directly by embedders and tests, bypassing
// the executable entry point. Install IndexedDB synchronously before any
// `@/lib` dependency can construct an eager Dexie singleton (notably the
// scheduler database); the async installer below adds the window/storage shims.
import "../db/install-indexeddb"

import { getExecutionBroker } from "@/lib/execution/broker"
import type { RetentionSnapshot } from "@/lib/storage/retention"
import { bootstrapHeadlessRuntimes, type HeadlessRuntimeStatus } from "@/lib/headless/bootstrap"
import type { HeadlessRuntimeContext } from "@/lib/headless/types"
import type { RemoteWorkerDescriptor } from "@/lib/squads/workers/remote-worker-runtime"
import type { WorkerRpcPool } from "@/lib/squads/workers/worker-rpc-pool"
import { clearPartitionArtifactKeyBase } from "@/lib/accounts/partition-artifact-keys"
import {
  createMessageResolver,
  loadHeadlessRuntimeMessageResolver,
  type HeadlessLocale,
  type MessageResolver,
} from "@/lib/headless/i18n"
import { installFakeIndexedDb } from "@/lib/headless/node-indexeddb"
import { setTransport } from "@/lib/tauri"
import { CompanionTransport, type CompanionConfig } from "@/lib/tauri/transport-companion"

import type { ParsedArgs } from "../cli/args"
import { stringFlag } from "../cli/args"
import type { OutputSink } from "../cli/output"
import { fsReader, resolveHome, userConfigPath } from "../config/load"
import {
  accountSignInDir,
  describeLocalAccountSource,
  resolveLocalAccount,
} from "../config/local-account"
import {
  describePerson,
  pinBoundPerson,
  readAccountSignIn,
  type LogtoSessionFs,
} from "../config/logto-session"
import { cliConfigFileSchema, collabCliSchema, type CollabCliConfig } from "../config/schema"
import { VERSION } from "../version"
import { ensureHeadlessAccount } from "./account"
import {
  createNodeBackupFilesystem,
  createUnavailableBackupFilesystem,
  getServeInstallationId,
} from "./backup-filesystem"
import { resolveBrainProfile } from "./brain-profile"
import { BridgeClient, type BridgeClientOptions, type WebSocketLike } from "./bridge-client"
import { startDurability } from "./durability"
import { resolveServeHome } from "./persistence/backend"
import { createQueuedWorkGauge } from "./queued-work"
import { configurePluginStartupAdmission } from "../plugin/plugin-runtime"
import { installRuntimeControl } from "./runtime-control"
import {
  brainStartupAdmission,
  installBrainBootGate,
  readBrainStartup,
  startupHoldCounts,
  type HeldPluginSubject,
} from "./startup-recovery"

/** How long the Host waits for this brain to stop before killing it, in ms. */
const STOP_GRACE_ENV = "COGNIA_BRAIN_STOP_GRACE_MS"

/**
 * How long stopping the runtimes may take: the rest of the Host's grace is for
 * closing the store, so a slow teardown never gets the process killed before
 * what the others wrote is closed. Without a Host waiting there is no limit.
 */
export function runtimeStopBudget(
  env: Readonly<Record<string, string | undefined>>
): number | undefined {
  const grace = Number(env[STOP_GRACE_ENV])
  return grace > 0 ? grace * 0.75 : undefined
}

export interface ServeDeps {
  out: OutputSink
  env?: NodeJS.ProcessEnv
  /** Injected WS factory for the bridge (tests). */
  wsFactory?: (url: string) => WebSocketLike
  /** Resolves to trigger graceful shutdown (tests; defaults to SIGINT/SIGTERM). */
  shutdown?: Promise<void>
  /** The Host's lifetime pipe when running under its supervisor. */
  parentInput?: NodeJS.ReadableStream
  /** Test hook: runs after the runtimes started, before blocking. */
  onStarted?: () => Promise<void> | void
  proc?: Pick<NodeJS.Process, "on" | "off" | "memoryUsage">
  /** The accounts' sign-in files (tests). */
  sessionFs?: LogtoSessionFs
}

/** The start-up line naming whom the Brain acts for, from the account's sign-in. */
export function actsForLine(
  cliHome: string,
  localAccountId: string,
  sessionFs?: LogtoSessionFs
): string {
  const entry = readAccountSignIn(
    accountSignInDir(cliHome, localAccountId),
    localAccountId,
    sessionFs
  )
  const login = `\`cognia-agent logto login --account ${localAccountId}\``
  if (entry.personError) return `account ${localAccountId} acts for nobody: ${entry.personError}`
  if (!entry.person) return `account ${localAccountId} is not signed in; run ${login}`
  const who = `account ${localAccountId} acts for ${describePerson(entry.person)} at ${entry.person.issuer}`
  return entry.session ? who : `${who} (signed out; run ${login} as this person)`
}

export function resolveServeCollabConfig(
  env: NodeJS.ProcessEnv,
  cliHome: string
): CollabCliConfig | undefined {
  const url = env.COGNIA_COLLAB_URL?.trim()
  const orgId = env.COGNIA_COLLAB_ORG_ID?.trim()
  if (url || orgId) return collabCliSchema.parse({ url, orgId })
  const raw = fsReader(userConfigPath(cliHome))
  if (!raw) return undefined
  return cliConfigFileSchema.parse(JSON.parse(raw)).collab
}

function deriveBridgeUrl(serverUrl: string): string {
  return `${serverUrl.replace(/^http/, "ws").replace(/\/$/, "")}/internal/bridge`
}

export function projectWorkerPlacement(worker: RemoteWorkerDescriptor) {
  const placementReason = !worker.manifest.executionProfile
    ? "execution_profile_missing"
    : !worker.manifest.taskWorkspace.enabled
      ? "task_workspace_unavailable"
      : worker.manifest.workspaceBindingRefs.length === 0
        ? "workspace_missing"
        : worker.draining
          ? "worker_draining"
          : undefined
  return {
    hostRef: worker.hostRef,
    usedSlots: worker.activeTurns,
    placementReady: placementReason === undefined,
    ...(placementReason ? { placementReason } : {}),
  }
}

/**
 * How long the start may be put off, in all, for requests already taken. The
 * first list of a large account reads for hundreds of milliseconds; a shorter
 * limit sends its answer behind the modules of every runtime.
 */
const START_REQUEST_BUDGET_MS = 1_000

export function startupRequestGate(
  bridge: Pick<BridgeClient, "settleRequests">,
  now: () => number = () => performance.now()
): () => Promise<void> {
  let budget = START_REQUEST_BUDGET_MS
  return async () => {
    if (budget <= 0) return
    const from = now()
    await bridge.settleRequests(budget)
    budget -= now() - from
  }
}

let liveRemoteExternalRunCount: () => number = () => 0
let liveSchedulerRunCount: () => number = () => 0

/**
 * Total live work executing inside this headless Node backend for Host-update idle
 * checks: execution-broker runs, paired external runs (streaming or
 * admitting), and scheduled task executions (running or draining).
 */
export function countActiveBrainRuns(sources?: {
  broker?: () => number
  remoteExternal?: () => number
  scheduler?: () => number
}): number {
  const broker = sources?.broker ?? (() => getExecutionBroker().countRunning())
  const remoteExternal = sources?.remoteExternal ?? liveRemoteExternalRunCount
  const scheduler = sources?.scheduler ?? liveSchedulerRunCount
  return broker() + remoteExternal() + scheduler()
}

/**
 * Uninstall the CLI's local external-agent host only when it is actually
 * installed. `entry.ts` installs none for `serve`, so checking the zero-dep
 * installed-host slot first avoids pulling `host-branch` into a person brain
 * only to run a no-op uninstall.
 */
export async function uninstallCliExternalAgentHostIfPresent(
  loadHostBranch: () => Promise<{ uninstallCliExternalAgentHost: () => void }> = () =>
    import("../runtime/external/host-branch")
): Promise<boolean> {
  const { getInstalledExternalAgentHost } =
    await import("@/lib/ai/agent/external/host/installed-host")
  if (getInstalledExternalAgentHost()?.kind !== "cli") return false
  const { uninstallCliExternalAgentHost } = await loadHostBranch()
  uninstallCliExternalAgentHost()
  return true
}

export interface OperatorBridgeServices {
  workerPool: WorkerRpcPool | null
  workerHandlers: Pick<BridgeClientOptions, "onWorkerAttach" | "onWorkerFrame" | "onWorkerDetach">
  startup: ReturnType<typeof readBrainStartup> | null
  installWorkerRuntime: () => Promise<() => void>
}

/**
 * Prepare bridge-level services that belong only to an operator Host Brain
 * (code search, agent worker pool, and ADR-0260 startup recovery). On a
 * data-only `person-brain`, returns inert defaults without dynamically importing
 * operator-only modules.
 */
export async function prepareOperatorBridgeServices(options: {
  personBrain: boolean
  env: NodeJS.ProcessEnv
  transport: CompanionTransport
  bridgeRef: { current: BridgeClient | null }
  out: OutputSink
}): Promise<OperatorBridgeServices> {
  if (options.personBrain) {
    return {
      workerPool: null,
      workerHandlers: {},
      startup: null,
      installWorkerRuntime: async () => () => undefined,
    }
  }

  const [{ installCodeSearchBackend }, { WorkerRpcPool }] = await Promise.all([
    import("../runtime/code-search-backend"),
    import("@/lib/squads/workers/worker-rpc-pool"),
  ])
  installCodeSearchBackend()

  const workerPool = new WorkerRpcPool({
    sendFrame: (connectionId, _frame, finalize) => {
      const frame = finalize()
      if (frame === undefined) return
      if (!options.bridgeRef.current) throw new Error("brain bridge is not connected")
      options.bridgeRef.current.sendWorkerFrame(connectionId, frame)
    },
    onWorkersChanged: (workers) => {
      void options.transport
        .call("fleet_project_worker_load", {
          loads: workers.map(projectWorkerPlacement),
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err)
          options.out.error(`serve: fleet_project_worker_load failed: ${message}\n`)
        })
    },
  })

  const startup = readBrainStartup(options.env)
  if (startup?.unreadable) {
    options.out.error(
      `serve: the startup decision cannot be read (${startup.unreadable}); holding user plugins and interrupted work\n`
    )
  }

  return {
    workerPool,
    workerHandlers: {
      onWorkerAttach: ({ connectionId, hostRef, manifest }) =>
        workerPool.attach({ connectionId, hostRef, manifest }),
      onWorkerFrame: (connectionId, frame) => workerPool.receive(connectionId, frame),
      onWorkerDetach: ({ connectionId, reason }) => workerPool.detach(connectionId, reason),
    },
    startup,
    installWorkerRuntime: async () =>
      (await import("@/lib/squads/workers/remote-worker-runtime")).installRemoteWorkerRuntime(
        workerPool
      ),
  }
}

export interface BrainRuntimeDependencies {
  resolveMessage: MessageResolver
  backupFilesystem?: HeadlessRuntimeContext["backupFilesystem"]
  accountSync?: NonNullable<HeadlessRuntimeContext["accountSync"]>
  pluginRuntime?: HeadlessRuntimeContext["pluginRuntime"]
}

/**
 * Load profile-scoped runtime dependencies for `bootstrapHeadlessRuntimes`.
 * A `person-brain` runs data-only runtimes with an empty message resolver and
 * no backups, account sync, or plugins.
 */
export async function loadBrainRuntimeDependencies(options: {
  personBrain: boolean
  locale: HeadlessLocale
  cliHome: string
  home: string
  localAccountId: string
  env: NodeJS.ProcessEnv
  person: ReturnType<typeof pinBoundPerson>
  backupInstallationId: string | undefined
  backupFailure: Error | undefined
}): Promise<BrainRuntimeDependencies> {
  if (options.personBrain) {
    return { resolveMessage: createMessageResolver({}) }
  }

  const backupFilesystem = options.backupFailure
    ? createUnavailableBackupFilesystem(options.backupFailure)
    : createNodeBackupFilesystem(options.backupInstallationId)

  const [resolveMessage, accountSync, pluginRuntime] = await Promise.all([
    loadHeadlessRuntimeMessageResolver(options.locale),
    import("../account-sync/headless-sync").then(({ brainAccountSyncHost, brainBackup }) =>
      brainAccountSyncHost({
        cliHome: options.cliHome,
        localAccountId: options.localAccountId,
        env: options.env,
        person: options.person,
        backup: brainBackup({
          filesystem: backupFilesystem,
          fallbackDir: path.join(options.home, "backups"),
        }),
      })
    ),
    import("./plugin-runtime-adapter").then(({ createNodePluginRuntimeAdapter }) =>
      createNodePluginRuntimeAdapter()
    ),
  ])

  return {
    resolveMessage,
    backupFilesystem,
    ...(accountSync ? { accountSync } : {}),
    pluginRuntime,
  }
}

export async function serveCommand(args: ParsedArgs, deps: ServeDeps): Promise<number> {
  const { out } = deps
  const env = deps.env ?? process.env
  const proc = deps.proc ?? process

  // ── Config (canonical env contract; token is env-only, never argv) ────────
  const serverUrl = stringFlag(args, "server-url") ?? env.COGNIA_SERVER_URL
  if (!serverUrl) {
    out.error("serve: missing --server-url / COGNIA_SERVER_URL\n")
    return 2
  }
  const serviceToken = env.COGNIA_SERVICE_TOKEN
  if (!serviceToken) {
    out.error("serve: COGNIA_SERVICE_TOKEN is not set (env-only by design)\n")
    return 2
  }
  const profile = resolveBrainProfile(env)
  if (!profile.ok) {
    out.error(`${profile.error}\n`)
    return 2
  }
  // A member's data partition serves that member's data commands
  // only: no collaboration reader (it would use the Host's CLI session), no
  // agent workers, no account sync, no plugins.
  const personBrain = profile.host === "person-brain"
  initializePersonChat(profile.host, env)
  // Each profile installs its own host: an operator's below, over the control
  // plane, and a member's with its `person-agent` runtime.
  await uninstallCliExternalAgentHostIfPresent()
  const account = resolveLocalAccount(args, env)
  if (!account.ok) {
    out.error(`serve: ${account.error}\n`)
    return 2
  }
  const localAccountId = account.account.id
  const bridgeUrl = env.COGNIA_BRIDGE_URL ?? deriveBridgeUrl(serverUrl)
  const home = resolveServeHome(env, stringFlag(args, "home"))
  let backupInstallationId: string | undefined
  let backupFailure: Error | undefined
  if (!personBrain) {
    try {
      backupInstallationId = await getServeInstallationId(home)
    } catch (cause) {
      backupFailure = new Error(
        `Host backups unavailable: cannot read or create ${path.join(home, "installation-id")}: ${cause instanceof Error ? cause.message : String(cause)}. Restore a valid installation identity and restart the Host.`
      )
      out.error(`serve: ${backupFailure.message}\n`)
    }
  }

  // ── 1. Headless marker + IndexedDB shim ────────────────────────────────────
  ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
  await installFakeIndexedDb()

  // ── 2. Account ─────────────────────────────────────────────────────────────
  await ensureHeadlessAccount(localAccountId, { partitionArtifactKeys: personBrain })
  out.write(
    `serve: account ${localAccountId} unlocked (from ${describeLocalAccountSource(account.account.source)})\n`
  )
  if (personBrain) out.write("serve: person partition profile (data only)\n")

  // ── 3. Durability ──────────────────────────────────────────────────────────
  // A signal during startup must survive until the runtimes can be drained.
  const shutdown = Promise.withResolvers<void>()
  const durability = await startDurability({
    home,
    accountId: localAccountId,
    proc,
    onShutdownRequested: shutdown.resolve,
  })
  out.write(`serve: durability ${durability.backend}\n`)

  // The person this Brain acts for: the account's binding, pinned for the
  // life of the process (`pinBoundPerson`). A member's partition has none: its
  // person comes from the Host's member standing, never the CLI's sign-in.
  const cliHome = resolveHome(env, os.homedir())
  const person = personBrain
    ? () => null
    : pinBoundPerson(accountSignInDir(cliHome, localAccountId), deps.sessionFs)
  if (!personBrain) out.write(`serve: ${actsForLine(cliHome, localAccountId, deps.sessionFs)}\n`)

  // Optional read-only collaboration plane. Credentials are loaded from the
  // account's 0600 Logto session; no bearer token is accepted in env.
  const collabConfig = personBrain ? null : resolveServeCollabConfig(env, cliHome)
  const collabReader = collabConfig
    ? await import("./collab-reader")
        .then(({ startHeadlessCollabReader }) =>
          startHeadlessCollabReader({
            localAccountId,
            cliHome,
            config: collabConfig,
            person,
            env,
          })
        )
        .catch((cause) => {
          out.error(`serve: collaboration reader failed: ${String(cause)}\n`)
          return null
        })
    : null
  if (collabReader?.rebound) {
    out.write(
      `serve: account ${localAccountId} now acts for ${collabReader.rebound.to} ` +
        `(was ${collabReader.rebound.from}); its collaboration read cursors were reset\n`
    )
  }
  if (collabReader?.status === "active") out.write("serve: collaboration reader active\n")
  if (collabReader?.status === "not-signed-in") {
    out.write(
      "serve: collaboration configured; run " +
        `\`cognia-agent logto login --account ${localAccountId}\` as this account's person, ` +
        "then restart, to activate\n"
    )
  }

  // ── 4. Control plane: CompanionTransport with the service token ───────────
  let currentToken = serviceToken
  const configProvider = (): CompanionConfig => ({
    baseUrl: serverUrl,
    serviceToken: currentToken,
    deviceId: `brain-${localAccountId}`,
    serverVersion: "headless",
  })
  const transport = new CompanionTransport({
    configProvider,
    rpcPath: "/internal/_rpc",
    eventsPath: "/internal/events",
  })
  setTransport(transport)
  const uninstallExternalAgentHost = personBrain
    ? () => {}
    : await (await import("./external-agent-host")).installServeExternalAgentHost(transport)
  const { setExtensionHostFileReader } = await import("@/lib/browser/extension-engine")
  setExtensionHostFileReader(async (file) => new Uint8Array(await readFile(file)))

  // ── 5. Data plane: the bridge WS ───────────────────────────────────────────
  const bridgeRef: { current: BridgeClient | null } = { current: null }
  const operatorServices = await prepareOperatorBridgeServices({
    personBrain,
    env,
    transport,
    bridgeRef,
    out,
  })
  const { workerPool, workerHandlers, startup } = operatorServices
  // Bound after the runtimes boot: nothing sweeps before, and the module is large.
  let readStorageRetentionSnapshot: () => RetentionSnapshot | null = () => null
  const queuedWork = createQueuedWorkGauge()
  // Hello advertises runtime-health before bootstrap; publish changes immediately.
  let bootstrapped = false
  let currentRuntimeStatus: HeadlessRuntimeStatus[] = []
  let runtimeStatus: (() => HeadlessRuntimeStatus[]) | null = null
  configurePluginStartupAdmission(startup ? brainStartupAdmission(startup) : undefined)
  // Read once the plugin runtime has loaded its store; nothing is held before.
  let startupPlugins: () => Iterable<HeldPluginSubject> = () => []
  const bridge = new BridgeClient({
    url: bridgeUrl,
    token: currentToken,
    accountId: localAccountId,
    brainVersion: VERSION,
    wsFactory: deps.wsFactory,
    onTokenRefresh: (token) => {
      currentToken = token
    },
    ...workerHandlers,
    rss: () => durability.rss(),
    // Include broker runs, paired external runs, and active/draining scheduled
    // executions so host updates never treat an active Brain as idle.
    activeRuns: () => countActiveBrainRuns(),
    // The operator brain's own history; its store is open once it has booted.
    ...(personBrain ? {} : { queuedWork: () => (bootstrapped ? queuedWork() : undefined) }),
    runtimeHealth: () => ({
      bootstrapped,
      failedRequiredRuntimes: (runtimeStatus?.() ?? currentRuntimeStatus)
        .filter((runtime) => runtime.criticality === "required" && runtime.state === "failed")
        .map((runtime) => runtime.name),
      restartingRequiredRuntimes: (runtimeStatus?.() ?? currentRuntimeStatus)
        .filter((runtime) => runtime.criticality === "required" && runtime.state === "restarting")
        .map((runtime) => runtime.name),
    }),
    ...(startup
      ? { startupHolds: () => startupHoldCounts(startup.decision, startupPlugins()) }
      : {}),
    failedRuntimes: () => {
      const failed = (runtimeStatus?.() ?? currentRuntimeStatus)
        .filter((runtime) => runtime.state === "failed")
        .map((runtime) => runtime.name)
      if (backupFailure) failed.push("backup-scheduler")
      if (
        !personBrain &&
        readStorageRetentionSnapshot()?.results.some(
          (result) =>
            ["failed", "partial", "blocked", "unknown"].includes(result.status) ||
            (result.failed ?? 0) > 0
        )
      )
        failed.push("storage-retention")
      return [...new Set(failed)]
    },
    log: (level, message) => {
      if (level === "error") out.error(`serve: ${message}\n`)
      else out.write(`serve: ${message}\n`)
    },
  })
  bridgeRef.current = bridge
  // Listening before the handshake: the server tells a brain whose work was
  // released before its hello right after that hello.
  const stopBootGate = startup ? await installBrainBootGate(startup.decision, bridge) : () => {}
  // Bound before the first connection as well: `connect` retries for as long as
  // the server is away, and the supervisor may give up on this process first.
  const parent: NodeJS.ReadableStream | undefined =
    !deps.shutdown && env.COGNIA_BRAIN_PARENT_PIPE === "1"
      ? (deps.parentInput ?? process.stdin)
      : undefined
  parent?.once("end", shutdown.resolve)
  parent?.resume()
  let uninstallWorkerRuntime = () => {}
  /** Closes what is open once no runtime runs (any more). */
  const closePlanes = async (): Promise<void> => {
    parent?.off("end", shutdown.resolve)
    parent?.pause()
    // A stopping person brain forgets its partition key base (ADR-0253 §6).
    if (personBrain) clearPartitionArtifactKeyBase()
    collabReader?.stop()
    uninstallExternalAgentHost()
    uninstallWorkerRuntime()
    workerPool?.close()
    bridge.close()
    transport.destroy()
    await durability.dispose()
  }
  let stoppedEarly: boolean
  try {
    stoppedEarly = await Promise.race([
      bridge.connect().then(() => false),
      shutdown.promise.then(() => true),
    ])
  } catch (refusal) {
    await closePlanes()
    throw refusal
  }
  if (stoppedEarly) {
    out.write("serve: stopping before the server answered\n")
    await closePlanes()
    return 0
  }
  uninstallWorkerRuntime = await operatorServices.installWorkerRuntime()
  out.write(`serve: bridge connected (${bridgeUrl})\n`)

  // ── 6. Runtimes ────────────────────────────────────────────────────────────
  await import("@/lib/headless/runtimes")
  const locale: HeadlessLocale = env.COGNIA_LOCALE?.trim().toLowerCase().startsWith("zh")
    ? "zh-CN"
    : "en"
  const runtimeDeps = await loadBrainRuntimeDependencies({
    personBrain,
    locale,
    cliHome,
    home,
    localAccountId,
    env,
    person,
    backupInstallationId,
    backupFailure,
  })
  const runtimes = await bootstrapHeadlessRuntimes(
    {
      host: profile.host,
      localAccountId,
      bridge,
      notifyDbWrite: durability.notifyDbWrite,
      settleRequests: startupRequestGate(bridge),
      ...runtimeDeps,
      ...(collabReader?.runtime ? { collab: collabReader.runtime } : {}),
      log: (level, message) => {
        if (level === "error") out.error(`serve: ${message}\n`)
        else out.write(`serve: ${message}\n`)
      },
    },
    Date.now,
    (statuses) => {
      currentRuntimeStatus = statuses
      bridge.publishRuntimeStatus()
    }
  )
  runtimeStatus = runtimes.status
  if (startup) {
    const { usePluginStore } = await import("@/stores/plugin-runtime")
    startupPlugins = () => Object.values(usePluginStore.getState().plugins)
  }
  // Bind live active-run counters lazily (after Node shims + runtimes
  // boot) so paired external turns and active/draining scheduled runs are never
  // dropped from the Brain's heartbeat `activeRuns` gauge. Skip `getTaskScheduler`
  // on `personBrain` where no operator scheduler singleton should be constructed.
  const [remoteRunMod, schedulerMod, retentionMod] = await Promise.all([
    import("@/lib/ai/agent/external/runtimes/remote/remote-run-service").catch(() => null),
    personBrain
      ? Promise.resolve(null)
      : import("@/lib/scheduler/task-scheduler").catch(() => null),
    personBrain ? Promise.resolve(null) : import("@/lib/storage/retention").catch(() => null),
  ])
  if (retentionMod) readStorageRetentionSnapshot = retentionMod.getStorageRetentionSnapshot
  if (remoteRunMod?.countActiveRemoteExternalRuns) {
    liveRemoteExternalRunCount = remoteRunMod.countActiveRemoteExternalRuns
  }
  if (!personBrain && schedulerMod?.getTaskScheduler) {
    liveSchedulerRunCount = () => schedulerMod.getTaskScheduler().getActiveWorkCount()
  }
  // Reconcile any persisted external-agent revision leases orphaned
  // by a previous hard exit before declaring the Brain bootstrapped; log errors.
  if (!personBrain) {
    await import("@/lib/ai/agent/external/policy/run-admission")
      .then(({ reconcileExternalAgentRunLeases }) => reconcileExternalAgentRunLeases(new Set()))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        out.error(`serve: external-agent lease reconciliation failed: ${message}\n`)
      })
  }
  bootstrapped = true
  bridge.publishRuntimeStatus()
  const uninstallRuntimeControl = await installRuntimeControl(
    bridge,
    runtimes,
    (level, message) => {
      if (level === "error") out.error(`serve: ${message}\n`)
      else out.write(`serve: ${message}\n`)
    }
  )
  out.write(
    `serve: runtimes up (${runtimes.started.join(", ") || "none"})` +
      (runtimes.failed.length
        ? ` — FAILED: ${runtimes.failed.map((f) => f.name).join(", ")}`
        : "") +
      "\n"
  )

  await deps.onStarted?.()

  // ── 7. Block until shutdown, or until the server ends the bridge for good ──
  const refusal = await Promise.race([
    (deps.shutdown ? Promise.race([deps.shutdown, shutdown.promise]) : shutdown.promise).then(
      () => null
    ),
    bridge.ended,
  ])

  out.write("serve: shutting down…\n")
  liveRemoteExternalRunCount = () => 0
  liveSchedulerRunCount = () => 0
  stopBootGate()
  uninstallRuntimeControl()
  await runtimes.stop(runtimeStopBudget(env))
  // After the runtimes, whose last writes need the lease.
  await import("@/lib/companion/desktop-write-source")
    .then(({ stopHostStateAuthority }) => stopHostStateAuthority())
    .catch((err: unknown) => {
      out.error(
        `serve: stopping the Host state service failed: ${err instanceof Error ? err.message : String(err)}\n`
      )
    })
  await closePlanes()
  out.write("serve: stopped\n")
  // Carries the exit code that keeps the supervisor from respawning this brain
  // into the same refusal, as a refused first connection does.
  if (refusal) throw refusal
  return 0
}
