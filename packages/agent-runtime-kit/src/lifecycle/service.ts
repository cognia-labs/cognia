/**
 * The one mutation interface for external-Agent lifecycle.
 *
 * Before this existed, "lifecycle" was whatever each caller happened to do.
 * Settings wrote straight to the Zustand store, so an Agent added there was not
 * registered with the runtime manager until the next app restart, an edit left
 * the manager holding the previous config, and a delete could leave the child
 * process running. The Companion write path did the same thing from a paired
 * device. The manager, meanwhile, had no idea any of it had happened.
 *
 * Everything now routes through {@link ExternalAgentLifecycleService}: Settings,
 * the chat manager, Companion writes, startup rehydration, plugin teardown and
 * the CLI. Direct store mutation is internal persistence only.
 *
 * Changes to one configuration run one after another, and each one leaves the
 * saved configuration and the manager saying the same thing. Connecting is not
 * part of that: it can take minutes, so it happens after the change is done, and
 * a removal or a newer change ends it.
 *
 * Dependencies are injected as ports so the service is testable without a
 * browser, a keyring or a child process — and
 * {@link createDefaultLifecycleDependencies} is exercised by its own test,
 * because an injected-deps module whose default wiring is never run is a module
 * whose production path is untested.
 *
 * @see types/agent/external-agent-lifecycle.ts
 */

import { normalizeAgentModelRoleOverrides } from "@cognia/agent-contracts/external-agent"
import type { KeyringStore } from "./credentials"
import type { RuntimeCatalog } from "./catalog"
import type {
  CreateExternalAgentInput,
  ExternalAgentConfig,
  ExternalAgentConnectionStatus,
  UpdateExternalAgentInput,
} from "@cognia/agent-contracts/external-agent"
import {
  ExternalAgentLifecycleError,
  type ExternalAgentCleanupStage,
  type ExternalAgentCredentialRefs,
  type ExternalAgentCredentialSlot,
  type ExternalAgentLifecycleErrorCode,
  type ExternalAgentLifecycleFields,
  type ExternalAgentLifecycleStatus,
  type ExternalAgentPendingRemoval,
  type ExternalAgentRuntimeCatalogEntry,
  type ExternalAgentRuntimeReceipt,
  type ExternalAgentRuntimeStatus,
  type ExternalAgentUpdateCandidate,
  type ExternalAgentVersionAssessment,
  type UnsandboxedLaunchConsent,
  type UnsandboxedLaunchIdentity,
  assessUnsandboxedConsent,
} from "@cognia/agent-contracts/external-agent-lifecycle"

// Type-only: importing this module for real pulls the registry client, and
// through it proxy-fetch and the settings store, into the boot graph. Startup
// rehydration imports this service, so a static import would make every launch
// pay for a listing most users never open.

import { mergeConfigUpdate, runtimeConfigChanged } from "./config-update"
import { abandonedCredentialSlots, connectionSideOf } from "./connection"
import type { ExternalAgentDuplicateOptions } from "./duplicate-config"
import {
  applyResolvedCredentials,
  clearCredentials,
  extractInlineCredentials,
  mergeSecrets,
  occupiedSlots,
  persistCredentials,
  resolveCredentials,
  scrubInlineCredentials,
  type ExternalAgentSecrets,
  type LifecycleAgentConfig,
} from "./credentials"

// ============================================================================
// Ports
// ============================================================================

/** The persistence face. Implemented by the external-agent Zustand store. */
export interface LifecycleConfigStore {
  getAgent(id: string): LifecycleAgentConfig | undefined
  getAllAgents(): LifecycleAgentConfig[]
  addAgent(input: CreateExternalAgentInput): string
  updateAgent(id: string, updates: UpdateExternalAgentInput): void
  removeAgent(id: string): void
  /** Replace a stored config wholesale. The only way to REMOVE a field. */
  replaceAgentConfig(id: string, config: LifecycleAgentConfig): void
  /** Persist lifecycle-plane fields that are not part of the edit surface. */
  patchLifecycle(id: string, fields: ExternalAgentLifecycleFields): void
  setConnectionStatus(id: string, status: ExternalAgentConnectionStatus): void
  /** Say why the last attempt to connect failed; `null` when it did not. */
  setConnectFailure(id: string, error: unknown): void
  /** Why the latest change did not reach storage, or `null` when it did. */
  writeFailure(): Error | null
  /**
   * Delete a configuration and record its cleanup in one stored write. Throws,
   * with nothing changed, when the write is refused.
   */
  beginRemoval(id: string): void
  settleRemoval(id: string, record: ExternalAgentPendingRemoval | null): void
  getPendingRemovals(): ExternalAgentPendingRemoval[]
}

/** The live-runtime face. Implemented by `ExternalAgentManager`. */
export interface LifecycleRuntimeManager {
  addAgent(config: ExternalAgentConfig, options?: { connect?: boolean }): Promise<unknown>
  removeAgent(id: string): Promise<void>
  connect(id: string): Promise<void>
  disconnect(id: string): Promise<void>
  getAgent(id: string): { sessions: Map<string, unknown>; connectionStatus?: string } | undefined
  closeSession(agentId: string, sessionId: string): Promise<void>
  /** Is a turn running on this agent right now? */
  isAgentBusy(id: string): boolean
  /** Rename the live instance without touching its connection or sessions. */
  updateAgentLabels(
    id: string,
    labels: Pick<ExternalAgentConfig, "name" | "description" | "tags">
  ): void
}

/** Whether a protocol adapter is registered right now (plugins come and go). */
export interface LifecycleAdapterRegistry {
  isProtocolAvailable(protocol: string): boolean
}

/**
 * Install-side operations, which only exist on a host with a filesystem.
 *
 * Absent on the web shell and on any host that cannot own a managed root; every
 * call site treats absence as "this host does not install runtimes", not as an
 * error to swallow.
 */
export interface LifecycleRuntimeHost {
  inspect(runtimeId: string): Promise<{
    assessment: ExternalAgentVersionAssessment
    receipt?: ExternalAgentRuntimeReceipt
  }>
  install(runtimeId: string, version?: string): Promise<ExternalAgentRuntimeReceipt>
  checkForUpdate(runtimeId: string): Promise<ExternalAgentUpdateCandidate | null>
  update(runtimeId: string, toVersion: string): Promise<ExternalAgentRuntimeReceipt>
  rollback(runtimeId: string): Promise<ExternalAgentRuntimeReceipt>
  uninstall(runtimeId: string): Promise<void>
}

/**
 * A configuration's private state root (ADR-0216), on the machine that runs
 * it. Absent on a host that owns none (browser, phone).
 */
export interface LifecycleStateRoots {
  /** Delete one configuration's root; a missing root is not an error. */
  remove(configId: string): Promise<unknown>
}

export interface LifecycleDependencies<TRegistry = unknown> {
  catalog: RuntimeCatalog
  sandboxSupportsPlatform(platform: string): boolean
  /** Only a Host with a real Windows exception launcher may enable consent. */
  allowUnsandboxedWindowsLaunch?: boolean
  duplicateConfig(
    source: ExternalAgentConfig,
    options: ExternalAgentDuplicateOptions | string
  ): CreateExternalAgentInput
  discoverRegistry(
    platformKey: string
  ): Promise<{ result: TRegistry; runtimes: Iterable<ExternalAgentRuntimeCatalogEntry> }>
  store: LifecycleConfigStore
  manager: LifecycleRuntimeManager
  adapters: LifecycleAdapterRegistry
  keyring: KeyringStore
  stateRoots?: LifecycleStateRoots
  /** Move every device, project and thread pick off an agent that is gone. */
  releaseSelections(configId: string): Promise<void>
  runtimeHost?: LifecycleRuntimeHost
  /** Node-style platform id of this host. */
  platform: string
  /** Stable host identifier, so consent never travels between machines. */
  hostId: string
  /** Security-policy revision consent is bound to. */
  policyRevision: number
  now: () => Date
}

// ============================================================================
// Readiness
// ============================================================================

export interface ReadinessVerdict {
  status: ExternalAgentLifecycleStatus
  reasonCode?: ExternalAgentLifecycleErrorCode
  reason?: string
}

const READY: ReadinessVerdict = { status: "ready" }

/**
 * What became of the runtime after a configuration was saved.
 *
 * The configuration is saved in every case. `active`: the runtime matches it
 * (running, waiting for its first turn, or off as asked). `blocked`: it cannot
 * run here, so it was switched off. `connect-failed`: it stays on, and the next
 * turn or Connect tries again. `superseded`: a later change took over.
 */
export type ConfigActivation =
  | { state: "active" }
  | { state: "blocked"; code: ExternalAgentLifecycleErrorCode; reason: string }
  | { state: "connect-failed"; reason: string }
  | { state: "superseded" }

const ACTIVE: ConfigActivation = { state: "active" }
const SUPERSEDED: ConfigActivation = { state: "superseded" }

/** An activation that still has its connection to make. */
interface PendingActivation {
  activation: ConfigActivation
  connect: boolean
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function holdsConnection(instance: { connectionStatus?: string } | undefined): boolean {
  return ["connecting", "connected", "reconnecting"].includes(instance?.connectionStatus ?? "")
}

// ============================================================================
// Service
// ============================================================================

export class ExternalAgentLifecycleService<TRegistry = unknown> {
  /**
   * Registry entries discovered this session.
   *
   * Session-scoped on purpose: a registry listing is a snapshot of a remote
   * document, and persisting it would create a second, staler catalog nobody
   * updates.
   */
  private readonly discoveredRuntimes = new Map<string, ExternalAgentRuntimeCatalogEntry>()

  /** The check each runtime is in the middle of. */
  private readonly inspections = new Map<string, Promise<ExternalAgentRuntimeStatus>>()

  /** The change each configuration is in the middle of. */
  private readonly changes = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: LifecycleDependencies<TRegistry>) {}

  // --------------------------------------------------------------------
  // Configuration
  // --------------------------------------------------------------------

  /**
   * Create a configuration and register it with the runtime immediately.
   *
   * Any inline secret in the input goes to the keyring before the config is
   * persisted, so a plaintext token never reaches the store even transiently.
   *
   * Throws when nothing was created. A configuration that was created but does
   * not run says so in its {@link ConfigActivation}.
   */
  async createConfig(
    input: CreateExternalAgentInput & Partial<ExternalAgentLifecycleFields>
  ): Promise<{ id: string; activation: ConfigActivation }> {
    return this.createWithSecrets(input, {})
  }

  /**
   * {@link createConfig} with secrets that arrive beside the input rather than
   * inline in it. Inline values win for the same slot.
   */
  private async createWithSecrets(
    input: CreateExternalAgentInput & Partial<ExternalAgentLifecycleFields>,
    carried: ExternalAgentSecrets,
    options: { connect?: boolean } = {}
  ): Promise<{ id: string; activation: ConfigActivation }> {
    normalizeAgentModelRoleOverrides(input.modelRoles)
    const secrets = { ...carried, ...extractInlineCredentials(input as ExternalAgentConfig) }
    const sanitized = scrubInlineCredentials(input as ExternalAgentConfig)
    const id = this.deps.store.addAgent(sanitized as CreateExternalAgentInput)

    const { activation, connect } = await this.exclusive(
      id,
      async (): Promise<PendingActivation> => {
        try {
          this.requireStored(id)
          let credentialRefs: ExternalAgentCredentialRefs | undefined
          if (occupiedSlots(secrets).length > 0) {
            credentialRefs = await persistCredentials(id, secrets, this.deps.keyring)
          }

          const persisted = this.deps.store.getAgent(id)
          // Derive the binding rather than requiring every caller to know it. Without
          // one, live sessions are attributed to no runtime and an uninstall's
          // in-use guard can never fire.
          const runtimeBinding =
            input.runtimeBinding ??
            (persisted ? this.deps.catalog.deriveRuntimeBinding(persisted) : undefined)

          this.deps.store.patchLifecycle(id, {
            ...(runtimeBinding ? { runtimeBinding } : {}),
            ...(credentialRefs ? { credentialRefs } : {}),
          })

          const config = this.deps.store.getAgent(id)
          if (!config) return { activation: SUPERSEDED, connect: false }
          if (!config.enabled) {
            this.markVerdict(id, await this.assessReadiness(config))
            return { activation: ACTIVE, connect: false }
          }
          const activation = await this.register(config)
          return {
            activation,
            connect: activation.state === "active" && options.connect !== false,
          }
        } catch (error) {
          // Roll back the partial create so a failed keyring write or registration
          // never leaves an orphaned agent or secrets behind for a retry to duplicate.
          await this.unregister(id).catch(() => undefined)
          await clearCredentials(id, this.deps.keyring).catch(() => undefined)
          this.deps.store.removeAgent(id)
          throw error
        }
      }
    )

    return { id, activation: connect ? await this.activate(id) : activation }
  }

  /**
   * Create a copy of an existing configuration.
   *
   * The copy's credentials are the source's secrets written into the copy's
   * own keyring slots before it registers, so
   * removing either agent never breaks the other. Unsandboxed-launch consent
   * is not copied: it covers one agent. See `externalAgentDuplicateInput` for
   * what else is left behind.
   */
  async duplicateConfig(
    id: string,
    options: ExternalAgentDuplicateOptions | string
  ): Promise<string> {
    const source = this.requireConfig(id)
    // A secret still inline on the source (a config saved before its slot
    // existed, like an OpenCode server password) travels too; the copy input
    // strips it from the config, so this is the only way it reaches the copy.
    const secrets = { ...extractInlineCredentials(source), ...(await this.readSecrets(source)) }
    // Registered (so it is runnable and shows its readiness) but never
    // connected: starting a second process is the user's decision, and an
    // isolated copy has no login of its own yet.
    const copy = await this.createWithSecrets(this.deps.duplicateConfig(source, options), secrets, {
      connect: false,
    })
    return copy.id
  }

  /**
   * Apply an edit, rebuilding the runtime only when the edit changes it.
   *
   * What it changes is decided by comparing the configuration before and after,
   * never by which fields the edit carries. A change of launch or connection
   * needs a new instance, which ends the sessions of the old one, so it is
   * refused while a turn is running; a rename is applied to the live instance.
   *
   * The save is settled before the runtime is touched. If this device cannot
   * store it, or the old process will not stop, everything is put back and the
   * call throws. Once saved, the answer says what became of the runtime.
   */
  async updateConfig(
    id: string,
    updates: UpdateExternalAgentInput &
      Partial<ExternalAgentLifecycleFields> & {
        /** Credential slots to clear atomically alongside this edit. */
        clearCredentialSlots?: readonly ExternalAgentCredentialSlot[]
      }
  ): Promise<ConfigActivation> {
    const { activation, connect } = await this.exclusive(id, () => this.applyUpdate(id, updates))
    return connect ? this.activate(id) : activation
  }

  private async applyUpdate(
    id: string,
    updates: Parameters<ExternalAgentLifecycleService<TRegistry>["updateConfig"]>[1]
  ): Promise<PendingActivation> {
    const before = this.requireConfig(id)
    const { clearCredentialSlots, ...rawUpdates } = updates
    const secrets = extractInlineCredentials(rawUpdates as ExternalAgentConfig)
    const sanitized = scrubInlineCredentials(
      rawUpdates as ExternalAgentConfig
    ) as UpdateExternalAgentInput
    const planned = mergeConfigUpdate(before, sanitized)

    const clearSlots = [
      ...(clearCredentialSlots ?? []),
      ...abandonedCredentialSlots(before, planned).filter((slot) => before.credentialRefs?.[slot]),
    ].filter((slot) => secrets[slot] === undefined)
    const hasSecretChange = occupiedSlots(secrets).length > 0 || clearSlots.length > 0
    const rebuild = runtimeConfigChanged(before, planned) || hasSecretChange
    if (rebuild && planned.enabled && this.deps.manager.isAgentBusy(id)) {
      throw new ExternalAgentLifecycleError(
        "active_sessions",
        `agent ${id} is running a turn that this change would end`,
        { agentId: id }
      )
    }

    // Persist secret updates/removals BEFORE disrupting the store or the live
    // running instance so a keyring failure leaves everything untouched.
    // Read existing slots leniently so a user can repair or clear a slot whose
    // OS keyring entry went missing (`credential_missing`) without being locked out.
    let previousSecrets: ExternalAgentSecrets | undefined
    let nextRefs: ExternalAgentCredentialRefs | undefined
    if (hasSecretChange) {
      previousSecrets = await this.readSecretsLenient(before)
      const merged = mergeSecrets(previousSecrets, secrets)
      for (const slot of clearSlots) delete merged[slot]
      try {
        nextRefs = await persistCredentials(id, merged, this.deps.keyring)
      } catch (error) {
        await persistCredentials(id, previousSecrets, this.deps.keyring).catch(() => undefined)
        throw error
      }
    }

    const wasRegistered = Boolean(this.deps.manager.getAgent(id))
    const wasConnected = holdsConnection(this.deps.manager.getAgent(id))
    try {
      this.deps.store.updateAgent(id, sanitized)
      const runtimeBinding =
        rawUpdates.runtimeBinding ??
        // Another protocol, or the other side of the same one, is another
        // runtime: its version, its sandbox rule and its sessions are not these.
        (before.protocol !== planned.protocol ||
        connectionSideOf(before) !== connectionSideOf(planned)
          ? this.deps.catalog.deriveRuntimeBinding(planned)
          : before.runtimeBinding)
      this.deps.store.patchLifecycle(id, {
        runtimeBinding,
        ...(nextRefs !== undefined ? { credentialRefs: nextRefs } : {}),
      })
      this.requireStored(id)

      const after = this.deps.store.getAgent(id)
      if (!after) return { activation: SUPERSEDED, connect: false }

      if (!after.enabled) {
        await this.unregister(id)
        this.markVerdict(
          id,
          rawUpdates.enabled === false ? READY : await this.assessReadiness(after)
        )
        return { activation: ACTIVE, connect: false }
      }

      if (rebuild || !before.enabled || !wasRegistered) {
        await this.unregister(id)
        // Only reconnect if the agent was previously connected (EXT04): editing
        // a disconnected agent's configuration must NEVER eagerly launch a bare
        // unplaced process.
        const activation = await this.register(after)
        return { activation, connect: wasConnected && activation.state === "active" }
      }

      const { name, description, tags } = after
      this.deps.manager.updateAgentLabels(id, { name, description, tags })
      this.markVerdict(id, await this.assessReadiness(after))
      return { activation: ACTIVE, connect: false }
    } catch (error) {
      // Roll back store via wholesale replacement (not merge-only `updateAgent`,
      // which cannot drop newly-added optional fields or nested keys), plus
      // keyring and live instance so a failed edit leaves zero partial state.
      this.deps.store.replaceAgentConfig(id, before)
      if (hasSecretChange && previousSecrets !== undefined) {
        await persistCredentials(id, previousSecrets, this.deps.keyring).catch(() => undefined)
      }
      if (wasRegistered && before.enabled && !this.deps.manager.getAgent(id)) {
        const restored = await this.register(before)
        if (restored.state === "active" && wasConnected) void this.activate(id)
      }
      throw error
    }
  }

  /**
   * Remove a configuration.
   *
   * The deletion is stored first, together with the cleanup it leaves, so none
   * of that cleanup can start for a configuration a restart would bring back.
   * From then on nothing here throws: a stage that fails stays recorded, is
   * returned to the caller, and is tried again on the next start or on request.
   *
   * @returns what is still to be cleaned up, or `null` when nothing is left.
   */
  async removeConfig(id: string): Promise<ExternalAgentPendingRemoval | null> {
    this.deps.store.beginRemoval(id)
    // Not queued behind a change or a restore that is still registering this
    // agent: ending that registration is what lets it finish.
    const stopped = this.stopRuntime(id)
    stopped.catch(() => undefined)
    return this.exclusive(id, () => this.finishRemoval(id, stopped))
  }

  /** Try the cleanup a deleted configuration still needs once more. */
  async retryRemoval(id: string): Promise<ExternalAgentPendingRemoval | null> {
    return this.exclusive(id, () => this.finishRemoval(id))
  }

  /** Continue every cleanup an earlier session left unfinished. */
  async resumeRemovals(): Promise<void> {
    for (const { configId } of this.deps.store.getPendingRemovals()) {
      await this.retryRemoval(configId)
    }
  }

  private pendingRemoval(id: string): ExternalAgentPendingRemoval | undefined {
    return this.deps.store.getPendingRemovals().find((record) => record.configId === id)
  }

  private async finishRemoval(
    id: string,
    stopped?: Promise<void>
  ): Promise<ExternalAgentPendingRemoval | null> {
    const record = this.pendingRemoval(id)
    if (!record) return null

    const remaining: ExternalAgentCleanupStage[] = []
    const failures: ExternalAgentPendingRemoval["failures"] = {}
    for (const stage of record.remaining) {
      // An import or a restored backup can bring the same id back meanwhile.
      // What is left would now delete the restored agent's secrets and folder.
      if (this.deps.store.getAgent(id)) {
        this.deps.store.settleRemoval(id, null)
        return null
      }
      if (remaining.includes("runtime")) {
        remaining.push(stage)
        continue
      }
      try {
        await this.cleanUp(id, stage, stopped)
      } catch (error) {
        remaining.push(stage)
        failures[stage] = messageOf(error)
      }
    }

    const left = remaining.length > 0 ? { ...record, remaining, failures } : null
    this.deps.store.settleRemoval(id, left)
    return left
  }

  private async cleanUp(
    id: string,
    stage: ExternalAgentCleanupStage,
    stopped?: Promise<void>
  ): Promise<void> {
    switch (stage) {
      case "runtime":
        await (stopped ?? this.stopRuntime(id))
        // Registered by a change that was under way when the removal began.
        if (this.deps.manager.getAgent(id)) await this.stopRuntime(id)
        return
      case "credentials":
        return clearCredentials(id, this.deps.keyring)
      case "state-root":
        // Its login, CLI settings and history. Attempted for a shared
        // configuration too: one switched from isolated to shared still owns the
        // root it used before.
        await this.deps.stateRoots?.remove(id)
        return
      case "selections":
        return this.deps.releaseSelections(id)
    }
  }

  // --------------------------------------------------------------------
  // Connection
  // --------------------------------------------------------------------

  /** Connect an Agent, refusing first if it is not in a state that can run. */
  async connect(id: string): Promise<void> {
    await this.exclusive(id, async () => {
      const config = this.requireConfig(id)
      const verdict = await this.assessReadiness(config)
      if (verdict.status !== "ready") {
        this.markVerdict(id, verdict)
        throw new ExternalAgentLifecycleError(
          verdict.reasonCode ?? "runtime_missing",
          verdict.reason ?? `agent ${id} is not ready to connect`,
          { agentId: id }
        )
      }
      if (!config.enabled) throw new Error(`agent ${id} is disabled`)
      if (!this.deps.manager.getAgent(id)) {
        await this.deps.manager.addAgent(config, { connect: false })
      }
      this.markVerdict(id, READY)
    })
    await this.deps.manager.connect(id)
  }

  /** Not queued behind other work on the Agent: it also stops a connect that hangs. */
  async disconnect(id: string): Promise<void> {
    await this.deps.manager.disconnect(id)
  }

  /**
   * Put a saved configuration back into the manager after a start, or after the
   * plugin that provides its protocol came back. Nothing is connected.
   *
   * A configuration that is switched off is not registered: it has nothing to
   * run, and enabling it registers it then. One that is not ready is not
   * registered either and says why, but keeps its switch: the reason can be the
   * start itself (a plugin that has not loaded, a keyring that is still locked),
   * and a switch turned off here would stay off when that has passed.
   *
   * @returns the verdict, or `undefined` for one that is off or gone.
   */
  async restore(id: string): Promise<ReadinessVerdict | undefined> {
    return this.exclusive(id, async () => {
      this.bindRuntime(id)
      const config = this.deps.store.getAgent(id)
      if (!config?.enabled) return undefined
      if (this.deps.manager.getAgent(id)) return READY
      const verdict = await this.assessReadiness(config)
      this.markVerdict(id, verdict)
      if (verdict.status !== "ready") return verdict
      // Its removal was asked for while it was being judged.
      if (!this.deps.store.getAgent(id)) return undefined
      try {
        await this.deps.manager.addAgent(config, { connect: false })
      } catch (error) {
        if (!this.deps.store.getAgent(id)) return undefined
        // A turn that needed this agent registered it first.
        if (messageOf(error).includes("Agent already exists")) return READY
        throw error
      }
      return READY
    })
  }

  /**
   * Give a saved Agent a runtime binding when it has none.
   *
   * A config saved before the catalog existed has none, and a config the
   * catalog cannot match unambiguously keeps none — an incorrect binding would
   * attribute an Agent's sessions to the wrong runtime and let an uninstall
   * proceed while something was still using it. An existing binding is never
   * overwritten: the user or an install may have pinned a specific one.
   */
  private bindRuntime(id: string): void {
    const config = this.deps.store.getAgent(id)
    if (!config || config.runtimeBinding) return
    const runtimeBinding = this.deps.catalog.deriveRuntimeBinding(config)
    if (runtimeBinding) this.deps.store.patchLifecycle(id, { runtimeBinding })
  }

  // --------------------------------------------------------------------
  // Credentials
  // --------------------------------------------------------------------

  /**
   * Read existing slots best-effort for credential edits/clears: a slot whose
   * OS keyring entry vanished (`credential_missing`) is skipped so the user can
   * replace or clear it instead of being locked out; genuine keyring I/O errors
   * still throw.
   */
  private async readSecretsLenient(config: LifecycleAgentConfig): Promise<ExternalAgentSecrets> {
    const refs = config.credentialRefs
    if (!refs) return {}
    const secrets: ExternalAgentSecrets = {}
    for (const slot of Object.keys(refs) as ExternalAgentCredentialSlot[]) {
      const keyId = refs[slot]
      if (!keyId) continue
      try {
        Object.assign(secrets, await resolveCredentials({ [slot]: keyId }, this.deps.keyring))
      } catch (error) {
        if (error instanceof ExternalAgentLifecycleError && error.code === "credential_missing") {
          continue
        }
        throw error
      }
    }
    return secrets
  }

  /** Resolve an Agent's secrets for one launch. Never persisted or logged. */
  async readSecrets(config: LifecycleAgentConfig): Promise<ExternalAgentSecrets> {
    return resolveCredentials(config.credentialRefs, this.deps.keyring)
  }

  // --------------------------------------------------------------------
  // Windows unsandboxed consent
  // --------------------------------------------------------------------

  /**
   * Record a Windows desktop user's consent to run one Agent unsandboxed.
   *
   * Refuses outright on macOS and Linux: their sandbox is mandatory and there is
   * no path — consent or otherwise — that relaxes it. Refuses on Windows too
   * unless the catalog marks this specific runtime eligible.
   */
  /**
   * Record the user's approval to launch this Agent outside the sandbox.
   *
   * The identity is derived here rather than supplied by the caller. A UI that
   * assembled its own would be describing what it *displayed*, and the check
   * that later re-reads it describes what would *run* — the two drifting apart
   * is how an approval ends up covering a command nobody agreed to. Both sides
   * now go through {@link launchIdentity}.
   */
  async grantUnsandboxedWindowsConsent(id: string): Promise<UnsandboxedLaunchConsent> {
    if (
      !this.deps.allowUnsandboxedWindowsLaunch ||
      this.deps.catalog.normalizePlatform(this.deps.platform) !== "win32"
    ) {
      throw new ExternalAgentLifecycleError(
        "platform_unsupported",
        "this Host does not support the Windows launch exception",
        { platform: this.deps.platform }
      )
    }

    const config = this.requireConfig(id)
    const identity = this.launchIdentity(config)
    if (!identity) {
      throw new ExternalAgentLifecycleError(
        "runtime_missing",
        `agent ${id} is not bound to a catalogued runtime, so there is nothing to approve`,
        { agentId: id }
      )
    }

    const entry = this.deps.catalog.findRuntimeById(identity.runtimeId)
    if (!entry || !this.deps.catalog.isWindowsExceptionEligible(entry, this.deps.platform)) {
      throw new ExternalAgentLifecycleError(
        "platform_unsupported",
        `runtime ${identity.runtimeId} is not eligible for the Windows sandbox exception`,
        { runtimeId: identity.runtimeId }
      )
    }

    const consent: UnsandboxedLaunchConsent = {
      ...identity,
      confirmedAt: this.deps.now().toISOString(),
    }
    this.deps.store.patchLifecycle(id, { unsandboxedConsent: consent })
    this.markVerdict(id, await this.assessReadiness({ ...config, unsandboxedConsent: consent }))
    return consent
  }

  async revokeConsent(id: string): Promise<void> {
    this.deps.store.patchLifecycle(id, { unsandboxedConsent: undefined })
    const config = this.deps.store.getAgent(id)
    if (config?.enabled && this.deps.manager.getAgent(id)) {
      await this.unregister(id)
      this.deps.store.updateAgent(id, { enabled: false })
    }
    if (config) this.markVerdict(id, await this.assessReadiness(config))
  }

  // --------------------------------------------------------------------
  // Runtime operations
  // --------------------------------------------------------------------

  /** Live sessions for one Agent, from the manager rather than a guess. */
  activeSessionCount(id: string): number {
    return this.deps.manager.getAgent(id)?.sessions.size ?? 0
  }

  /**
   * How many live sessions exist across every Agent bound to this runtime.
   *
   * This is what a runtime uninstall must consult. The DSH removal command took
   * a session count from its caller, and the only production caller passed a
   * literal zero — so the guard could never fire.
   */
  activeSessionsForRuntime(runtimeId: string): number {
    return this.configsReferencing(runtimeId).reduce(
      (total, config) => total + this.activeSessionCount(config.id),
      0
    )
  }

  /** Agent configurations bound to this runtime. */
  configsReferencing(runtimeId: string): LifecycleAgentConfig[] {
    return this.deps.store
      .getAllAgents()
      .filter((config) => config.runtimeBinding?.runtimeId === runtimeId)
  }

  /**
   * List the ACP Registry, classified into what Cognia can install and what it
   * can only point the user at.
   *
   * The Runtimes page lists these for reading and for configuring a matching
   * preset. It offers no install: {@link installRuntime} refuses on every host
   * that has no provider tools, which is all of them today.
   *
   * Discovered runtimes are remembered for this session so
   * {@link installRuntime} can resolve one; they are NOT written to the shipped
   * catalog, and a discovered id can never shadow a runtime the repo governs.
   */
  async discoverRegistryRuntimes(platformKey: string): Promise<TRegistry> {
    const { result, runtimes } = await this.deps.discoverRegistry(platformKey)
    for (const entry of runtimes) this.discoveredRuntimes.set(entry.runtimeId, entry)
    return result
  }

  /** Runtimes discovered this session, for a runtime host to resolve. */
  discoveredRuntimeEntries(): Iterable<ExternalAgentRuntimeCatalogEntry> {
    return this.discoveredRuntimes.values()
  }

  /** What is installed for one runtime. A check already running is shared. */
  inspectRuntime(runtimeId: string): Promise<ExternalAgentRuntimeStatus> {
    const running = this.inspections.get(runtimeId)
    if (running) return running
    const inspection = this.readRuntimeStatus(runtimeId).finally(() =>
      this.inspections.delete(runtimeId)
    )
    this.inspections.set(runtimeId, inspection)
    return inspection
  }

  private async readRuntimeStatus(runtimeId: string): Promise<ExternalAgentRuntimeStatus> {
    // The shipped catalog wins, so a discovered entry can never shadow a
    // runtime whose policy the repo actually governs.
    const entry =
      this.deps.catalog.findRuntimeById(runtimeId) ?? this.discoveredRuntimes.get(runtimeId)
    if (!entry) {
      throw new ExternalAgentLifecycleError("runtime_missing", `unknown runtime: ${runtimeId}`, {
        runtimeId,
      })
    }

    const host = this.requireRuntimeHost()
    const { assessment, receipt } = await host.inspect(runtimeId)
    const configs = this.configsReferencing(runtimeId)
    // The probe runs the catalog's command, not every custom launch sharing its
    // preset: an npx runner must never carry the installed binary's identity.
    const otherProgram = configs.filter((config) => {
      const command = config.process?.command
      return (
        entry.ownership === "system" &&
        command &&
        command !== entry.systemCommand &&
        command !== assessment.executablePath
      )
    })
    this.recordProbe(
      configs.filter((config) => !otherProgram.includes(config)),
      assessment
    )

    return {
      runtimeId,
      ownership: entry.ownership,
      receipt,
      assessment,
      referencedBy: configs.map((config) => config.id),
      otherProgram: otherProgram.map((config) => config.id),
      activeSessionCount: this.activeSessionsForRuntime(runtimeId),
    }
  }

  async installRuntime(runtimeId: string, version?: string): Promise<ExternalAgentRuntimeReceipt> {
    return this.requireRuntimeHost().install(runtimeId, version)
  }

  async checkForUpdate(runtimeId: string): Promise<ExternalAgentUpdateCandidate | null> {
    return this.requireRuntimeHost().checkForUpdate(runtimeId)
  }

  async updateRuntime(runtimeId: string, toVersion: string): Promise<ExternalAgentRuntimeReceipt> {
    return this.requireRuntimeHost().update(runtimeId, toVersion)
  }

  async rollbackRuntime(runtimeId: string): Promise<ExternalAgentRuntimeReceipt> {
    return this.requireRuntimeHost().rollback(runtimeId)
  }

  /**
   * Uninstall a managed runtime.
   *
   * Removing a configuration and uninstalling a runtime are separate
   * operations, and this one refuses while anything still depends on it: live
   * sessions first, then any configuration that still names it. Only
   * Cognia-owned managed roots are ever removed — a `system` runtime belongs to
   * the user's package manager and is never deleted.
   */
  async uninstallRuntime(runtimeId: string): Promise<void> {
    const entry = this.deps.catalog.findRuntimeById(runtimeId)
    if (!entry) {
      throw new ExternalAgentLifecycleError("runtime_missing", `unknown runtime: ${runtimeId}`, {
        runtimeId,
      })
    }

    if (entry.ownership !== "managed") {
      throw new ExternalAgentLifecycleError(
        "runtime_referenced",
        `${runtimeId} is not Cognia-managed; Cognia never removes a runtime it did not install`,
        { runtimeId, ownership: entry.ownership }
      )
    }

    const sessions = this.activeSessionsForRuntime(runtimeId)
    if (sessions > 0) {
      throw new ExternalAgentLifecycleError(
        "active_sessions",
        `${runtimeId} still has ${sessions} live session(s)`,
        { runtimeId, sessions }
      )
    }

    const referencing = this.configsReferencing(runtimeId)
    if (referencing.length > 0) {
      throw new ExternalAgentLifecycleError(
        "runtime_referenced",
        `${referencing.length} configuration(s) still reference ${runtimeId}`,
        { runtimeId, configs: referencing.length }
      )
    }

    await this.requireRuntimeHost().uninstall(runtimeId)
  }

  // --------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------

  private requireRuntimeHost(): LifecycleRuntimeHost {
    if (!this.deps.runtimeHost) {
      throw new ExternalAgentLifecycleError(
        "platform_unsupported",
        "this host cannot install or remove external-agent runtimes"
      )
    }
    return this.deps.runtimeHost
  }

  /** Run one change to a configuration after the ones already under way. */
  private exclusive<T>(id: string, change: () => Promise<T>): Promise<T> {
    const previous = this.changes.get(id) ?? Promise.resolve()
    const next = previous.then(change, change)
    this.changes.set(id, next)
    const settle = () => {
      if (this.changes.get(id) === next) this.changes.delete(id)
    }
    next.then(settle, settle)
    return next
  }

  /** Throw when the change just made to the store did not reach storage. */
  private requireStored(id: string): void {
    const refused = this.deps.store.writeFailure()
    if (!refused) return
    throw new ExternalAgentLifecycleError("storage_failed", refused.message, { agentId: id })
  }

  /** Register with the manager, recording a structured reason on failure. */
  private async register(config: LifecycleAgentConfig): Promise<ConfigActivation> {
    const { id } = config
    const verdict = await this.assessReadiness(config)
    if (verdict.status !== "ready") {
      return this.block(id, verdict.reasonCode ?? "runtime_missing", verdict)
    }

    try {
      const secrets = await this.readSecrets(config)
      await this.deps.manager.addAgent(applyResolvedCredentials(config, secrets), {
        connect: false,
      })
    } catch (error) {
      // A removal ends the registration it finds under way; that is no failure.
      if (!this.deps.store.getAgent(id)) return SUPERSEDED
      const code = error instanceof ExternalAgentLifecycleError ? error.code : "adapter_unavailable"
      this.deps.store.setConnectionStatus(id, "error")
      return this.block(id, code, { status: "blocked", reason: messageOf(error) })
    }
    this.markVerdict(id, READY)
    return ACTIVE
  }

  /** Switch off a configuration that cannot run, saying why. */
  private block(
    id: string,
    code: ExternalAgentLifecycleErrorCode,
    verdict: ReadinessVerdict
  ): ConfigActivation {
    this.markVerdict(id, { ...verdict, reasonCode: code })
    this.deps.store.updateAgent(id, { enabled: false })
    return { state: "blocked", code, reason: verdict.reason ?? code }
  }

  /**
   * Connect what was just registered.
   *
   * A failure does not undo the registration or switch the agent off: the store,
   * the manager and a restart then all say "on, not connected", and the next
   * turn connects again by itself.
   */
  private async activate(id: string): Promise<ConfigActivation> {
    const registered = this.deps.manager.getAgent(id)
    if (!registered) return SUPERSEDED
    this.deps.store.setConnectFailure(id, null)
    try {
      await this.deps.manager.connect(id)
      return ACTIVE
    } catch (error) {
      if (this.deps.manager.getAgent(id) !== registered) return SUPERSEDED
      this.deps.store.setConnectionStatus(id, "error")
      this.deps.store.setConnectFailure(id, error)
      return { state: "connect-failed", reason: messageOf(error) }
    }
  }

  /**
   * Drop the manager's state for one Agent, killing its child process.
   *
   * Asked for even when no instance is visible: a registration that is still
   * preparing has none yet, and this is what cancels it.
   */
  private async unregister(id: string): Promise<void> {
    const registered = Boolean(this.deps.manager.getAgent(id))
    await this.deps.manager.removeAgent(id)
    if (registered) this.deps.store.setConnectionStatus(id, "disconnected")
  }

  /** End the live sessions, then the process under them. */
  private async stopRuntime(id: string): Promise<void> {
    for (const sessionId of [...(this.deps.manager.getAgent(id)?.sessions.keys() ?? [])]) {
      try {
        await this.deps.manager.closeSession(id, sessionId)
      } catch {
        // A session that will not close cleanly must not block the removal;
        // `removeAgent` kills the process underneath it regardless.
      }
    }
    await this.deps.manager.removeAgent(id)
  }

  /**
   * Write what the probe just learned onto the Agents it applies to.
   *
   * Without this the binding never carries an executable digest or a version,
   * and the unsandboxed-consent check has nothing current to compare an
   * approval against — `executable-changed` and `version-changed` stay
   * unreachable no matter how many times the binary is swapped.
   *
   * `patchLifecycle` no-ops when nothing changed, so re-checking an unchanged
   * runtime does not churn the store.
   */
  private recordProbe(
    configs: readonly LifecycleAgentConfig[],
    assessment: ExternalAgentVersionAssessment
  ): void {
    // A check that could not be made leaves the last known version in place.
    if (assessment.verdict === "not-checked") return
    for (const config of configs) {
      if (!config.runtimeBinding) continue
      this.deps.store.patchLifecycle(config.id, {
        runtimeBinding: {
          ...config.runtimeBinding,
          resolvedExecutablePath: assessment.executablePath,
          pinnedVersion: assessment.detectedVersion,
          executableDigest: assessment.executableDigest,
        },
      })
    }
  }

  /** The saved config, or a typed error naming the id that is not there. */
  private requireConfig(id: string): LifecycleAgentConfig {
    const config = this.deps.store.getAgent(id)
    if (!config) {
      throw new ExternalAgentLifecycleError("runtime_missing", `unknown agent: ${id}`, { id })
    }
    return config
  }

  private markVerdict(id: string, verdict: ReadinessVerdict): void {
    this.deps.store.patchLifecycle(id, {
      lifecycleStatus: verdict.status,
      lifecycleReasonCode: verdict.reasonCode,
      lifecycleReason: verdict.reason,
    })
  }

  /**
   * Can this configuration honestly be started right now?
   *
   * Checked in order of how fundamental the obstacle is: platform, then
   * adapter, then consent, then credentials. The first failure wins, so the
   * message names the thing the user has to fix first.
   */
  async assessReadiness(config: LifecycleAgentConfig): Promise<ReadinessVerdict> {
    const platformVerdict = this.assessPlatform(config)
    if (platformVerdict) return platformVerdict

    if (!this.deps.adapters.isProtocolAvailable(config.protocol)) {
      return {
        status: "blocked",
        reasonCode: "adapter_unavailable",
        reason: `no protocol adapter is registered for "${config.protocol}"`,
      }
    }

    const consentVerdict = this.assessConsent(config)
    if (consentVerdict) return consentVerdict

    try {
      await this.readSecrets(config)
    } catch (error) {
      if (error instanceof ExternalAgentLifecycleError) {
        return {
          status: "needs-credentials",
          reasonCode: error.code,
          reason: error.message,
        }
      }
      throw error
    }

    return READY
  }

  private assessPlatform(config: LifecycleAgentConfig): ReadinessVerdict | undefined {
    // A remote Agent spawns nothing locally, so no sandbox question arises.
    const binding = config.runtimeBinding
    const entry = binding ? this.deps.catalog.findRuntimeById(binding.runtimeId) : undefined
    if (entry?.ownership === "remote") return undefined
    if (config.transport !== "stdio" && !entry) return undefined

    if (entry && !this.deps.catalog.runtimeSupportsPlatform(entry, this.deps.platform)) {
      return {
        status: "blocked",
        reasonCode: "platform_unsupported",
        reason: `${entry.runtimeId} does not support ${this.deps.platform}`,
      }
    }

    if (this.deps.sandboxSupportsPlatform(this.deps.platform)) return undefined

    if (
      !this.deps.allowUnsandboxedWindowsLaunch ||
      this.deps.catalog.normalizePlatform(this.deps.platform) !== "win32"
    ) {
      return {
        status: "blocked",
        reasonCode: "platform_unsupported",
        reason: `${this.deps.platform} cannot run a sandboxed external agent`,
      }
    }

    if (!entry || !this.deps.catalog.isWindowsExceptionEligible(entry, this.deps.platform)) {
      return {
        status: "blocked",
        reasonCode: "platform_unsupported",
        reason: "this runtime is not eligible for the Windows sandbox exception",
      }
    }

    return undefined
  }

  /**
   * What this Agent would launch, as the consent record describes it.
   *
   * One implementation for both sides of the check. Every field comes from the
   * saved config and its runtime binding — never from the consent being
   * checked. The digest used to be read out of `config.unsandboxedConsent`,
   * which meant the executable comparison was a value against itself: the
   * `executable-changed` and `version-changed` invalidations could not fire,
   * and a swapped binary kept an old approval. The binding carries both now,
   * written by {@link inspectRuntime}.
   */
  launchIdentity(config: LifecycleAgentConfig): UnsandboxedLaunchIdentity | undefined {
    const binding = config.runtimeBinding
    const entry = binding ? this.deps.catalog.findRuntimeById(binding.runtimeId) : undefined
    if (!entry || !binding) return undefined

    const launch = {
      command: config.process?.command ?? entry.systemCommand ?? "",
      args: config.process?.args ?? entry.launchArgs ?? [],
    }
    return {
      agentId: config.id,
      runtimeId: entry.runtimeId,
      executablePath: binding.resolvedExecutablePath ?? launch.command,
      executableDigest: binding.executableDigest ?? "",
      runtimeVersion: binding.pinnedVersion ?? "",
      commandDigest: this.deps.catalog.canonicalLaunchCommandString(launch),
      policyRevision: this.deps.policyRevision,
      hostId: this.deps.hostId,
      provider: binding.provider,
    }
  }

  private assessConsent(config: LifecycleAgentConfig): ReadinessVerdict | undefined {
    if (
      !this.deps.allowUnsandboxedWindowsLaunch ||
      config.transport !== "stdio" ||
      this.deps.sandboxSupportsPlatform(this.deps.platform)
    )
      return undefined

    const identity = this.launchIdentity(config)
    if (!identity) return undefined

    const { valid, reasons } = assessUnsandboxedConsent(config.unsandboxedConsent, identity)
    if (valid) return undefined

    return {
      status: "needs-consent",
      reasonCode: "consent_required",
      reason:
        reasons.length > 0
          ? `unsandboxed launch consent is no longer valid: ${reasons.join(", ")}`
          : "unsandboxed launch requires explicit per-agent consent",
    }
  }
}
