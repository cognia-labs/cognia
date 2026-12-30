/**
 * Pi native RPC adapter (`pi --mode rpc`) — ADR-0119.
 *
 * Replaced the community `pi-acp` bridge (since removed) with a direct client for Pi's own
 * protocol, so thinking levels, the steering/follow-up queues, the compaction
 * lifecycle, session forks and usage detail survive instead of being flattened
 * onto ACP's smaller vocabulary.
 *
 * Structural choices worth knowing before editing:
 *
 * - **Host access goes through ports** (ADR-0217): the process plane
 *   (`AgentProcessHost`), the Pi-specific questions only a host can answer
 *   (`PiHostServices`), the outbound gate, the approval policy and the
 *   approval-list matcher all arrive through the constructor, so the same
 *   adapter runs on desktop, headless and the CLI, and tests need no Tauri.
 * - **One Pi process per Cognia session.** Pi *can* switch sessions inside one
 *   process, but sharing a process would interleave two conversations' events
 *   and permission answers on one stream. Isolation is worth the memory.
 * - **Framing is raw.** The shared line-framing host splits on U+2028, which
 *   corrupts valid Pi frames, so this adapter opts into `framing: "raw"` and
 *   frames the bytes itself (see `pi-rpc-peer.ts`).
 */

import { isIsolatedLaunch } from "@cognia/agent-contracts/engine-launch-profile"
import { defineAdapterExtension } from "@cognia/agent-contracts/adapter-extension"
import { withPiSubagentExtensions } from "./subagent-models"
import type {
  ExternalAgentCompactionCapability,
  ExternalAgentCompactionOptions,
  ExternalAgentSessionInput,
  ExternalAgentSessionInputMode,
  ExternalAgentSessionInputAcceptance,
  ExternalAgentSessionInputQueue,
  ExternalAgentSessionQueuePolicy,
  ExternalAgentSessionRuntimeControls,
  ExternalAgentSessionRuntimeState,
  ExternalAgentSessionEntry,
  ExternalAgentSessionTreeNode,
  ExternalAgentSessionOperationCapabilities,
  ExternalAgentSessionShellOptions,
  ExternalAgentSessionShellResult,
  ExternalAgentSessionShellAbortResult,
} from "@cognia/agent-contracts/session-operations"
import type {
  AcpConfigOption,
  AcpAvailableCommand,
  ExternalAgentUiState,
  AcpElicitationResponse,
  AcpPermissionResponse,
  AcpSessionModelState,
  ExternalAgentConfig,
  ExternalAgentEvent,
  ExternalAgentExecutionOptions,
  ExternalAgentMessage,
  ExternalAgentSession,
  ExternalAgentTokenUsage,
} from "@cognia/agent-contracts/external-agent"
import {
  catalogModelCapabilities,
  assertNativeToolDeniesExpressible,
} from "@cognia/agent-contracts/external-agent"

import {
  createExternalAgentUiState,
  reduceExternalAgentUiState,
} from "@cognia/agent-runtime-kit/extension-ui-state"

import {
  buildPiAuthCheckArgs,
  classifyPiAuthProbe,
  parsePiModelProviders,
  type PiAuthVerdict,
  type PiProviderListing,
} from "./auth"
import { parsePiModelListing, type PiModelListing } from "./auth"
import {
  mapPiEvent,
  piStatsToTokenUsage,
  type PiEvent,
  type PiSessionStats,
  type PiStreamState,
} from "./rpc-events"
import { promptInputPassesGate } from "@cognia/agent-runtime-kit/prompt-gate"
import { composeInstructions } from "@cognia/agent-runtime-kit/session-instructions"
import { TURN_DELIVERY_UNCERTAIN_ERROR_CODE } from "@cognia/agent-runtime-kit/turn-accumulator"
import {
  PI_ALL_RUNTIME_TOOLS,
  PI_TOOL_POLICY_ENV,
  applyConfiguredApprovalToPiPolicy,
  type PiToolPatternMatcher,
  encodePiToolPolicy,
  resolvePiToolPolicy,
  withPiHookChecks,
  type PiToolPolicy,
} from "./permission"
import {
  PiRpcCommandNotSentError,
  PiRpcCommandRejectedError,
  PiRpcCommandTimeoutError,
  PiRpcPeer,
  type PiFrameError,
} from "./rpc-peer"
import { spawnReclaimingOrphan } from "@cognia/agent-runtime-kit/spawn-reclaim"
import type { SessionCreateOptions, SessionListOptions } from "@cognia/agent-contracts/adapter"
import type {
  AgentApprovalPolicy,
  AgentOutboundGate,
  AgentProcessHost,
  AgentProcessSpawnSpec,
} from "@cognia/agent-contracts/host"
import { BaseProtocolAdapter } from "@cognia/agent-runtime-kit/base-adapter"
import {
  compareSemver,
  parseProbeVersion,
  parseSemver,
  type ParsedSemver,
} from "@cognia/agent-runtime-kit/lifecycle/runtime-version"
import {
  PI_CERTIFIED_VERSION,
  PI_MINIMUM_VERSION,
  PI_RPC_EXECUTION_SEMANTICS,
  PI_RPC_PROTOCOL,
  PI_VERSION_PARSER,
} from "./manifest"

// ============================================================================
// Version policy
// ============================================================================

/** Earliest Pi release supporting the extended RPC session-operations and user_bash contract. */
export const PI_SESSION_OPS_MIN_VERSION = "1.0.2"

export type PiVersionVerdict =
  /** Exactly the certified version. */
  | { status: "certified"; version: string }
  /**
   * Within the supported range, but not exactly certified. Allowed to run so
   * upgrading Pi produces a warning rather than an outage, but reported so an
   * unexpected behaviour is not necessarily a Cognia bug.
   */
  | { status: "unverified"; version: string }
  /** Older than the compatibility floor, or unparseable. Refused. */
  | { status: "unsupported"; version: string | null; reason: string }

/** Whether `version` is at least `minimum`; a prerelease comes before its release. */
function isAtLeast(version: ParsedSemver, minimum: string): boolean {
  return compareSemver(version, parseSemver(minimum)!) >= 0
}

/** Whether the Pi of this verdict has the session operations and user_bash contract. */
function hasSessionOperations(verdict: PiVersionVerdict | undefined): boolean {
  const version = verdict?.version ? parseSemver(verdict.version) : undefined
  return version !== undefined && isAtLeast(version, PI_SESSION_OPS_MIN_VERSION)
}

/**
 * Classify the output of `pi --version`, read the way the runtime catalog's
 * probe reads it, so the two never disagree about one installed Pi.
 *
 * A version below the floor is refused rather than warned about, because the
 * failure it produces otherwise is a silent protocol mismatch — Pi renamed
 * fields between minor releases, and a missing field reads as an empty turn.
 */
export function classifyPiVersion(raw: string | null | undefined): PiVersionVerdict {
  const output = raw?.trim()
  if (!output) {
    return { status: "unsupported", version: null, reason: "no_version_reported" }
  }
  const version = parseProbeVersion(PI_VERSION_PARSER, output)
  const parsed = version ? parseSemver(version) : undefined
  if (!version || !parsed) {
    return { status: "unsupported", version: null, reason: "unparseable_version" }
  }
  if (version === PI_CERTIFIED_VERSION) return { status: "certified", version }
  if (isAtLeast(parsed, PI_MINIMUM_VERSION)) return { status: "unverified", version }
  return { status: "unsupported", version, reason: "below_certified_version" }
}

// ============================================================================
// Thinking levels
// ============================================================================

/** Pi's ordered thinking levels; the per-model subset comes from the runtime. */
import {
  THINKING_LEVELS as PI_THINKING_LEVELS,
  clampThinkingLevel,
} from "@cognia/agent-runtime-kit/thinking-levels"
export {
  THINKING_LEVELS as PI_THINKING_LEVELS,
  clampThinkingLevel,
} from "@cognia/agent-runtime-kit/thinking-levels"
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number]

/** Split Pi's `provider/modelId` form; a bare id keeps the active provider. */
export function parsePiModel(model: string): { provider?: string; modelId: string } {
  const slash = model.indexOf("/")
  if (slash <= 0) return { modelId: model }
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) }
}

// ============================================================================
// Extension isolation
// ============================================================================

export type PiExtensionPolicy = "isolated" | "global" | "trusted-project"

/** Match the user's Pi installation unless an isolation policy was explicitly saved. */
export function resolvePiExtensionPolicy(value: unknown): PiExtensionPolicy {
  if (value === undefined || value === "global") return "global"
  return value === "trusted-project" ? "trusted-project" : "isolated"
}

/**
 * Flags that make `extensionPolicy` mean what it says.
 *
 * `--no-extensions` alone is NOT isolation: verified against 0.84.1, skills
 * under `~/.agents/skills/` and Pi's built-in inline extensions still load.
 * Context files (`AGENTS.md` / `CLAUDE.md`) are deliberately left enabled —
 * they are data, not executable code, and they materially improve results.
 */
export function extensionPolicyArgs(policy: PiExtensionPolicy): string[] {
  switch (policy) {
    case "isolated":
      return ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-approve"]
    case "global":
      // User extensions load; project-local ones stay untrusted.
      return ["--no-approve"]
    case "trusted-project":
      // Explicitly trusts project-local files, which can execute arbitrary
      // code. The UI must say so before offering this.
      return ["--approve"]
  }
}

const PI_READ_ONLY_FLOOR = ["read", "grep", "find", "ls"]
const PI_RUNTIME_TOOL_NAMES = new Set<string>(PI_ALL_RUNTIME_TOOLS)

/** Extract Pi's `--agent-dir <dir>` value from argv (space-separated, last one wins, stops at `--`). */
export function extractPiAgentDirArg(args: readonly string[] | undefined): string | undefined {
  if (!args?.length) return undefined
  let agentDir: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--") break
    if (arg === "--agent-dir" && args[i + 1]) {
      const value = args[++i]?.trim()
      if (value) agentDir = value
    }
  }
  return agentDir
}

/**
 * Tools Pi may keep loaded, per permission mode. Empty means "no restriction".
 *
 * `interceptionAvailable` is load-bearing, not a hint. Pi ships NO permission
 * prompts of its own — its tools run with the full rights of the process — so
 * the modes that are defined by asking (`default`, `acceptEdits`) only mean
 * anything while the bundled extension is intercepting `tool_call`. Without it
 * they would silently permit `edit` / `write` / `bash`, which is the exact
 * silent bypass this layer exists to prevent.
 *
 * So when interception is unavailable those modes collapse to the read-only
 * floor: unable to ask, Cognia refuses rather than assumes consent.
 * `bypassPermissions` is untouched — the user explicitly opted out of prompts,
 * and the strict sandbox still contains the process — and `plan` / `dontAsk`
 * never needed to ask in the first place.
 */
export function processToolFloor(
  permissionMode: string | undefined,
  allowedTools: readonly string[] | undefined,
  options: {
    interceptionAvailable?: boolean
    /**
     * Tools declared by plugin Pi packages loaded into this session
     * (`hostedSession.tools`, ADR-0210). Under `dontAsk` a pre-approved one is
     * kept on the floor like a pre-approved built-in; without this, Pi's
     * `--tools` allowlist would hide the very tool the user pre-approved.
     */
    extensionTools?: readonly string[]
  } = {}
): string[] {
  const intercepted = options.interceptionAvailable ?? true

  if (permissionMode === "plan") return [...PI_READ_ONLY_FLOOR]
  if (permissionMode === "dontAsk") {
    const declared = new Set(options.extensionTools ?? [])
    return (allowedTools ?? []).filter(
      (tool) => PI_RUNTIME_TOOL_NAMES.has(tool) || declared.has(tool)
    )
  }
  if (permissionMode === "bypassPermissions") return []
  // `default` / `acceptEdits` / anything unrecognised.
  return intercepted ? [] : [...PI_READ_ONLY_FLOOR]
}

// ============================================================================
// Adapter
// ============================================================================

/**
 * The Pi-specific questions only the host can answer: the adapter runs in the
 * renderer under static export and has no filesystem of its own.
 */
export interface PiSessionListOptions {
  agentDir?: string
  sessionDir?: string
}

export interface PiHostServices {
  /**
   * Resolve and hash the bundled Cognia Pi extension. Rejects on a host that
   * does not implement the check; the adapter then refuses sessions unless a
   * host-side resolver already put a verified path on the config.
   */
  resolveExtension(): Promise<PiExtensionVerdict>
  /** Header records of the stored Pi sessions, optionally for one cwd and state override. */
  listSessions(
    cwd?: string,
    options?: PiSessionListOptions
  ): Promise<PiSessionRecord[] | null | undefined>
}

/**
 * The host's answer to "is the bundled Pi extension the one Cognia shipped?".
 *
 * One contract, two implementations that cannot be shared: the CLI's
 * `verifyPiExtension` (Node, filesystem) and the desktop's
 * `pi_extension::resolve_pi_extension` (Rust, Tauri resource dir). The adapter
 * itself runs in the renderer under static export and has no filesystem, so it
 * asks rather than looks.
 */
export type PiExtensionVerdict =
  | { status: "ok"; path: string; sha256: string; shellGuardPath?: string }
  | { status: "missing" }
  | { status: "unreadable"; path: string; detail: string }
  | { status: "tampered"; path: string; expected: string; actual: string }
  | { status: "unpinned"; path: string; sha256: string }

/**
 * One Pi session as the host found it on disk (`list_pi_sessions`).
 *
 * The adapter cannot read `~/.pi/agent/sessions/` itself — it runs in the
 * renderer under static export — and Pi's RPC has no listing command
 * (`switch_session` takes a path it expects you to already know). So the host
 * reads each file's header line, the way Pi's own `SessionManager.list` does,
 * and answers with ids only: the id is what `--session-id` needs to resume,
 * and no absolute path has to cross a device boundary.
 */
export interface PiSessionRecord {
  id: string
  cwd?: string
  name?: string
  createdAt?: string
  updatedAt?: string
}

/** Why a verdict refuses the session, phrased for the user. */
export function piExtensionVerdictReason(verdict: PiExtensionVerdict): string {
  switch (verdict.status) {
    case "ok":
      return ""
    case "missing":
      return "The bundled Cognia Pi extension was not found. Reinstall Cognia — without it Pi's native tools would run unintercepted."
    case "unreadable":
      return `The bundled Cognia Pi extension at ${verdict.path} could not be read: ${verdict.detail}`
    case "tampered":
      return `The bundled Cognia Pi extension at ${verdict.path} does not match its pinned digest. Reinstall Cognia.`
    case "unpinned":
      return `The bundled Cognia Pi extension at ${verdict.path} has no integrity manifest, so it cannot be verified. Reinstall Cognia.`
  }
}

/** Concurrent Pi processes per host before `resource_limit`. */
export const PI_MAX_CONCURRENT_PROCESSES = 4

// ============================================================================
// Plugin Pi packages (ADR-0210)
// ============================================================================

/**
 * One plugin-contributed Pi package, resolved for a hosted session.
 *
 * Produced by the injectable {@link PiPackageResolver}; the adapter never
 * reads the plugin registry itself, so it stays usable (and testable) on hosts
 * that have no plugin manager at all.
 */
export interface PiHostedPackage {
  /** `<pluginId>/<packageId>`. */
  ref: string
  /** Absolute extension entry files, loaded with `-e` in this order. */
  extensions: string[]
  /** Fully-prefixed `COGNIA_PIPKG_<NAME>` values. */
  env: Record<string, string>
  /** Tool names the extensions register (`hostedSession.tools`). */
  tools: string[]
  /** Directories the sandboxed process must be able to read. */
  readableRoots: string[]
  /** The package replaces the session's tool surface. */
  controlsSession?: boolean
  /** Lowest Pi version the package supports. */
  minPiVersion?: string
}

/** What the resolver knows about the session it resolves packages for. */
export interface PiPackageResolverContext {
  /** The session's working directory. */
  cwd?: string
  /**
   * Which settings scopes this session's Pi loads packages from — needed to
   * detect a package that is also installed in Pi and would load twice.
   */
  extensionPolicy: PiExtensionPolicy
  /** Set when the agent pins its own `PI_CODING_AGENT_DIR`. */
  piAgentDirOverride?: string
}

/**
 * Resolve an agent's `metadata.piPackages` references. MUST reject — never
 * skip — a reference it cannot satisfy; the adapter turns the rejection into a
 * {@link PiPackageUnavailableError} and does not start the session.
 */
export type PiPackageResolver = (
  refs: readonly string[],
  context: PiPackageResolverContext
) => Promise<PiHostedPackage[]>

/** Env var explicitly enabling trusted-project settings in `user_bash` (`SettingsManager`). */
export const PI_TRUST_PROJECT_ENV = "COGNIA_TOOLHOST_PI_TRUST_PROJECT"

/**
 * Env key carrying the package directories the desktop sandbox wrapper must
 * mount read-only (JSON array of absolute paths). Under the reviewed
 * `COGNIA_TOOLHOST_` prefix because the HOST consumes it, not the extension —
 * see `crates/cognia-external-agent/src/sandbox.rs`.
 */
export const PI_PACKAGE_ROOTS_ENV = "COGNIA_TOOLHOST_PI_PACKAGE_ROOTS"

/** Read `metadata.piPackages` defensively: strings only, deduplicated, in order. */
export function piPackageRefsFromMetadata(metadata: Record<string, unknown> | undefined): string[] {
  const raw = metadata?.piPackages
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((ref): ref is string => typeof ref === "string" && ref.length > 0))]
}

/** Combine resolved packages into what one spawn needs. Throws on an env clash. */
export function combinePiHostedPackages(packages: readonly PiHostedPackage[]): {
  extensions: string[]
  env: Record<string, string>
  tools: string[]
  readableRoots: string[]
} {
  const env: Record<string, string> = {}
  const owner: Record<string, string> = {}
  for (const pkg of packages) {
    for (const [key, value] of Object.entries(pkg.env)) {
      if (key in env && env[key] !== value) {
        throw new PiPackageUnavailableError(
          pkg.ref,
          "env-conflict",
          `Pi packages ${owner[key]} and ${pkg.ref} both set ${key} to different values; ` +
            `remove one of them from this agent.`
        )
      }
      env[key] = value
      owner[key] = pkg.ref
    }
  }
  return {
    extensions: packages.flatMap((pkg) => pkg.extensions),
    env,
    tools: [...new Set(packages.flatMap((pkg) => pkg.tools))],
    readableRoots: [...new Set(packages.flatMap((pkg) => pkg.readableRoots))],
  }
}

/**
 * How long a session-less model read may wait for Pi to come up and answer.
 *
 * Generous rather than tight: the process has to boot, resolve its providers
 * and load whatever the extension policy allows before it reads stdin at all,
 * and the alternative to waiting is a picker that reports "this agent has no
 * models" about an agent that was merely slow. Measured at roughly a second
 * and a half on a warm machine.
 */
const PI_MODEL_DISCOVERY_TIMEOUT_MS = 20000

export interface PiRpcAdapterOptions {
  /** Runs `pi --mode rpc` per session (raw framing) and the CLI probes. */
  processHost: AgentProcessHost
  /** Extension verification and session listing. */
  hostServices: PiHostServices
  /** Every prompt, steer, command and system prompt passes it. */
  outboundGate: AgentOutboundGate
  /** The configuration's approval lists, asked per permission request. */
  approvalPolicy: AgentApprovalPolicy
  /** The host's approval-list glob, used for the launch-time tool table. */
  matchToolPattern: PiToolPatternMatcher
  /**
   * The operator kill switch (`PI_KILL_SWITCH_ENV`), read per session start so
   * flipping it stops the next session without a restart.
   */
  isDisabled: () => boolean
  /**
   * Turns a host spawn failure into the host's typed conflict when another
   * holder owns the process id (Cognia: `agentProcessConflictFrom`); `null`
   * leaves the error unchanged.
   */
  classifySpawnConflict?: (error: unknown) => Error | null
  maxProcesses?: number
  /** Overrides the session-id generator so tests get deterministic ids. */
  generateSessionId?: () => string
  /**
   * Resolves `metadata.piPackages` references (ADR-0210). Cognia passes its
   * plugin registry; a host without a plugin manager rejects every reference.
   */
  resolvePiPackages: PiPackageResolver
}

interface PiForegroundTurn {
  readonly queue: EventQueue
  readonly hasPermissionProfile: boolean
  terminalDelivered: boolean
}

interface PiDeferredEvent {
  readonly event: ExternalAgentEvent
  readonly targetTurn?: PiForegroundTurn
}

interface PiProcess {
  createOptions: SessionCreateOptions
  /** Host-level process id (what `spawn_external_agent` was given). */
  agentId: string
  /** Pi's own session id — the value passed to `--session-id`. */
  piSessionId: string
  peer: PiRpcPeer
  cwd?: string
  unlisten: Array<() => void>
  /**
   * Which stdout framing this host turned out to speak. Latches to `"raw"` on
   * the first `stdout-raw` frame; see the listener wiring in `startSession`.
   */
  framing: "unknown" | "raw" | "line"
  /** Consumers waiting on `prompt()`. */
  queues: Set<EventQueue>
  activeTurn?: PiForegroundTurn
  streamState: PiStreamState
  /** The native-tool table handed to this process's extension. */
  toolPolicy: PiToolPolicy
  usageBaseline?: ExternalAgentTokenUsage
  busy: boolean
  starting?: boolean
  /** True once `disposeSession` starts; never cleared back to false. */
  disposing?: boolean
  /** Active turn-cancellation promise; deduplicates concurrent `cancel()`. */
  cancelPromise?: Promise<void | ExternalAgentSessionInputQueue>
  retiring?: boolean
  reclaimingOrphan?: boolean
  closing?: Promise<void>
  spawning?: Promise<unknown>
  lastUsedAt: number
  exited: boolean
  /** The host's exit code, once `external-agent://exit` arrived. */
  exitCode?: number | null
  /** Resolves when the bundled extension reports itself ready. */
  handshake: Promise<void>
  settleHandshake?: () => void
  /**
   * Events that arrived while a `done` was being held for its usage query,
   * tagged with the turn owner active when each event arrived.
   */
  deferredWhileSettling?: PiDeferredEvent[]
  commandSources?: Map<string, string>
  extensionUi: ExternalAgentUiState
  queuedInputs?: ExternalAgentSessionInputQueue
  shellStopped?: boolean
  shellGuardReady?: boolean
  terminalDelivered?: boolean
  nativeRunning?: boolean
  nativeRunCount?: number
  shellRunning?: boolean
  shellInterception?: boolean
}

/**
 * Bridges callback-delivered events onto an async iterator, with backpressure
 * handled by buffering rather than dropping — losing a `done` would hang the
 * consumer forever.
 */
class EventQueue {
  private readonly buffer: ExternalAgentEvent[] = []
  private resolve?: (value: IteratorResult<ExternalAgentEvent>) => void
  private ended = false
  private failure?: Error

  push(event: ExternalAgentEvent): void {
    if (this.ended) return
    if (this.resolve) {
      const resolve = this.resolve
      this.resolve = undefined
      resolve({ value: event, done: false })
      return
    }
    this.buffer.push(event)
  }

  end(error?: Error): void {
    if (this.ended) return
    this.ended = true
    this.failure = error
    if (this.resolve) {
      const resolve = this.resolve
      this.resolve = undefined
      resolve({ value: undefined as never, done: true })
    }
  }

  async *drain(): AsyncGenerator<ExternalAgentEvent> {
    for (;;) {
      if (this.buffer.length > 0) {
        yield this.buffer.shift()!
        continue
      }
      if (this.ended) {
        if (this.failure) throw this.failure
        return
      }
      const next = await new Promise<IteratorResult<ExternalAgentEvent>>((resolve) => {
        this.resolve = resolve
      })
      if (next.done) {
        if (this.failure) throw this.failure
        return
      }
      yield next.value
    }
  }
}

interface PiHostProcessPool {
  readonly adapters: Set<PiRpcClientAdapter>
  reserved: number
  queue: Promise<void>
}

const hostProcessPools = new WeakMap<AgentProcessHost, PiHostProcessPool>()

function getHostProcessPool(host: AgentProcessHost): PiHostProcessPool {
  let pool = hostProcessPools.get(host)
  if (!pool) {
    pool = { adapters: new Set(), reserved: 0, queue: Promise.resolve() }
    hostProcessPools.set(host, pool)
  }
  return pool
}

export class PiRpcClientAdapter extends BaseProtocolAdapter {
  readonly protocol = PI_RPC_PROTOCOL
  readonly semantics = PI_RPC_EXECUTION_SEMANTICS

  private readonly processHost: AgentProcessHost
  private readonly services: PiHostServices
  private readonly outboundGate: AgentOutboundGate
  private readonly approvalPolicy: AgentApprovalPolicy
  private readonly matchToolPattern: PiToolPatternMatcher
  private readonly isDisabled: () => boolean
  private readonly classifySpawnConflict: (error: unknown) => Error | null
  private readonly maxProcesses: number
  private readonly hasCustomMaxProcesses: boolean
  private readonly newSessionId: () => string
  private readonly resolvePiPackages: PiPackageResolver
  private readonly processes = new Map<string, PiProcess>()
  /** Session-scoped out-of-band listeners that survive internal process restarts. */
  private readonly sessionListeners = new Map<string, Set<(event: ExternalAgentEvent) => void>>()
  private readonly sessionProcessSeq = new Map<string, number>()
  private readonly sessionEpoch = new Map<string, number>()
  private readonly startingSessions = new Map<string, Promise<ExternalAgentSession>>()
  private readonly evictedSessions = new Set<string>()
  /** Turns whose Pi process is still being replaced, so there is no run to abort yet. */
  private readonly preparingTurns = new Set<{ sessionId: string; cancelled: boolean }>()
  private readonly shellAbortedSessions = new Set<string>()
  private probeSeq = 0
  private connectionGeneration = 0
  private reservedSlots = 0
  private readonly inFlightStarts = new Set<Promise<unknown>>()
  private readonly unpersistedSessions = new Set<string>()

  private versionVerdict?: PiVersionVerdict
  private extensionVerdict?: PiExtensionVerdict
  /**
   * Open Pi dialogs, by request id. The session routes the answer back (the
   * canonical `respondToElicitation` carries only a request id); the method
   * decides which of Pi's three mutually exclusive response shapes to use.
   */
  private readonly pendingDialogs = new Map<
    string,
    {
      sessionId: string
      method: string
      options?: string[]
      expiresAt?: number
    }
  >()

  constructor(options: PiRpcAdapterOptions) {
    super()
    this.processHost = options.processHost
    this.services = options.hostServices
    this.outboundGate = options.outboundGate
    this.approvalPolicy = options.approvalPolicy
    this.matchToolPattern = options.matchToolPattern
    this.isDisabled = options.isDisabled
    this.classifySpawnConflict = options.classifySpawnConflict ?? (() => null)
    this.hasCustomMaxProcesses = options.maxProcesses !== undefined
    this.maxProcesses = options.maxProcesses ?? PI_MAX_CONCURRENT_PROCESSES
    this.resolvePiPackages = options.resolvePiPackages
    this.newSessionId =
      options.generateSessionId ??
      (() =>
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `pi-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  }

  /** The version verdict from the last `connect()`, for diagnostics/UI. */
  get versionStatus(): PiVersionVerdict | undefined {
    return this.versionVerdict
  }

  // --------------------------------------------------------------- lifecycle

  async connect(config: ExternalAgentConfig): Promise<void> {
    const generation = ++this.connectionGeneration
    this._config = config
    this._connectionStatus = "connecting"
    try {
      const verdict = await this.probeVersion(config)
      if (generation !== this.connectionGeneration) {
        throw new Error("Pi connection interrupted")
      }
      this.versionVerdict = verdict
      if (verdict.status === "unsupported") {
        this._connectionStatus = "error"
        throw new PiVersionError(verdict)
      }
      // Ask the host to resolve + hash the bundled extension once per
      // connection rather than per session: the answer is a property of the
      // installation, and re-hashing on every session start would put a
      // filesystem read on the session-open path for no new information.
      //
      // A host that does not implement the command (an older CLI, a stub in a
      // test) leaves the verdict undefined; `assertExtensionReady` then falls
      // back to whatever a host-side resolver already put on the config, and
      // refuses if there is nothing.
      const extensionVerdict = await this.resolveExtension()
      if (generation !== this.connectionGeneration) {
        throw new Error("Pi connection interrupted")
      }
      this.extensionVerdict = extensionVerdict
      this._connectionStatus = "connected"
    } catch (error) {
      if (generation === this.connectionGeneration) {
        this._connectionStatus = "error"
      }
      throw error
    }
  }

  private async resolveExtension(): Promise<PiExtensionVerdict | undefined> {
    try {
      return await this.services.resolveExtension()
    } catch {
      return undefined
    }
  }

  private syncHostPoolMembership(): void {
    const pool = getHostProcessPool(this.processHost)
    if (this.processes.size > 0 || this.reservedSlots > 0) {
      pool.adapters.add(this)
    } else {
      pool.adapters.delete(this)
    }
  }

  async disconnect(): Promise<void> {
    this.connectionGeneration++
    this._connectionStatus = "disconnected"
    await Promise.allSettled([...this.processes.keys()].map((id) => this.closeSessionInternal(id)))
    if (this.inFlightStarts.size > 0) {
      await Promise.allSettled([...this.inFlightStarts])
    }
    if (this.processes.size > 0) {
      await Promise.allSettled(
        [...this.processes.keys()].map((id) => this.closeSessionInternal(id))
      )
    }
    this.sessionOptions.clear()
    this.sessionListeners.clear()
    this.unpersistedSessions.clear()
    this.evictedSessions.clear()
    this.shellAbortedSessions.clear()
    this.syncHostPoolMembership()
  }

  /**
   * Run `pi --version` through the same sandboxed spawn path as a session.
   *
   * Deliberately not inferred from an RPC handshake: `get_state` reports the
   * session-format version, not the Pi release, and a mismatched binary must
   * be caught before it can start a session.
   */
  private async probeVersion(config: ExternalAgentConfig): Promise<PiVersionVerdict> {
    const { stdout, exitCode, timedOut, cleanupFailed } = await this.runCliProbe(
      config,
      ["--version"],
      "version",
      15000
    )
    if (timedOut) {
      return {
        status: "unsupported",
        version: null,
        reason: cleanupFailed ? "version_probe_cleanup_failed" : "version_probe_timed_out",
      }
    }
    if (exitCode !== 0) {
      return { status: "unsupported", version: null, reason: "version_probe_failed" }
    }
    return classifyPiVersion(stdout)
  }

  /**
   * Run a short-lived, non-RPC `pi` invocation through the same sandboxed spawn
   * path a session uses, and return what it printed.
   *
   * Shared by the version probe and the credential diagnostic. Both need the
   * identical thing — spawn, collect stdout, wait for exit, always unsubscribe —
   * and the version probe's original inline copy leaked its exit listener: it
   * pushed the unsubscribe onto a shared array from inside a `.then()`, so a
   * probe that finished first ran its cleanup against an empty array and left
   * the listener attached for the life of the adapter. Awaiting the listen
   * handle in `finally` closes that without moving the spawn.
   *
   * `stderr` is deliberately not captured. Pi writes prose there on its error
   * paths, and the only consumer of this output classifies stdout; forwarding
   * stderr would create the one path on which CLI text could reach a log.
   */
  private async runCliProbe(
    config: ExternalAgentConfig,
    args: string[],
    label: string,
    timeoutMs: number
  ): Promise<{
    stdout: string
    exitCode: number | null
    timedOut: boolean
    cleanupFailed: boolean
  }> {
    const command = config.process?.command ?? "pi"
    const configuredAgentDir = extractPiAgentDirArg(config.process?.args)
    const effectiveArgs =
      configuredAgentDir && !args.includes("--agent-dir")
        ? ["--agent-dir", configuredAgentDir, ...args]
        : args
    const probeId = `${config.id}:${label}-probe:${Date.now()}:${++this.probeSeq}`
    let stdout = ""
    let exitCode: number | null = null
    let didExit = false
    let timedOut = false
    let cleanupFailed = false

    const offStdout = await this.processHost.onStdoutLine((payload) => {
      if (payload.processId === probeId) stdout += `${payload.data}\n`
    })
    let resolveExit: () => void = () => {}
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    // Started but deliberately NOT awaited before the spawn. The `stdout`
    // subscription above is the one that has to be live first, and awaiting it
    // now also waits for the host to acknowledge the channel, which leaves the
    // socket open: this `add` frame goes out on an open socket and is processed
    // long before a spawned process can exit. Awaiting it as well would push
    // the spawn another turn down the microtask queue, which is timing the
    // adapter's callers are entitled not to have shift under them.
    const exitHandle = this.processHost.onExit((payload) => {
      if (payload.processId !== probeId) return
      didExit = true
      exitCode = payload.code ?? null
      resolveExit()
    })

    let spawned = false
    try {
      await this.processHost.spawn({
        id: probeId,
        sandboxPolicy: config.sandboxPolicy,
        command,
        args: effectiveArgs,
        cwd: config.process?.cwd,
        // A probe that answers about the user's Pi has to run as the user's
        // Pi runs. Provider credentials and base URLs live in this env, so a
        // probe without it can report a version, a provider set or a
        // credential verdict that no real session would ever see.
        env: config.process?.env,
      })
      spawned = true
      const outcome = await withTimeout(
        exited.then(() => "exited" as const),
        timeoutMs,
        "timed_out" as const
      )
      if (outcome === "timed_out" && !didExit) {
        timedOut = true
        try {
          await this.processHost.kill(probeId)
        } catch {
          if (!didExit) cleanupFailed = true
        }
      }
      return { stdout, exitCode, timedOut, cleanupFailed }
    } finally {
      if (spawned && !didExit && !timedOut) {
        await this.processHost.kill(probeId).catch(() => undefined)
      }
      offStdout()
      // Await the handle rather than reading it out of a shared array. The
      // original pushed the unsubscribe from inside a `.then()`, so a probe
      // that finished first ran its cleanup against an empty array and left the
      // listener attached for the life of the adapter.
      await exitHandle.then((off) => off()).catch(() => {})
    }
  }

  // ---------------------------------------------------------------- sessions

  private isProcessActive(record: PiProcess): boolean {
    return Boolean(
      record.starting ||
      record.busy ||
      record.nativeRunning ||
      record.shellRunning ||
      record.deferredWhileSettling
    )
  }

  /** Whether a cached session needs a fresh process before config/model RPCs can run. */
  needsProcessResume(sessionId: string): boolean {
    const record = this.processes.get(sessionId)
    if (record) return Boolean(record.exited && !record.retiring)
    return this.evictedSessions.has(sessionId) || this.shellAbortedSessions.has(sessionId)
  }

  private sessionListOverrides(): PiSessionListOptions | undefined {
    const env = this._config?.process?.env
    const args = this._config?.process?.args ?? []
    const argAgentDir = extractPiAgentDirArg(args)
    let argSessionDir: string | undefined
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (arg === "--") break
      if (arg === "--session-dir" && args[i + 1]) {
        argSessionDir = args[++i]?.trim() || undefined
      }
    }
    const agentDir = argAgentDir ?? (env?.PI_CODING_AGENT_DIR?.trim() || undefined)
    const sessionDir = argSessionDir ?? (env?.PI_CODING_AGENT_SESSION_DIR?.trim() || undefined)
    return agentDir || sessionDir ? { agentDir, sessionDir } : undefined
  }

  private hasHostManagedIsolatedSessionDir(): boolean {
    const config = this._config
    return Boolean(
      config?.stateIsolation === "isolated" ||
      config?.process?.env?.COGNIA_AGENT_STATE_KEY?.trim() ||
      config?.metadata?.cogniaGatewayTask
    )
  }

  private ensureSessionOpen(sessionId: string, generation: number, startEpoch: number): void {
    if (
      generation !== this.connectionGeneration ||
      !this.isConnected() ||
      (this.sessionEpoch.get(sessionId) ?? 0) !== startEpoch
    ) {
      throw new Error("Pi session closed during startup")
    }
  }

  async createSession(options: SessionCreateOptions = {}): Promise<ExternalAgentSession> {
    const sessionId = this.newSessionId()
    const session = await this.startSession(sessionId, options)
    this.unpersistedSessions.add(session.id)
    return session
  }

  /**
   * Resume by re-launching with the same `--session-id`.
   *
   * Pi treats that flag as "use this exact id, creating it if missing", so the
   * persisted link needs nothing but the id — no absolute session-file path
   * ever has to cross a device boundary. To avoid silently creating a fresh
   * empty session when history is missing, persisted resumes are verified
   * against the host's stored sessions and the reopened session's entries.
   */
  async resumeSession(
    sessionId: string,
    suppliedOptions?: SessionCreateOptions
  ): Promise<ExternalAgentSession> {
    const pending = this.sessionRestarts.get(sessionId)
    if (pending) {
      const session = await pending
      return suppliedOptions === undefined
        ? session
        : this.resumeSession(sessionId, suppliedOptions)
    }
    const starting = this.startingSessions.get(sessionId)
    if (starting) {
      if (suppliedOptions === undefined) return await starting
      throw new Error("Cannot replace Pi session configuration while session is starting")
    }
    if (!this._config || !this.isConnected()) throw new Error("Pi adapter is not connected")
    const generation = this.connectionGeneration
    const startEpoch = this.sessionEpoch.get(sessionId) ?? 0
    const existing = this.processes.get(sessionId)
    const options =
      suppliedOptions ?? existing?.createOptions ?? this.sessionOptions.get(sessionId) ?? {}
    if (
      existing &&
      !existing.exited &&
      !existing.disposing &&
      !existing.closing &&
      !existing.cancelPromise &&
      !existing.retiring
    ) {
      if (
        suppliedOptions === undefined ||
        JSON.stringify(existing.createOptions) === JSON.stringify(options)
      )
        return this.requireSession(sessionId)
      if (this.isProcessActive(existing))
        throw new Error("Cannot replace Pi session configuration during an active turn")
    }
    buildPiSystemPrompt(options, this.outboundGate)
    const allowEmptyUnpersisted = this.unpersistedSessions.has(sessionId)
    const wasShellAborted = this.shellAbortedSessions.has(sessionId)
    const cwd = options.cwd ?? this._config?.process?.cwd
    const listOverrides = this.sessionListOverrides()

    const restart = (async () => {
      this.ensureSessionOpen(sessionId, generation, startEpoch)
      if (
        !existing &&
        !allowEmptyUnpersisted &&
        !wasShellAborted &&
        !this.hasHostManagedIsolatedSessionDir()
      ) {
        const records = listOverrides
          ? await this.services.listSessions(cwd, listOverrides)
          : await this.services.listSessions(cwd)
        this.ensureSessionOpen(sessionId, generation, startEpoch)
        if (Array.isArray(records) && !records.some((record) => record?.id === sessionId)) {
          throw new PiSessionNotFoundError(sessionId)
        }
      }
      if (existing) {
        await this.closeRecord(sessionId, existing)
        this.ensureSessionOpen(sessionId, generation, startEpoch)
      }
      this.evictedSessions.delete(sessionId)
      this.shellAbortedSessions.delete(sessionId)
      try {
        const resumed = await this.startSession(sessionId, options, {
          resumed: true,
          startEpoch,
        })
        if (!allowEmptyUnpersisted && !wasShellAborted) {
          let entries: ExternalAgentSessionEntry[] | undefined
          try {
            entries = await this.getSessionEntries(resumed.id)
          } catch (error) {
            if (!(error instanceof PiRpcCommandRejectedError)) throw error
          }
          this.ensureSessionOpen(sessionId, generation, startEpoch)
          if (entries !== undefined) {
            const hasPersistedHistory = entries.some(
              (entry) =>
                entry.type === "message" ||
                entry.type === "compaction" ||
                entry.type === "branch_summary" ||
                entry.type === "custom_message" ||
                entry.type === "session_info"
            )
            if (!hasPersistedHistory) {
              await this.closeSessionInternal(resumed.id)
              throw new PiSessionNotFoundError(sessionId)
            }
          }
        }
        return resumed
      } catch (error) {
        await this.closeSessionInternal(sessionId)
        throw error
      }
    })()
    this.sessionRestarts.set(sessionId, restart)
    this.inFlightStarts.add(restart)
    try {
      return await restart
    } finally {
      if (this.sessionRestarts.get(sessionId) === restart) {
        this.sessionRestarts.delete(sessionId)
      }
      this.inFlightStarts.delete(restart)
    }
  }

  /** Branch an existing Pi session into a fresh one via `--fork`. */
  async forkSession(
    sessionId: string,
    options?: SessionCreateOptions
  ): Promise<ExternalAgentSession> {
    const targetEntryId =
      options?.forkAtEntryId ??
      (options?.forkAt?.kind === "entry" && options.forkAt.boundary === "before"
        ? options.forkAt.id
        : undefined)
    if (options?.forkAt && !targetEntryId) {
      throw new Error(
        `Pi fork only supports entry-before targets (received ${options.forkAt.kind}/${options.forkAt.boundary})`
      )
    }
    const source = this.processes.get(sessionId)
    const sourcePiId = source?.piSessionId ?? sessionId
    // Always spawn with `--fork <sourcePiId>`: Pi 1.10.0 has no `--fork-at`
    // CLI flag, and `--session <sourcePiId>` both opens the live source file
    // writable and blocks on interactive `promptConfirm` when `cwd` differs.
    const forked = await this.startSession(
      this.newSessionId(),
      { ...(source?.createOptions ?? this.sessionOptions.get(sessionId) ?? {}), ...options },
      { forkFrom: sourcePiId }
    )
    if (!targetEntryId) return forked
    try {
      const record = this.requireProcess(forked.id)
      const result = await record.peer.sendCommand<{ cancelled: boolean; text: string }>("fork", {
        entryId: targetEntryId,
      })
      if (result.cancelled) throw new Error("Pi session fork was cancelled")
      const session = await this.refreshSessionIdentity(forked.id)
      session.metadata = { ...session.metadata, forkInput: result.text }
      return session
    } catch (error) {
      await this.closeSession(forked.id)
      throw error
    }
  }

  async cloneSession(
    sessionId: string,
    options?: SessionCreateOptions
  ): Promise<ExternalAgentSession> {
    // `--fork <sourcePiId> --session-id <newId>` already creates a new session
    // copy on disk without risking an orphan intermediate JSONL file.
    return this.forkSession(sessionId, {
      ...options,
      forkAtEntryId: undefined,
      forkAt: undefined,
    })
  }

  private sessionOptions = new Map<string, SessionCreateOptions>()
  private sessionRestarts = new Map<string, Promise<ExternalAgentSession>>()

  private async startSession(
    piSessionId: string,
    options: SessionCreateOptions,
    extra: {
      forkFrom?: string
      resumed?: boolean
      startEpoch?: number
    } = {}
  ): Promise<ExternalAgentSession> {
    if (!this._config || !this.isConnected()) throw new Error("Pi adapter is not connected")
    const generation = this.connectionGeneration
    const startEpoch = extra.startEpoch ?? this.sessionEpoch.get(piSessionId) ?? 0
    const config = this._config
    const ensureConnected = () => {
      this.ensureSessionOpen(piSessionId, generation, startEpoch)
    }
    const startPromise = (async () => {
      assertNativeToolDeniesExpressible("pi-rpc", options.nativePolicy?.tools)
      // Checked per session rather than at connect: an operator flipping the
      // switch should stop the next session, not require a restart.
      if (this.isDisabled()) throw new PiDisabledError()

      // Refuse before anything is spawned or reclaimed. A session that cannot
      // intercept Pi's native tools must not reach the point of having a process.
      const extension = this.assertExtensionReady()

      // Resolve plugin Pi packages BEFORE reclaiming capacity: a package that
      // cannot load must fail the start without first evicting an idle session.
      // No references → not even an `await`, so an agent that never opted in
      // takes exactly the pre-ADR-0210 path.
      const restrictDiscovery = Boolean(
        options.nativePolicy?.tools ||
        options.nativePolicy?.skills ||
        options.nativePolicy?.subagents ||
        options.nativePolicy?.mcpServers
      )
      const packageRefs = restrictDiscovery ? [] : piPackageRefsFromMetadata(config.metadata)
      let packages =
        packageRefs.length > 0
          ? await this.resolveSessionPackages(packageRefs, options.cwd ?? config.process?.cwd)
          : EMPTY_SESSION_PACKAGES
      ensureConnected()

      const managed = config.metadata?.cogniaPiSubagents as
        { family: string; version: string; extensions: string[]; packageDir: string } | undefined
      if (managed && !restrictDiscovery && config.metadata?.cogniaGatewayTask) {
        if (
          !(
            (managed.family === "nico" && managed.version === "0.80.0") ||
            (managed.family === "gotgenes" && managed.version === "19.2.2")
          ) ||
          !Array.isArray(managed.extensions)
        )
          throw new Error("Unsupported Pi subagent package")
        packages = {
          ...packages,
          extensions: [...new Set([...packages.extensions, ...managed.extensions])],
          tools: [
            ...new Set([...packages.tools, "subagent", "get_subagent_result", "steer_subagent"]),
          ],
          readableRoots: [...new Set([...packages.readableRoots, managed.packageDir])],
        }
      }

      // Gate BEFORE the value can reach the process env — once it is in the
      // spawn config it has already crossed the boundary. Mirrors
      // `cli/src/agent/external-agent-session.ts`.
      const systemPrompt = buildPiSystemPrompt(options, this.outboundGate)
      const cwd = options.cwd ?? config.process?.cwd
      const additionalDirectories = options.additionalDirectories ?? []
      if (additionalDirectories.some((entry) => !/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(entry)))
        throw new Error("Pi additionalDirectories must be absolute paths")
      const mcpServers = options.mcpServers ?? []
      if (mcpServers.some((server) => "serverId" in server))
        throw new Error("Pi cannot mount ACP-channel MCP; use stdio, HTTP, or SSE transport")

      const releaseSlot = await this.acquireProcessSlot(generation, piSessionId, startEpoch)
      let registered = false
      let record: PiProcess | undefined
      try {
        ensureConnected()
        const seq = (this.sessionProcessSeq.get(piSessionId) ?? 0) + 1
        this.sessionProcessSeq.set(piSessionId, seq)
        const agentId =
          seq === 1 ? `${config.id}:${piSessionId}` : `${config.id}:${piSessionId}:${seq}`
        const args = this.buildArgs(piSessionId, options, extra, extension, packages)
        const configuredPolicy = applyConfiguredApprovalToPiPolicy(
          resolvePiToolPolicy(options.permissionMode, options.allowedTools, packages.tools),
          config,
          this.matchToolPattern,
          [...PI_ALL_RUNTIME_TOOLS, ...packages.tools]
        )
        // Managed PreToolUse hooks apply (ADR-0040, D24): no native call runs
        // before the host's hooks have seen it.
        const toolPolicy = config.hookChecks ? withPiHookChecks(configuredPolicy) : configuredPolicy

        const peer = new PiRpcPeer({
          writeRaw: (frame) => this.processHost.send(agentId, frame).then(() => undefined),
          onEvent: (event) => this.dispatchEvent(createdRecord, event as PiEvent),
          onOrphanResponse: (response) => {
            // Pi rejecting our own input. Never fails a pending command (it has
            // no id), but it means a frame we wrote was malformed.
            if (response.command === "parse") {
              this.dispatchError(
                createdRecord,
                `Pi rejected a malformed command: ${response.error ?? ""}`
              )
            }
          },
          onProtocolError: (error: PiFrameError) => {
            this.dispatchError(createdRecord, error.message)
            void this.closeRecord(createdRecord.piSessionId, createdRecord)
          },
        })

        const createdRecord: PiProcess = {
          toolPolicy,
          createOptions: structuredClone(options),
          agentId,
          piSessionId,
          peer,
          cwd,
          unlisten: [],
          framing: "unknown",
          queues: new Set(),
          extensionUi: createExternalAgentUiState(),
          streamState: { toolCallsByIndex: new Map(), startedToolCalls: new Set() },
          usageBaseline:
            extra.resumed || extra.forkFrom
              ? undefined
              : {
                  promptTokens: 0,
                  completionTokens: 0,
                  totalTokens: 0,
                },
          busy: false,
          starting: true,
          lastUsedAt: Date.now(),
          exited: false,
          handshake: Promise.resolve(),
        }
        record = createdRecord
        createdRecord.handshake = new Promise<void>((resolve) => {
          createdRecord.settleHandshake = resolve
        })
        this.processes.set(piSessionId, createdRecord)
        this.sessionOptions.set(piSessionId, createdRecord.createOptions)
        this.syncHostPoolMembership()
        registered = true
        releaseSlot()

        // Node and Rust LocalProcessBackend forward raw chunks on `stdout-raw`;
        // container/workspace-runtime backends emit `\n`-stripped lines on
        // `stdout`. Once a raw frame arrives, line events are ignored so a host
        // cannot double-feed the strict LF decoder.
        createdRecord.unlisten.push(
          await this.processHost.onStdoutRaw((payload) => {
            if (
              payload.processId !== agentId ||
              this.processes.get(createdRecord.piSessionId) !== createdRecord ||
              createdRecord.retiring ||
              createdRecord.reclaimingOrphan
            )
              return
            createdRecord.framing = "raw"
            peer.ingest(base64ToBytes(payload.data))
          })
        )
        ensureConnected()
        createdRecord.unlisten.push(
          await this.processHost.onStdoutLine((payload) => {
            if (
              payload.processId !== agentId ||
              this.processes.get(createdRecord.piSessionId) !== createdRecord ||
              createdRecord.retiring ||
              createdRecord.reclaimingOrphan
            )
              return
            if (createdRecord.framing === "raw") return
            createdRecord.framing = "line"
            peer.ingest(textToBytes(`${payload.data}\n`))
          })
        )
        ensureConnected()
        createdRecord.unlisten.push(
          await this.processHost.onExit((payload) => {
            if (payload.processId !== agentId || createdRecord.reclaimingOrphan) return
            const isCurrent = this.processes.get(createdRecord.piSessionId) === createdRecord
            const hadInFlightTurn = Boolean(
              createdRecord.activeTurn && !createdRecord.activeTurn.terminalDelivered
            )
            createdRecord.exited = true
            createdRecord.exitCode = payload.code
            createdRecord.settleHandshake?.()
            if (isCurrent && !createdRecord.retiring) {
              peer.endOfStream()
            }
            this.cancelPendingDialogs(createdRecord.piSessionId, createdRecord)
            peer.rejectAll(`Pi process exited (code ${payload.code})`)
            if (isCurrent && !createdRecord.retiring && !createdRecord.shellStopped)
              this.dispatchError(
                createdRecord,
                `Pi process exited with code ${payload.code}`,
                hadInFlightTurn ? TURN_DELIVERY_UNCERTAIN_ERROR_CODE : undefined
              )
            this.finishQueues(createdRecord)
          })
        )

        ensureConnected()
        if (createdRecord.disposing) throw new Error("Pi session closed during startup")
        const trustProject = !restrictDiscovery && this.extensionPolicy() === "trusted-project"
        const spawnConfig: { config: AgentProcessSpawnSpec } = {
          config: {
            id: agentId,
            sandboxPolicy: config.sandboxPolicy,
            command: config.process?.command ?? "pi",
            args,
            cwd,
            env: {
              // The package-roots and project-trust flags are set ONLY by
              // Cognia below — values typed into the agent's own env are dropped.
              ...withPiSubagentExtensions(
                withoutKey(
                  withoutKey(config.process?.env, PI_PACKAGE_ROOTS_ENV),
                  PI_TRUST_PROJECT_ENV
                ),
                managed?.extensions ?? [],
                extension
              ),
              // Plugin package values (`COGNIA_PIPKG_*`) go before every
              // Cognia-owned key, so nothing a package declares can shadow one.
              ...packages.env,
              COGNIA_TOOLHOST_PI_MCP_SERVERS: JSON.stringify(mcpServers),
              COGNIA_TOOLHOST_PI_MCP_TOOL_POLICY: JSON.stringify(options.nativePolicy?.tools ?? {}),
              COGNIA_TOOLHOST_PI_ADDITIONAL_DIRECTORIES: JSON.stringify(additionalDirectories),
              ...(trustProject ? { [PI_TRUST_PROJECT_ENV]: "1" } : {}),
              ...(packages.readableRoots.length > 0
                ? { [PI_PACKAGE_ROOTS_ENV]: JSON.stringify(packages.readableRoots) }
                : {}),
              // The extension owns no policy: it applies this table. Computing it
              // here keeps the matrix in tested app code (`pi-permission.ts`).
              [PI_TOOL_POLICY_ENV]: encodePiToolPolicy(toolPolicy),
              ...(systemPrompt ? { [PI_SYSTEM_PROMPT_ENV]: systemPrompt } : {}),
            },
            // The whole reason this adapter exists on a separate framing path.
            framing: "raw",
          },
        }
        createdRecord.spawning = spawnReclaimingOrphan({
          id: agentId,
          onReclaim: () => {
            createdRecord.reclaimingOrphan = true
          },
          spawn: () => {
            createdRecord.reclaimingOrphan = false
            return this.processHost.spawn(spawnConfig.config)
          },
          kill: (id) => this.processHost.kill(id),
        }).catch((error: unknown) => {
          createdRecord.reclaimingOrphan = false
          throw this.classifySpawnConflict(error) ?? error
        })

        await createdRecord.spawning
        ensureConnected()

        const settled = await withTimeout(
          createdRecord.handshake.then(() => true),
          piHandshakeTimeoutMs(
            this.extensionPolicy(),
            mcpServers.length,
            packages.extensions.length
          ),
          false
        )
        ensureConnected()
        if (createdRecord.exited) throw new PiProcessExitedError(createdRecord.exitCode)
        if (createdRecord.disposing) throw new Error("Pi session closed during startup")
        if (!settled) {
          await this.closeRecord(piSessionId, createdRecord)
          throw new PiExtensionHandshakeError(
            piSessionId,
            this.extensionPolicy(),
            mcpServers.length,
            packages.extensions.length
          )
        }

        const session: ExternalAgentSession = {
          id: piSessionId,
          agentId: config.id,
          status: "active",
          permissionMode: options.permissionMode,
          allowedTools: options.allowedTools,
          context: options.context as ExternalAgentSession["context"],
          createdAt: new Date(),
          lastActivityAt: new Date(),
          metadata: {
            piSessionId,
            extensionUi: createdRecord.extensionUi,
            piVersion: this.versionVerdict?.version,
            piVersionStatus: this.versionVerdict?.status,
            cwd,
            additionalDirectories,
            forkedFrom: extra.forkFrom,
            ...(packages.refs.length > 0 ? { piPackages: packages.refs } : {}),
          },
        }
        this._sessions.set(piSessionId, session)
        await this.refreshSessionCommands(piSessionId)
        ensureConnected()
        // Persisted sessions already contain paid work. Establish the baseline
        // before the first new prompt so historical usage is never charged twice.
        if (extra.resumed || extra.forkFrom) await this.readSessionUsage(piSessionId)
        ensureConnected()
        createdRecord.starting = false
        return session
      } catch (error) {
        if (!registered) {
          releaseSlot()
          throw error
        }
        try {
          if (record) await this.closeRecord(piSessionId, record)
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], "Pi startup and process cleanup failed")
        }
        throw error
      }
    })()
    this.startingSessions.set(piSessionId, startPromise)
    this.inFlightStarts.add(startPromise)
    try {
      return await startPromise
    } finally {
      if (this.startingSessions.get(piSessionId) === startPromise) {
        this.startingSessions.delete(piSessionId)
      }
      this.inFlightStarts.delete(startPromise)
    }
  }

  private buildArgs(
    piSessionId: string,
    options: SessionCreateOptions,
    extra: { forkFrom?: string },
    extension: string,
    packages: SessionPackages = EMPTY_SESSION_PACKAGES
  ): string[] {
    const configured = this._config?.process?.args ?? ["--mode", "rpc"]
    const guard = this.shellGuardPath()
    const args = [...(guard ? ["-e", guard] : []), ...configured]
    if (!args.includes("--mode")) args.push("--mode", "rpc")
    if (typeof options.metadata?.selectedModel === "string") {
      const selected = parsePiModel(options.metadata.selectedModel)
      if (selected.provider) args.push("--provider", selected.provider)
      args.push("--model", selected.modelId)
    }
    if (typeof options.metadata?.reasoningEffort === "string")
      args.push("--thinking", options.metadata.reasoningEffort)

    if (extra.forkFrom) args.push("--fork", extra.forkFrom)
    args.push("--session-id", piSessionId)

    const restrictDiscovery = Boolean(
      options.nativePolicy?.tools ||
      options.nativePolicy?.skills ||
      options.nativePolicy?.subagents ||
      options.nativePolicy?.mcpServers
    )
    args.push(...extensionPolicyArgs(restrictDiscovery ? "isolated" : this.extensionPolicy()))

    // Disable Pi 1.x's built-in MCP extension (`builtin:mcp`) whenever Cognia
    // projects MCP servers (preventing duplicate connections & name collisions
    // with `~/.pi/agent/mcp.json`) or when running under restrictive modes
    // (`plan` / `dontAsk` / `nativePolicy`) where `--tools` alone does not stop
    // `builtin:mcp` from dialing servers and injecting prompt sections.
    const disableBuiltinMcp =
      Boolean(options.mcpServers?.length) ||
      options.permissionMode === "plan" ||
      options.permissionMode === "dontAsk" ||
      restrictDiscovery
    if (disableBuiltinMcp && !args.includes("--no-mcp")) {
      args.push("--no-mcp")
    }

    // `assertExtensionReady` guarantees interception is available by the time
    // we get here, so this is now always the "intercepted" floor. The
    // `interceptionAvailable: false` branch stays reachable and tested as
    // defence in depth — it is the process-level floor that would carry the
    // whole restriction if that guarantee were ever weakened.
    let floor = processToolFloor(options.permissionMode, options.allowedTools, {
      interceptionAvailable: true,
      extensionTools: packages.tools,
    })
    const excludedTools = new Set<string>()
    let usedNoTools = false

    // Gateway tasks enforce strict model allowlists and outbound PII checks.
    // Pi 1.x `codemode` exposes `models.classify()` / `models.generateImages()`
    // directly from its QuickJS host, bypassing `tool_call` and Cognia's
    // outbound gate, so exclude `codemode` on Gateway runs even under allowlists.
    const isGatewayTask = Boolean(this._config?.metadata?.cogniaGatewayTask)
    if (isGatewayTask) {
      floor = floor.filter((tool) => tool !== "codemode")
    }

    if (options.nativePolicy?.tools) {
      const policy = options.nativePolicy.tools
      const available = floor.length ? floor : [...PI_ALL_RUNTIME_TOOLS, ...packages.tools]
      const nativeName = (name: string) =>
        ({ Read: "read", Bash: "bash", Write: "write", Edit: "edit", Glob: "find", Grep: "grep" })[
          name
        ] ?? name
      floor = available.filter(
        (name) =>
          (policy.allow === undefined ||
            policy.allow.some(
              (rule) => !rule.includes("(") && this.matchToolPattern(nativeName(rule), name)
            )) &&
          !policy.deny?.some((rule) => this.matchToolPattern(nativeName(rule), name))
      )
      for (const name of [...PI_ALL_RUNTIME_TOOLS, ...packages.tools]) {
        if (!floor.includes(name)) excludedTools.add(name)
      }
    } else if (
      options.mcpServers?.length &&
      (floor.length > 0 || options.permissionMode === "dontAsk")
    ) {
      // Latest Pi applies --tools to dynamically registered extension tools
      // too. Exclude refused built-in & built-in-extension tools (including
      // `codemode`, `tool_search`, `powershell`, and MCP resource tools)
      // without hiding Cognia's MCP projection.
      for (const name of PI_ALL_RUNTIME_TOOLS) {
        if (!floor.includes(name)) excludedTools.add(name)
      }
    } else if (floor.length > 0) {
      args.push("--tools", floor.join(","))
    } else if (options.permissionMode === "dontAsk") {
      // `dontAsk` with an empty pre-approval list and no MCP servers must
      // enforce a process-level zero-tool floor rather than leaving Pi's
      // default built-ins active.
      args.push("--no-tools")
      usedNoTools = true
    }

    if (isGatewayTask && !usedNoTools) {
      excludedTools.add("codemode")
    }
    if (excludedTools.size > 0) {
      args.push("--exclude-tools", [...excludedTools].join(","))
    }

    // Plugin Pi packages the agent opted into (ADR-0210), in reference order
    // and before Cognia's own extension, so Cognia's interception is still the
    // last `-e` Pi loads.
    for (const entry of packages.extensions) args.push("-e", entry)

    // `-e` still loads under `--no-extensions`, which is exactly what makes
    // isolation workable: the user's stack stays off while Cognia's own
    // interception stays on.
    args.push("-e", extension)

    return args
  }

  /**
   * Resolve this agent's opted-in plugin Pi packages for one session start.
   *
   * Any failure becomes a typed {@link PiPackageUnavailableError} and the
   * session does not start.
   */
  private async resolveSessionPackages(
    refs: string[],
    cwd: string | undefined
  ): Promise<SessionPackages> {
    // An isolated launch hides the user's home from the sandbox, and the
    // plugin store lives under it; the wrapper therefore refuses to mount any
    // package root for such a spawn. Say so here, instead of letting Pi fail
    // to find the extension file after the process is already up.
    if (isIsolatedLaunch(this._config?.process?.env)) {
      throw new PiPackageUnavailableError(
        refs[0],
        "isolated-launch",
        "Isolated agents cannot load plugin Pi packages: the plugin store lives under the hidden home directory."
      )
    }
    let resolved: PiHostedPackage[]
    try {
      const agentDir = this._config?.process?.env?.PI_CODING_AGENT_DIR
      resolved = await this.resolvePiPackages(refs, {
        cwd,
        extensionPolicy: this.extensionPolicy(),
        ...(agentDir ? { piAgentDirOverride: agentDir } : {}),
      })
    } catch (error) {
      if (error instanceof PiPackageUnavailableError) throw error
      const ref =
        error && typeof error === "object" && typeof (error as { ref?: unknown }).ref === "string"
          ? (error as { ref: string }).ref
          : refs[0]
      const code =
        error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "resolution-failed"
      throw new PiPackageUnavailableError(
        ref,
        code,
        error instanceof Error ? error.message : String(error)
      )
    }
    const missing = refs.filter((ref) => !resolved.some((pkg) => pkg.ref === ref))
    if (missing.length > 0) {
      throw new PiPackageUnavailableError(
        missing[0],
        "not-found",
        `Pi package ${missing[0]} could not be resolved for this session.`
      )
    }
    const running = this.versionVerdict?.version
    const installed = running ? parseSemver(running) : undefined
    for (const pkg of resolved) {
      const minimum = pkg.minPiVersion ? parseSemver(pkg.minPiVersion) : undefined
      if (installed && minimum && compareSemver(installed, minimum) < 0) {
        throw new PiPackageUnavailableError(
          pkg.ref,
          "pi-version",
          `Pi package ${pkg.ref} requires Pi ${minimum.raw} or newer; this host runs ${installed.raw}.`,
          { version: minimum.raw, installed: installed.raw }
        )
      }
    }
    return { refs, ...combinePiHostedPackages(resolved) }
  }

  /**
   * Absolute path of the bundled Cognia Pi extension, if one has been verified.
   *
   * Two sources, in order: the path a host resolver already verified and stored
   * on the config (the CLI does this in `external-agent-session.ts`), or the
   * verdict this adapter fetched from its host in `connect()`.
   *
   * Note there is no `process.env.COGNIA_PI_EXTENSION_PATH` fallback any more.
   * Reading it here bypassed the digest check entirely: an env var could point
   * the session at any file and that file would then be the thing enforcing
   * Pi's permission matrix. The override still exists for development, but it
   * is honoured by the *resolver* (which then hashes what it found), not here.
   */
  /**
   * Which extensions Pi loads alongside ours.
   *
   * Read in two places that must agree: the argv builder, which turns it into
   * Pi's isolation flags, and the handshake budget, which has to allow for
   * whatever those flags let start first.
   */
  private extensionPolicy(): PiExtensionPolicy {
    return resolvePiExtensionPolicy(this._config?.metadata?.piExtensionPolicy)
  }

  private shellGuardPath(): string | undefined {
    // A metadata string is not integrity evidence. Unlike the legacy main
    // extension override, the new shell surface requires the host's verdict.
    return this.extensionVerdict?.status === "ok" ? this.extensionVerdict.shellGuardPath : undefined
  }

  private extensionPath(): string | undefined {
    const configured = this._config?.metadata?.piExtensionPath as string | undefined
    if (configured) return configured
    return this.extensionVerdict?.status === "ok" ? this.extensionVerdict.path : undefined
  }

  /**
   * Refuse the session unless a verified extension is available.
   *
   * This is `PI_EXTENSION_REQUIRED`: the constant the old comment promised and
   * the code never had. Previously `startSession` guarded the handshake with
   * `if (this.extensionPath())`, so the *absence* of an extension skipped the
   * gate rather than tripping it — the one case that matters most, because Pi
   * ships no permission prompts of its own and its native `edit`/`write`/`bash`
   * tools run with the full rights of the process when nothing intercepts them.
   */
  private assertExtensionReady(): string {
    const path = this.extensionPath()
    if (path) return path
    throw new PiExtensionUnavailableError(
      this.extensionVerdict
        ? piExtensionVerdictReason(this.extensionVerdict)
        : "The Cognia Pi extension has not been verified on this host"
    )
  }

  /**
   * Atomically reserve one process slot on the shared host pool, closing the
   * least-recently-used idle process when at the adapter or per-host capacity.
   */
  private async acquireProcessSlot(
    generation: number,
    sessionId: string,
    startEpoch: number
  ): Promise<() => void> {
    const pool = getHostProcessPool(this.processHost)
    const previous = pool.queue
    let releaseQueue!: () => void
    pool.queue = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    await previous
    try {
      for (;;) {
        this.ensureSessionOpen(sessionId, generation, startEpoch)
        const adapterActive = this.processes.size + this.reservedSlots
        let hostActive = pool.reserved
        for (const peer of pool.adapters) {
          hostActive += peer.processes.size
        }
        const hostLimit = this.hasCustomMaxProcesses
          ? Math.max(PI_MAX_CONCURRENT_PROCESSES, this.maxProcesses)
          : PI_MAX_CONCURRENT_PROCESSES
        if (adapterActive < this.maxProcesses && hostActive < hostLimit) {
          this.reservedSlots++
          pool.reserved++
          pool.adapters.add(this)
          let released = false
          return () => {
            if (released) return
            released = true
            this.reservedSlots = Math.max(0, this.reservedSlots - 1)
            pool.reserved = Math.max(0, pool.reserved - 1)
            this.syncHostPoolMembership()
          }
        }
        const candidateAdapters =
          adapterActive >= this.maxProcesses ? [this] : [...pool.adapters, this]
        const seenAdapters = new Set<PiRpcClientAdapter>()
        const idle: Array<{ owner: PiRpcClientAdapter; record: PiProcess }> = []
        for (const owner of candidateAdapters) {
          if (seenAdapters.has(owner)) continue
          seenAdapters.add(owner)
          for (const record of owner.processes.values()) {
            if (
              !record.starting &&
              !owner.isProcessActive(record) &&
              !record.closing &&
              !record.retiring
            ) {
              idle.push({ owner, record })
            }
          }
        }
        idle.sort((a, b) => a.record.lastUsedAt - b.record.lastUsedAt)
        if (idle.length === 0) {
          throw new PiResourceLimitError(
            adapterActive >= this.maxProcesses ? this.maxProcesses : hostLimit
          )
        }
        await idle[0].owner.evictIdleSession(idle[0].record.piSessionId)
      }
    } finally {
      releaseQueue()
    }
  }

  private async evictIdleSession(sessionId: string): Promise<void> {
    this.evictedSessions.add(sessionId)
    await this.closeSessionInternal(sessionId)
  }

  private async closeRecord(sessionId: string, record: PiProcess): Promise<void> {
    if (record.closing) return record.closing
    record.closing = this.disposeSession(sessionId, record)
    try {
      await record.closing
    } finally {
      record.closing = undefined
    }
  }

  private async closeSessionInternal(sessionId: string): Promise<void> {
    const record = this.processes.get(sessionId)
    if (!record) return
    await this.closeRecord(sessionId, record)
  }

  async closeSession(sessionId: string): Promise<void> {
    this.evictedSessions.delete(sessionId)
    this.shellAbortedSessions.delete(sessionId)
    this.sessionListeners.delete(sessionId)
    const inFlight = this.sessionRestarts.get(sessionId) ?? this.startingSessions.get(sessionId)
    if (this.processes.has(sessionId) || inFlight) {
      this.sessionEpoch.set(sessionId, (this.sessionEpoch.get(sessionId) ?? 0) + 1)
    }
    await this.closeSessionInternal(sessionId)
    if (inFlight) {
      await inFlight.catch(() => undefined)
      await this.closeSessionInternal(sessionId)
    }
    this._sessions.delete(sessionId)
  }

  private async disposeSession(sessionId: string, record: PiProcess): Promise<void> {
    const session = this._sessions.get(sessionId)
    if (session && this.processes.get(sessionId) === record) {
      session.status = "closed"
      this._sessions.delete(sessionId)
    }
    record.disposing = true
    record.settleHandshake?.()
    // A close can arrive while the host is still materializing the process.
    // Wait for that boundary before killing so no child appears after teardown.
    await record.spawning?.catch(() => undefined)
    if (!record.exited) {
      // Ask Pi to stop cleanly first; a hard kill mid-tool-call can leave a
      // half-written file behind. Use a tighter grace budget when retiring a
      // process whose prompt ACK already timed out.
      const graceMs = record.retiring ? 500 : 5000
      try {
        const cleared = record.peer.sendCommand("clear_queue", {}, graceMs)
        const aborted = record.peer.sendCommand("abort", {}, graceMs)
        this.cancelPendingDialogs(sessionId, record)
        await withTimeout(Promise.all([cleared, aborted]), graceMs, undefined)
      } catch {
        // Already gone, or refused — the kill below is the real guarantee.
      }
    }
    this.cancelPendingDialogs(sessionId, record)
    record.peer.close("Session closed")
    this.finishQueues(record)

    if (!record.exited) {
      try {
        await this.processHost.kill(record.agentId)
      } catch (error) {
        if (!record.exited) throw error
      }
    }
    for (const off of record.unlisten.splice(0)) off()
    if (this.processes.get(sessionId) === record) {
      this.processes.delete(sessionId)
    }
    this.syncHostPoolMembership()
  }

  // ------------------------------------------------------------------ prompt

  async *prompt(
    sessionId: string,
    message: ExternalAgentMessage,
    options?: ExternalAgentExecutionOptions
  ): AsyncIterable<ExternalAgentEvent> {
    if (!promptInputPassesGate(message, this.outboundGate, { sessionId })) {
      throw new PiOutboundBlockedError()
    }
    const preparing = { sessionId, cancelled: options?.signal?.aborted ?? false }
    this.preparingTurns.add(preparing)
    try {
      const existingRecord = this.processes.get(sessionId)
      if (existingRecord?.retiring) {
        this.requireProcess(sessionId)
      }
      const currentOptions = existingRecord?.createOptions ?? this.sessionOptions.get(sessionId)
      if (currentOptions && options) {
        const nextOptions = { ...currentOptions }
        for (const key of [
          "systemPrompt",
          "instructionEnvelope",
          "briefMode",
          "context",
          "permissionMode",
          "allowedTools",
          "nativePolicy",
        ] as const) {
          if (options[key] !== undefined) Object.assign(nextOptions, { [key]: options[key] })
        }
        if (options.workingDirectory !== undefined) nextOptions.cwd = options.workingDirectory
        // The new process has to find the servers the turn names, not the ones
        // the session was started with.
        const servers = options.context?.custom?.mcpServers
        if (Array.isArray(servers)) nextOptions.mcpServers = servers
        if (JSON.stringify(nextOptions) !== JSON.stringify(currentOptions)) {
          // Pi has no RPC system-prompt setter. Resume its persisted conversation
          // in a fresh process so the next turn receives current instructions,
          // policy and MCP scopes before any model request is made.
          await this.resumeSession(sessionId, nextOptions)
        }
      }
      // Recovery is only before a new turn. Never replay a prompt whose tool
      // effects may already have reached the host before an unexpected exit.
      if (
        (this.processes.get(sessionId)?.exited && !this.processes.get(sessionId)?.retiring) ||
        this.sessionRestarts.has(sessionId) ||
        (!this.processes.has(sessionId) &&
          (this.evictedSessions.has(sessionId) || this.shellAbortedSessions.has(sessionId)))
      ) {
        await this.resumeSession(sessionId)
      }
    } finally {
      this.preparingTurns.delete(preparing)
    }
    if (preparing.cancelled || options?.signal?.aborted) {
      // A cancel that has returned must not be followed by the prompt.
      yield {
        type: "done",
        sessionId,
        timestamp: new Date(),
        success: false,
        stopReason: "cancelled",
      }
      return
    }
    const record = this.requireProcess(sessionId)
    if (record.busy || record.nativeRunning || record.shellRunning) {
      throw new Error(`Pi session ${sessionId} already has a turn in flight`)
    }
    const prompt = messageToPiPrompt(message)

    const queue = new EventQueue()
    const hasPermissionProfile = Boolean(
      (options as { inheritedRunAuthority?: { permissionProfile?: unknown } } | undefined)
        ?.inheritedRunAuthority?.permissionProfile
    )
    const turn: PiForegroundTurn = { queue, hasPermissionProfile, terminalDelivered: false }
    record.queues.add(queue)
    record.activeTurn = turn
    record.busy = true
    record.terminalDelivered = false
    this.requireSession(sessionId).status = "executing"
    record.lastUsedAt = Date.now()

    // Newer Pi acknowledges after extension/input preflight. A preflight can
    // itself wait for a dialog, so consume events while acceptance is pending.
    const runCount = record.nativeRunCount ?? 0
    const accepted = record.peer
      .sendCommand<{
        disposition?: "started" | "queued" | "handled"
      } | null>("prompt", prompt, options?.timeout ?? 60000)
      .then((response) => {
        if (this.processes.get(sessionId) !== record || record.retiring) return
        // Consumed commands have no agent_settled. Older versions omit data.
        if (response?.disposition === "handled" && (record.nativeRunCount ?? 0) === runCount) {
          // A handled command has no model usage of its own. Release its
          // consumer atomically: extension-triggered runs may start immediately
          // after this ACK and must belong to the out-of-band subscription.
          this.publishToTarget(record, turn, {
            type: "done",
            success: true,
            sessionId,
            timestamp: new Date(),
          })
          turn.terminalDelivered = true
          if (record.activeTurn === turn) record.terminalDelivered = true
        }
      })
    let acceptanceCleanup: Promise<void> | undefined
    let uncertainFailure: PiTurnDeliveryUncertainError | undefined
    void accepted.catch((error: unknown) => {
      const confirmedNotStarted =
        error instanceof PiRpcCommandRejectedError || error instanceof PiRpcCommandNotSentError
      const hasPendingDialog = [...this.pendingDialogs.values()].some(
        (dialog) => dialog.sessionId === sessionId
      )
      // Once a prompt may have been written to Pi without a confirmed rejection,
      // late frames from that turn have no per-turn id and would bleed into a
      // subsequent turn on the same process. Retire the process immediately.
      if (!confirmedNotStarted || hasPendingDialog) {
        record.retiring = true
        this.evictedSessions.delete(sessionId)
        this.cancelPendingDialogs(sessionId, record)
        acceptanceCleanup = this.closeRecord(sessionId, record)
        // The finally block propagates a failed cleanup and retains the retiring
        // guard. Attach a handler immediately while a consumer is still yielding.
        void acceptanceCleanup.catch(() => undefined)
      }
      if (!confirmedNotStarted) {
        const detail = error instanceof Error ? error.message : String(error)
        uncertainFailure = new PiTurnDeliveryUncertainError(sessionId, detail, { cause: error })
        queue.end(uncertainFailure)
        return
      }
      queue.end(error instanceof Error ? error : new Error(String(error)))
    })

    try {
      for await (const event of queue.drain()) {
        // Even an exceptionally fast run must not hide a rejected command.
        if (event.type === "done") await accepted
        yield event
        if (event.type === "done") return
      }
    } finally {
      let cleanupError: unknown
      try {
        await acceptanceCleanup
      } catch (error) {
        cleanupError = error
      } finally {
        if (record.activeTurn === turn) {
          record.activeTurn = undefined
          record.busy = false
        }
        const session = this._sessions.get(sessionId)
        if (session && session.status !== "closed")
          session.status =
            record.exited || record.retiring
              ? "error"
              : record.nativeRunning || record.activeTurn || record.deferredWhileSettling
                ? "executing"
                : "active"
        if (!record.nativeRunning) record.queuedInputs = undefined
        record.queues.delete(queue)
        record.lastUsedAt = Date.now()
      }
      if (cleanupError !== undefined) {
        if (uncertainFailure) {
          throw new PiTurnDeliveryUncertainError(
            sessionId,
            `${uncertainFailure.message} (process retirement failed: ${
              cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
            })`,
            { cause: new AggregateError([uncertainFailure, cleanupError], "Pi retirement failed") }
          )
        }
        throw cleanupError
      }
    }
  }

  private dispatchEvent(record: PiProcess, event: PiEvent): void {
    const sessionId = record.piSessionId
    if (this.processes.get(sessionId) !== record || record.retiring) return

    if (
      event.type === "extension_ui_request" &&
      event.method === "setStatus" &&
      event.statusText === "cognia-shell-guard-ready v1" &&
      this.shellGuardPath()
    ) {
      record.shellGuardReady = true
    }
    // Once `deferredWhileSettling` is active, the foreground turn has already
    // received `agent_settled` and is only waiting for its usage stats; any new
    // `agent_start` or events belong to the next (out-of-band) run.
    const eventTargetTurn =
      !record.deferredWhileSettling && record.activeTurn && !record.activeTurn.terminalDelivered
        ? record.activeTurn
        : undefined
    if (event.type === "agent_start") {
      record.nativeRunning = true
      record.nativeRunCount = (record.nativeRunCount ?? 0) + 1
      const session = this._sessions.get(sessionId)
      if (session) session.status = "executing"
      if (!eventTargetTurn) {
        const start: ExternalAgentEvent = {
          type: "session_start",
          sessionId,
          timestamp: new Date(),
        }
        if (record.deferredWhileSettling) {
          record.deferredWhileSettling.push({ event: start, targetTurn: undefined })
        } else {
          this.publishToTarget(record, undefined, start)
        }
      }
    }
    if (event.type === "agent_settled") {
      record.nativeRunning = false
    }
    if (event.type === "thinking_level_changed" && typeof event.level === "string") {
      record.createOptions.metadata = {
        ...record.createOptions.metadata,
        reasoningEffort: event.level,
      }
    }
    if (event.type === "session_info_changed") {
      const session = this._sessions.get(sessionId)
      if (session) {
        session.metadata = {
          ...session.metadata,
          title: typeof event.name === "string" ? event.name : undefined,
        }
      }
    }
    if (isCogniaHandshake(event)) {
      record.shellInterception =
        record.shellGuardReady === true &&
        typeof event.statusText === "string" &&
        /user-bash=1|cognia-ready v3\b/.test(event.statusText)
      record.settleHandshake?.()
    }
    if (event.type === "message_start" && record.queuedInputs) {
      const message = event.message as { role?: string; content?: unknown } | undefined
      if (message?.role === "user") {
        const blocks = Array.isArray(message.content) ? message.content : []
        const text =
          typeof message.content === "string"
            ? message.content
            : blocks
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n")
        const images = blocks
          .filter((block) => block.type === "image")
          .map((block) => ({ data: block.data, mimeType: block.mimeType }))
        for (const inputs of [record.queuedInputs.steering, record.queuedInputs.followUp]) {
          const index = inputs.findIndex(
            (input) =>
              input.text === text && JSON.stringify(input.images ?? []) === JSON.stringify(images)
          )
          if (index >= 0) {
            inputs.splice(index, 1)
            break
          }
        }
      }
    }
    const mapped = mapPiEvent(event, {
      sessionId,
      streamState: record.streamState,
      toolPolicy: record.toolPolicy,
    })
    for (const canonical of mapped) {
      if (canonical.type === "extension_ui_update") {
        record.extensionUi = reduceExternalAgentUiState(record.extensionUi, canonical)
        const session = this._sessions.get(sessionId)
        if (session) session.metadata = { ...session.metadata, extensionUi: record.extensionUi }
      }
      if (canonical.type === "elicitation_request" || canonical.type === "permission_request") {
        const method = String(event.method)
        const timeout =
          typeof event.timeout === "number" && Number.isFinite(event.timeout) && event.timeout > 0
            ? event.timeout
            : undefined
        this.pendingDialogs.set(canonical.request.id, {
          sessionId,
          method,
          options: Array.isArray(event.options)
            ? event.options.filter((value): value is string => typeof value === "string")
            : undefined,
          expiresAt: timeout === undefined ? undefined : Date.now() + timeout,
        })
        if (record.cancelPromise || record.disposing || record.closing || record.exited) {
          this.cancelPendingDialogs(sessionId, record)
          continue
        }
        // Never short-circuit auto-approval when managed PreToolUse hooks or
        // an inherited permission profile must evaluate the request first.
        if (
          canonical.type === "permission_request" &&
          !canonical.request.hookCheck &&
          !this._config?.hookChecks &&
          !eventTargetTurn?.hasPermissionProfile &&
          (Boolean(eventTargetTurn) || this.sessionListenerCount(sessionId) === 0) &&
          this.approvalPolicy(this._config ?? undefined, canonical.request) === "approve"
        ) {
          void this.respondToPermission(sessionId, {
            requestId: canonical.request.id,
            granted: true,
          }).catch(() => undefined)
          continue
        }
      }
      if (canonical.type === "done") {
        this.cancelPendingDialogs(sessionId, record)
        if (record.deferredWhileSettling) {
          record.deferredWhileSettling.push({ event: canonical, targetTurn: eventTargetTurn })
          continue
        }
        record.deferredWhileSettling = []
        void this.emitSettledWithUsage(sessionId, record, canonical, eventTargetTurn)
        continue
      }
      if (record.deferredWhileSettling) {
        record.deferredWhileSettling.push({ event: canonical, targetTurn: eventTargetTurn })
        continue
      }
      this.publishToTarget(record, eventTargetTurn, canonical)
    }
  }

  /**
   * Attach the turn's usage to `done`, then release it strictly to the turn
   * owner (`targetTurn`) that was active when `agent_settled` arrived.
   */
  private async emitSettledWithUsage(
    sessionId: string,
    record: PiProcess,
    done: ExternalAgentEvent & { type: "done" },
    targetTurn: PiForegroundTurn | undefined
  ): Promise<void> {
    const tokenUsage = await this.readSessionUsage(sessionId)
    if (record.retiring || record.exited || this.processes.get(sessionId) !== record) return
    if (tokenUsage) {
      this.publishToTarget(record, targetTurn, {
        type: "usage_update",
        sessionId,
        timestamp: new Date(),
        used: tokenUsage.contextTokens ?? tokenUsage.totalTokens,
        size: tokenUsage.modelContextWindow ?? 0,
      })
    }
    const settled = tokenUsage ? { ...done, tokenUsage } : done
    this.unpersistedSessions.delete(sessionId)
    this.publishToTarget(record, targetTurn, settled)
    if (targetTurn) {
      targetTurn.terminalDelivered = true
      if (record.activeTurn === targetTurn) record.terminalDelivered = true
    }
    const deferred = record.deferredWhileSettling ?? []
    record.deferredWhileSettling = undefined
    for (let i = 0; i < deferred.length; i++) {
      const { event, targetTurn: nextTarget } = deferred[i]
      if (event.type === "done") {
        record.deferredWhileSettling = deferred.slice(i + 1)
        void this.emitSettledWithUsage(sessionId, record, event, nextTarget)
        return
      }
      this.publishToTarget(record, nextTarget, event)
    }
    const session = this._sessions.get(sessionId)
    if (
      session &&
      session.status !== "closed" &&
      !record.exited &&
      !record.retiring &&
      !record.activeTurn &&
      !record.nativeRunning
    ) {
      session.status = "active"
    }
  }

  private dispatchError(record: PiProcess, error: string, code?: string): void {
    const sessionId = record.piSessionId
    if (this.processes.get(sessionId) !== record || record.retiring) return
    const session = this._sessions.get(sessionId)
    if (session && record.exited) session.status = "error"
    this.publishSessionEvent(record, {
      type: "error",
      error,
      ...(code ? { code } : {}),
      sessionId,
      timestamp: new Date(),
    })
  }

  private finishQueues(record: PiProcess): void {
    for (const queue of record.queues) queue.end()
    record.queues.clear()
    record.activeTurn = undefined
    record.busy = false
    record.nativeRunning = false
  }

  /**
   * The turn's usage, and the session's mirror of it.
   *
   * Returns `undefined` rather than throwing: usage is reporting, not
   * correctness, and a stats query that fails must never fail a turn that
   * succeeded.
   */
  private async readSessionUsage(sessionId: string): Promise<ExternalAgentTokenUsage | undefined> {
    const session = this._sessions.get(sessionId)
    const record = this.processes.get(sessionId)
    if (!session || !record || record.exited) return undefined
    try {
      const stats = await record.peer.sendCommand<PiSessionStats>("get_session_stats")
      const tokenUsage = piStatsToTokenUsage(stats)
      const baseline = record.usageBaseline
      record.usageBaseline = tokenUsage
      session.tokenUsage = tokenUsage
      session.lastActivityAt = new Date()
      if (!tokenUsage || !baseline) return undefined
      return {
        ...tokenUsage,
        promptTokens: Math.max(0, tokenUsage.promptTokens - baseline.promptTokens),
        completionTokens: Math.max(0, tokenUsage.completionTokens - baseline.completionTokens),
        totalTokens: Math.max(0, tokenUsage.totalTokens - baseline.totalTokens),
        cacheReadTokens:
          tokenUsage.cacheReadTokens === undefined
            ? undefined
            : Math.max(0, tokenUsage.cacheReadTokens - (baseline.cacheReadTokens ?? 0)),
        cacheWriteTokens:
          tokenUsage.cacheWriteTokens === undefined
            ? undefined
            : Math.max(0, tokenUsage.cacheWriteTokens - (baseline.cacheWriteTokens ?? 0)),
        ...(tokenUsage.providerCost
          ? {
              providerCost: {
                amount: Math.max(
                  0,
                  tokenUsage.providerCost.amount - (baseline.providerCost?.amount ?? 0)
                ),
              },
            }
          : {}),
      }
    } catch {
      // The next successful query restores the baseline without attributing
      // multiple unobserved turns to a single result.
      record.usageBaseline = undefined
      return undefined
    }
  }

  // ------------------------------------------------------------- turn control

  async cancel(sessionId: string): Promise<void | ExternalAgentSessionInputQueue> {
    for (const turn of this.preparingTurns) if (turn.sessionId === sessionId) turn.cancelled = true
    const record = this.processes.get(sessionId)
    if (!record || record.exited || record.disposing) return
    if (record.cancelPromise) return record.cancelPromise
    // Send abort before releasing dialogs so a denied tool cannot start another
    // turn in the gap. Do not await it: Pi waits for the blocked hook to unwind.
    // Pi resumes queued inputs after abort unless clear_queue precedes it.
    // Write both before releasing a blocking dialog; stdin preserves this order.
    const run = (async () => {
      const cleared = this.clearQueueForRecord(sessionId, record)
      const aborted = record.peer.sendCommand("abort")
      this.cancelPendingDialogs(sessionId, record)
      try {
        const [queue] = await Promise.all([cleared, aborted])
        return queue
      } catch (error) {
        if (
          error instanceof PiRpcCommandTimeoutError &&
          !record.exited &&
          (record.busy || record.nativeRunning)
        ) {
          record.retiring = true
          this.evictedSessions.delete(sessionId)
          this.cancelPendingDialogs(sessionId, record)
          await this.closeRecord(sessionId, record).catch(() => undefined)
        }
        throw error
      }
    })()
    record.cancelPromise = run
    try {
      return await run
    } finally {
      if (record.cancelPromise === run) record.cancelPromise = undefined
    }
  }

  /** Deliver a message into a live turn (Pi's `steer`). */
  async steerTurn(sessionId: string, message: string): Promise<void> {
    if (!this.outboundGate(message)) throw new PiOutboundBlockedError()
    const record = this.requireProcess(sessionId)
    await record.peer.sendCommand("steer", { message })
  }

  private sessionListenerCount(sessionId: string): number {
    return this.sessionListeners.get(sessionId)?.size ?? 0
  }

  subscribeSessionEvents(
    sessionId: string,
    listener: (event: ExternalAgentEvent) => void
  ): () => void {
    this.requireProcess(sessionId)
    let listeners = this.sessionListeners.get(sessionId)
    if (!listeners) {
      listeners = new Set()
      this.sessionListeners.set(sessionId, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.sessionListeners.get(sessionId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.sessionListeners.delete(sessionId)
    }
  }

  private publishToTarget(
    record: PiProcess,
    targetTurn: PiForegroundTurn | undefined,
    event: ExternalAgentEvent
  ): void {
    if (targetTurn && !targetTurn.terminalDelivered) {
      targetTurn.queue.push(event)
    } else {
      const listeners = this.sessionListeners.get(record.piSessionId)
      if (!listeners) return
      for (const listener of [...listeners]) listener(event)
    }
  }

  private publishSessionEvent(record: PiProcess, event: ExternalAgentEvent): void {
    const targetTurn =
      record.activeTurn && !record.activeTurn.terminalDelivered ? record.activeTurn : undefined
    this.publishToTarget(record, targetTurn, event)
  }

  async refreshSessionCommands(sessionId: string): Promise<AcpAvailableCommand[]> {
    const record = this.requireProcess(sessionId)
    const result = await record.peer.sendCommand<{
      commands?: Array<{ name: string; description?: string; source?: string }>
    }>("get_commands")
    const commands = (result.commands ?? []).filter(
      (command) => typeof command.name === "string" && command.name.length > 0
    )
    record.commandSources = new Map(commands.map((command) => [command.name, command.source ?? ""]))
    const normalized = commands.map((command) => ({
      name: command.name,
      description: command.description ?? "",
      input: { hint: "" },
      supportsDuringExecution: command.source === "extension",
    }))
    const session = this.requireSession(sessionId)
    session.metadata = { ...session.metadata, availableCommands: normalized }
    this.publishSessionEvent(record, {
      type: "commands_update",
      sessionId,
      timestamp: new Date(),
      commands: normalized,
    })
    return normalized
  }

  async executeSessionCommand(
    sessionId: string,
    command: string
  ): Promise<ExternalAgentSessionInputAcceptance> {
    if (!this.outboundGate(command)) throw new PiOutboundBlockedError()
    const record = this.requireProcess(sessionId)
    if (
      !(record.busy && !record.terminalDelivered) &&
      !(record.nativeRunning && this.sessionListenerCount(sessionId) > 0)
    )
      throw new Error(
        "Pi live commands require an active turn; use the normal prompt flow while idle"
      )
    const name = /^\/([^\s]+)(?:\s|$)/.exec(command)?.[1]
    // Only registered extensions are guaranteed to be handled without starting
    // a competing agent run. Templates and skills use the ordinary prompt flow.
    if (!name || record.commandSources?.get(name) !== "extension")
      throw new Error("Pi command must be an advertised extension command")
    // Snapshot dialogs already open for the active foreground turn so a cleanly
    // rejected live command does not mistake a foreground tool approval for an
    // orphaned command preflight dialog.
    const existingDialogIds = new Set(
      [...this.pendingDialogs.entries()]
        .filter(([, dialog]) => dialog.sessionId === sessionId)
        .map(([id]) => id)
    )
    try {
      const result = await record.peer.sendCommand<{ disposition?: string }>(
        "prompt",
        {
          message: command,
        },
        60000
      )
      if (result.disposition !== "handled")
        throw new Error("Pi extension command unexpectedly started an agent run")
    } catch (error) {
      const confirmedNotStarted =
        error instanceof PiRpcCommandRejectedError || error instanceof PiRpcCommandNotSentError
      const openedNewDialog = [...this.pendingDialogs.entries()].some(
        ([id, dialog]) => dialog.sessionId === sessionId && !existingDialogIds.has(id)
      )
      if (!confirmedNotStarted || openedNewDialog) {
        record.retiring = true
        this.evictedSessions.delete(sessionId)
        this.cancelPendingDialogs(sessionId, record)
        await this.closeRecord(sessionId, record)
      }
      throw error
    }
    // Command succeeded; refreshing advertised commands is best-effort and must
    // never retire the live turn on a transient `get_commands` error/timeout.
    await this.refreshSessionCommands(sessionId).catch(() => undefined)
    return { disposition: "handled", mode: "steer" }
  }

  async enqueueSessionInput(
    sessionId: string,
    input: ExternalAgentSessionInput,
    mode: ExternalAgentSessionInputMode
  ): Promise<ExternalAgentSessionInputAcceptance> {
    if (!this.outboundGate(input)) throw new PiOutboundBlockedError()
    if (mode !== "steer" && mode !== "follow_up") throw new Error("Unknown session input mode")
    const record = this.requireProcess(sessionId)
    // Pi can queue input while idle but cannot start an owned consumer for it.
    // Require the existing turn to own all events generated by queued work.
    if (
      !(record.busy && !record.terminalDelivered) &&
      !(record.nativeRunning && this.sessionListenerCount(sessionId) > 0)
    )
      throw new Error("Pi queued input requires an active turn")
    const message: ExternalAgentMessage = {
      id: this.generateMessageId(),
      role: "user",
      timestamp: new Date(),
      content: [
        { type: "text", text: input.text },
        ...(input.images ?? []).map((image) => ({
          type: "image" as const,
          source: { type: "base64" as const, data: image.data, mediaType: image.mimeType },
        })),
      ],
    }
    if (!promptInputPassesGate(message, this.outboundGate, { sessionId }))
      throw new PiOutboundBlockedError()
    record.queuedInputs ??= { steering: [], followUp: [] }
    const pending = record.queuedInputs[mode === "steer" ? "steering" : "followUp"]
    const queuedInput = structuredClone(input)
    pending.push(queuedInput)
    // Acceptance can time out after Pi queued the input. Keep its images
    // until clear_queue confirms what remains, or the owned turn settles; drop
    // immediately only when Pi confirms the input was never queued.
    let result: { disposition?: "queued" | "handled" } | undefined
    try {
      result = await record.peer.sendCommand<{ disposition?: "queued" | "handled" }>(
        mode,
        messageToPiPrompt(message)
      )
    } catch (error) {
      if (error instanceof PiRpcCommandRejectedError || error instanceof PiRpcCommandNotSentError) {
        const index = pending.indexOf(queuedInput)
        if (index >= 0) pending.splice(index, 1)
      }
      throw error
    }
    const disposition = result?.disposition ?? "queued"
    if (disposition === "handled") {
      const index = pending.indexOf(queuedInput)
      if (index >= 0) pending.splice(index, 1)
    }
    return { mode, disposition }
  }

  private async clearQueueForRecord(
    sessionId: string,
    record: PiProcess
  ): Promise<ExternalAgentSessionInputQueue> {
    const result = await record.peer.sendCommand<{ steering?: string[]; followUp?: string[] }>(
      "clear_queue"
    )
    const restore = (
      texts: string[],
      cached: ExternalAgentSessionInput[]
    ): ExternalAgentSessionInput[] =>
      texts.map((text) => {
        const index = cached.findIndex((input) => input.text === text)
        return index < 0 ? { text } : cached.splice(index, 1)[0]
      })
    const restored = {
      steering: restore(result?.steering ?? [], record.queuedInputs?.steering ?? []),
      followUp: restore(result?.followUp ?? [], record.queuedInputs?.followUp ?? []),
    }
    record.queuedInputs = undefined
    const session = this._sessions.get(sessionId)
    if (session) session.metadata = { ...session.metadata, clearedInputQueue: restored }
    return restored
  }

  async clearSessionInputQueue(sessionId: string): Promise<ExternalAgentSessionInputQueue> {
    return this.clearQueueForRecord(sessionId, this.requireProcess(sessionId))
  }

  async setSessionQueuePolicy(
    sessionId: string,
    policy: ExternalAgentSessionQueuePolicy
  ): Promise<void> {
    const record = this.requireProcess(sessionId)
    for (const [key, command] of [
      ["steering", "set_steering_mode"],
      ["followUp", "set_follow_up_mode"],
    ] as const) {
      const mode = policy[key]
      if (mode === undefined) continue
      if (mode !== "all" && mode !== "one-at-a-time")
        throw new Error("Unknown session queue policy")
      await record.peer.sendCommand(command, { mode })
    }
    const session = this.requireSession(sessionId)
    session.metadata = {
      ...session.metadata,
      queuePolicy: { ...(session.metadata?.queuePolicy as object), ...policy },
    }
  }

  async setSessionRuntimeControls(
    sessionId: string,
    controls: ExternalAgentSessionRuntimeControls
  ): Promise<void> {
    const record = this.requireProcess(sessionId)
    for (const [key, command] of [
      ["autoCompaction", "set_auto_compaction"],
      ["autoRetry", "set_auto_retry"],
    ] as const) {
      if (controls[key] === undefined) continue
      if (typeof controls[key] !== "boolean")
        throw new Error("Session runtime controls require booleans")
      await record.peer.sendCommand(command, { enabled: controls[key] })
    }
    const session = this.requireSession(sessionId)
    session.metadata = {
      ...session.metadata,
      runtimeControls: { ...(session.metadata?.runtimeControls as object), ...controls },
    }
  }

  async getSessionRuntimeState(sessionId: string): Promise<ExternalAgentSessionRuntimeState> {
    const record = this.requireProcess(sessionId)
    const state = await record.peer.sendCommand<{
      steeringMode?: "all" | "one-at-a-time"
      followUpMode?: "all" | "one-at-a-time"
      autoCompactionEnabled?: boolean
      pendingMessageCount?: number
    }>("get_state")
    const saved = this.requireSession(sessionId).metadata?.runtimeControls as
      ExternalAgentSessionRuntimeControls | undefined
    return {
      queuePolicy: { steering: state.steeringMode, followUp: state.followUpMode },
      controls: { ...saved, autoCompaction: state.autoCompactionEnabled },
      pendingInputCount: state.pendingMessageCount,
    }
  }

  async abortSessionRetry(sessionId: string): Promise<void> {
    await this.requireProcess(sessionId).peer.sendCommand("abort_retry")
  }

  async getSessionEntries(sessionId: string, since?: string): Promise<ExternalAgentSessionEntry[]> {
    const result = await this.requireProcess(sessionId).peer.sendCommand<{
      entries?: Record<string, unknown>[]
    }>("get_entries", since ? { since } : {})
    return (result.entries ?? []).map(normalizePiSessionEntry)
  }

  async getSessionTree(
    sessionId: string
  ): Promise<{ roots: ExternalAgentSessionTreeNode[]; leafId: string | null }> {
    const result = await this.requireProcess(sessionId).peer.sendCommand<{
      tree: PiSessionTreeNode[]
      leafId: string | null
    }>("get_tree")
    const normalize = (node: PiSessionTreeNode): ExternalAgentSessionTreeNode => ({
      entry: normalizePiSessionEntry(node.entry),
      children: node.children.map(normalize),
    })
    return { roots: result.tree.map(normalize), leafId: result.leafId }
  }

  async renameSession(sessionId: string, name: string): Promise<void> {
    if (!this.outboundGate(name)) throw new PiOutboundBlockedError()
    if (!name.trim()) throw new Error("Session name cannot be empty")
    await this.requireProcess(sessionId).peer.sendCommand("set_session_name", { name })
    const session = this.requireSession(sessionId)
    session.metadata = { ...session.metadata, title: name }
  }

  async exportSessionHtml(sessionId: string): Promise<{ path: string }> {
    const record = this.requireProcess(sessionId)
    const result = await record.peer.sendCommand<{ path: string }>("export_html")
    return { path: resolveAgainstCwd(record.cwd, result.path) }
  }

  async executeSessionShell(
    sessionId: string,
    command: string,
    options: ExternalAgentSessionShellOptions
  ): Promise<ExternalAgentSessionShellResult> {
    if (!this.outboundGate(command)) throw new PiOutboundBlockedError()
    const record = this.requireProcess(sessionId)
    if (!record.shellInterception || !hasSessionOperations(this.versionVerdict))
      throw new Error("Pi shell requires the Cognia user-bash interception extension")
    if (record.busy || record.nativeRunning) throw new Error("Pi shell requires an idle session")
    if (record.shellRunning) throw new Error("Pi shell command is already running")
    record.shellStopped = false
    record.shellRunning = true
    const unsubscribe = this.subscribeSessionEvents(sessionId, (event) => {
      if (event.type !== "permission_request") return
      // ExternalAgentManager already ran managed PreToolUse hooks before
      // entering `executeSessionShell` (and suppresses its own out-of-band
      // handler for shell approvals), so hook-check asks and configured
      // auto-approvals resolve without popping an unexpected manual prompt.
      if (
        event.request.hookCheck ||
        this.approvalPolicy(this._config ?? undefined, event.request) === "approve"
      ) {
        void this.respondToPermission(sessionId, {
          requestId: event.request.id,
          granted: true,
        }).catch(() => undefined)
        return
      }
      void Promise.resolve()
        .then(() => options.onPermissionRequest(event.request))
        .then((response) =>
          this.respondToPermission(sessionId, { ...response, requestId: event.request.id })
        )
        .catch(() =>
          this.respondToPermission(sessionId, { requestId: event.request.id, granted: false })
        )
    })
    try {
      const result = await record.peer.sendCommand<{
        output: string
        exitCode?: number
        cancelled: boolean
        truncated: boolean
        fullOutputPath?: string
        fullOutputError?: string
      }>("bash", { command, excludeFromContext: options.excludeFromContext ?? false }, 120000)
      return {
        output: result.output,
        exitCode: result.exitCode ?? null,
        cancelled: result.cancelled,
        truncated:
          result.truncated || result.output.startsWith("[Earlier shell output truncated]\n"),
        ...(typeof result.fullOutputPath === "string" && result.fullOutputPath
          ? { fullOutputPath: result.fullOutputPath }
          : {}),
        ...(typeof result.fullOutputError === "string" && result.fullOutputError
          ? { fullOutputError: result.fullOutputError }
          : {}),
      }
    } catch (error) {
      if (record.shellStopped)
        return { output: "", exitCode: null, cancelled: true, truncated: false }
      // A timed-out RPC is not proof that the shell stopped. Retire the process
      // before releasing ownership so a subsequent prompt cannot race its effects.
      await this.closeSession(sessionId)
      throw error
    } finally {
      unsubscribe()
      record.shellRunning = false
    }
  }

  async abortSessionShell(sessionId: string): Promise<void | ExternalAgentSessionShellAbortResult> {
    const record = this.requireProcess(sessionId)
    if (!record.shellRunning) return
    // abort_bash only reaches shells whose controller Pi already installed.
    // Retiring the process also cancels approved hooks still awaiting import.
    const aborted = record.peer.sendCommand("abort_bash", {}, 5000)
    void aborted.catch(() => undefined)
    this.cancelPendingDialogs(sessionId, record)
    record.shellStopped = true
    try {
      await this.processHost.kill(record.agentId)
    } catch (error) {
      record.shellStopped = false
      throw error
    }
    record.exited = true
    record.peer.close("Pi shell stopped")
    this.finishQueues(record)
    for (const off of record.unlisten.splice(0)) off()
    if (this.processes.get(sessionId) === record) {
      this.processes.delete(sessionId)
    }
    this.shellAbortedSessions.add(sessionId)
    this.syncHostPoolMembership()
    const session = this._sessions.get(sessionId)
    if (session) session.status = "idle"
    return { resumeRequired: true }
  }

  async getSessionOperationCapabilities(
    sessionId: string
  ): Promise<Partial<ExternalAgentSessionOperationCapabilities>> {
    const record = this.requireProcess(sessionId)
    const currentContract = hasSessionOperations(this.versionVerdict)
    // Older accepted Pi releases keep their original integration, but do not
    // acquire an unverified claim for APIs only exercised against 1.0.2.
    const extensions: Partial<ExternalAgentSessionOperationCapabilities> = currentContract
      ? {}
      : Object.fromEntries(
          [
            "commandExecution",
            "inputQueue",
            "clearQueue",
            "queuePolicy",
            "runtimeControls",
            "runtimeState",
            "abortRetry",
            "entries",
            "tree",
            "clone",
            "rename",
            "exportHtml",
          ].map((operation) => [operation, "unknown"])
        )
    return {
      ...extensions,
      backgroundTurns: currentContract ? "supported" : "unknown",
      forkAtEntry: currentContract ? "supported" : "unknown",
      shell: currentContract && record.shellInterception ? "supported" : "unsupported",
      abortShell: currentContract && record.shellInterception ? "supported" : "unsupported",
    }
  }

  private async refreshSessionIdentity(previousId: string): Promise<ExternalAgentSession> {
    const generation = this.connectionGeneration
    const startEpoch = this.sessionEpoch.get(previousId) ?? 0
    const record = this.requireProcess(previousId)
    const state = await record.peer.sendCommand<{ sessionId: string; sessionName?: string }>(
      "get_state"
    )
    this.ensureSessionOpen(previousId, generation, startEpoch)
    if (
      record.disposing ||
      record.closing ||
      record.exited ||
      this.processes.get(previousId) !== record
    )
      throw new Error("Pi session closed during fork")
    if (!state.sessionId) throw new Error("Pi did not return the forked session identity")
    const session = this.requireSession(previousId)
    if (state.sessionId !== previousId) {
      if (this.processes.has(state.sessionId))
        throw new Error("Pi returned an already active session identity")
      this.processes.delete(previousId)
      this._sessions.delete(previousId)
      this.sessionOptions.delete(previousId)
      const listeners = this.sessionListeners.get(previousId)
      if (listeners) {
        this.sessionListeners.delete(previousId)
        this.sessionListeners.set(state.sessionId, listeners)
      }
      record.piSessionId = state.sessionId
      session.id = state.sessionId
      this.processes.set(session.id, record)
      this._sessions.set(session.id, session)
      this.sessionOptions.set(session.id, record.createOptions)
    }
    session.metadata = {
      ...session.metadata,
      piSessionId: state.sessionId,
      title: state.sessionName,
    }
    record.streamState = { toolCallsByIndex: new Map(), startedToolCalls: new Set() }
    await this.readSessionUsage(session.id)
    await this.refreshSessionCommands(session.id)
    if (
      generation !== this.connectionGeneration ||
      record.disposing ||
      record.closing ||
      record.exited ||
      this.processes.get(session.id) !== record
    ) {
      throw new Error("Pi session closed during fork")
    }
    return session
  }

  async supportsSteering(): Promise<boolean> {
    return true
  }

  async compactSession(sessionId: string, options?: ExternalAgentCompactionOptions): Promise<void> {
    if (!this.outboundGate(options?.focus)) throw new PiOutboundBlockedError()
    const record = this.requireProcess(sessionId)
    await record.peer.sendCommand(
      "compact",
      options?.focus ? { customInstructions: options.focus } : {},
      120000
    )
  }

  async getCompactionCapability(): Promise<ExternalAgentCompactionCapability> {
    return { status: "supported", routes: [{ kind: "native", supportsFocus: true }] }
  }

  // ------------------------------------------------------------------ config

  async getSessionModels(sessionId: string): Promise<AcpSessionModelState> {
    const record = this.requireProcess(sessionId)
    const [state, models] = await Promise.all([
      record.peer.sendCommand<{ model?: { id?: string; provider?: string } }>("get_state"),
      record.peer.sendCommand<{
        models?: PiCatalogModel[]
      }>("get_available_models"),
    ])
    return {
      currentModelId: state.model ? qualifyModel(state.model) : "",
      availableModels: (models.models ?? []).map(piCatalogChoice),
    }
  }

  async setSessionModel(sessionId: string, modelId: string): Promise<void> {
    const record = this.requireProcess(sessionId)
    const parsed = parsePiModel(modelId)
    try {
      const provider =
        parsed.provider ??
        (await record.peer.sendCommand<{ model?: { provider?: string } }>("get_state")).model
          ?.provider
      if (!provider) throw new Error("Pi has no active provider; select a provider-qualified model")
      await record.peer.sendCommand("set_model", { provider, modelId: parsed.modelId })
      record.createOptions.metadata = {
        ...record.createOptions.metadata,
        selectedModel: `${provider}/${parsed.modelId}`,
      }
    } catch (error) {
      throw new Error(this.explainModelRefusal(modelId, error), { cause: error })
    }
  }

  /**
   * Say why a model Pi advertises elsewhere is not in THIS session's catalog.
   *
   * `Model not found` is the whole message Pi gives, and under the default
   * `isolated` policy it is usually not about the id at all: the session runs
   * `--no-extensions`, and a provider contributed by one of the user's own Pi
   * extensions simply does not exist inside it. Without this the user reads
   * "not found" about a model `pi --list-models` had just printed for them.
   *
   * Host-neutral on purpose. The desktop changes this in the agent's settings
   * and the CLI in its config file, so the message names the setting rather
   * than a command only one of them has.
   */
  private explainModelRefusal(modelId: string, error: unknown): string {
    const detail = error instanceof Error ? error.message : String(error)
    if (this.extensionPolicy() !== "isolated" || !/not found/i.test(detail)) return detail
    return `${detail} — this session runs with your own Pi extensions disabled (extension policy "isolated"), so a model contributed by one of them is not in its catalog. Set this agent's Pi extension policy to "global" to load them.`
  }

  /**
   * Set the thinking level, clamped to what the live model actually supports.
   *
   * Without the clamp Pi accepts an unsupported level, reports success, and
   * silently drops to `off`.
   */
  async setThinkingLevel(sessionId: string, level: string): Promise<string | undefined> {
    const record = this.requireProcess(sessionId)
    const available = await record.peer.sendCommand<{ levels?: string[] }>(
      "get_available_thinking_levels"
    )
    const resolved = clampThinkingLevel(level, available.levels ?? [])
    if (!resolved) return undefined
    await record.peer.sendCommand("set_thinking_level", { level: resolved })
    record.createOptions.metadata = { ...record.createOptions.metadata, reasoningEffort: resolved }
    return resolved
  }

  async getConfigOptions(sessionId: string): Promise<AcpConfigOption[]> {
    const record = this.requireProcess(sessionId)
    const [state, levels, models] = await Promise.all([
      record.peer.sendCommand<{
        model?: { id?: string; provider?: string }
        thinkingLevel?: string
      }>("get_state"),
      record.peer.sendCommand<{ levels?: string[] }>("get_available_thinking_levels"),
      record.peer.sendCommand<{
        models?: PiCatalogModel[]
      }>("get_available_models"),
    ])

    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: state.model ? qualifyModel(state.model) : "",
        options: (models.models ?? []).map((model) => {
          const { modelId, name, capabilities } = piCatalogChoice(model)
          return { value: modelId, name, ...(capabilities ? { capabilities } : {}) }
        }),
      },
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: state.thinkingLevel ?? "off",
        // Only the levels this model actually honours — the global seven
        // would offer choices that silently collapse to `off`.
        options: (levels.levels ?? []).map((level) => ({ value: level, name: level })),
      },
    ]
  }

  /**
   * Returns the refreshed option list, like the ACP implementation does — the
   * `ProtocolAdapter` contract promises `AcpConfigOption[]` and callers use it
   * to re-render the picker. This resolved `void` before, so a Pi session handed
   * `AgentManager.setConfigOption`'s callers `undefined` where they expected an
   * array.
   */
  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: unknown
  ): Promise<AcpConfigOption[]> {
    if (optionId === "model") {
      await this.setSessionModel(sessionId, String(value))
    } else if (optionId === "thinking") {
      await this.setThinkingLevel(sessionId, String(value))
    } else {
      throw new Error(`Unknown Pi config option: ${optionId}`)
    }
    return this.getConfigOptions(sessionId)
  }

  // ------------------------------------------------------------- permissions

  /**
   * Answer a dialog raised by the bundled extension.
   *
   * Native tool approvals are blocking confirms. Projected Cognia tools are
   * independently authorized by the tool-host broker.
   */
  async respondToPermission(sessionId: string, response: AcpPermissionResponse): Promise<void> {
    await this.answerDialog(sessionId, response.requestId, {
      granted: response.granted,
      value: response.granted,
    })
  }

  /**
   * Answer a dialog raised by an extension (`confirm` / `select` / `input` /
   * `editor`).
   *
   * This is the method the canonical contract routes `elicitation_request` to,
   * and its absence is why Pi dialogs used to hang forever:
   * `BaseProtocolAdapter.execute` guards the branch with
   * `if (options?.onElicitationRequest && this.respondToElicitation)`, so an
   * adapter without it silently skips the answer while the extension stays
   * blocked. `respondToPermission` existed and worked, but nothing mapped
   * dialogs onto it.
   *
   * The signature carries no session id, so the id is resolved from the
   * `pendingDialogs` registry populated when the request was dispatched.
   */
  async respondToElicitation(response: AcpElicitationResponse): Promise<void> {
    const pending = this.pendingDialogs.get(response.requestId)
    // Already answered, cancelled by a session close, or never ours.
    if (!pending) return
    await this.answerDialog(pending.sessionId, response.requestId, {
      granted: response.action === "accept",
      value: response.content?.[pending.method],
    })
  }

  /**
   * Write one `extension_ui_response` frame.
   *
   * Shape verified against Pi 0.84.1's `dist/modes/rpc/rpc-types.d.ts`:
   *
   * ```ts
   * type RpcExtensionUIResponse =
   *   | { type: "extension_ui_response"; id: string; value: string }
   *   | { type: "extension_ui_response"; id: string; confirmed: boolean }
   *   | { type: "extension_ui_response"; id: string; cancelled: true }
   * ```
   *
   * Three things follow, and the previous implementation got all three wrong.
   * `id` is the DIALOG id — the same field `sendCommand` overwrites with its
   * correlation id, which is why answers never matched
   * `pendingExtensionRequests` and every dialog blocked its extension forever.
   * The payloads are mutually exclusive, so `confirmed` and `value` must never
   * be sent together. And Pi replies to none of them, so this is a frame write,
   * not a command round-trip.
   */
  private answerDialog(
    sessionId: string,
    requestId: string,
    outcome: { granted: boolean; value?: unknown }
  ): Promise<void> | void {
    const pending = this.pendingDialogs.get(requestId)
    if (!pending || pending.sessionId !== sessionId) return
    const record = this.processes.get(sessionId)
    this.pendingDialogs.delete(requestId)
    if (
      !record ||
      record.exited ||
      record.disposing ||
      record.closing ||
      record.cancelPromise ||
      record.retiring
    )
      return
    if (pending.expiresAt !== undefined && Date.now() >= pending.expiresAt) return
    const { method } = pending

    // A dismissal is `cancelled`, never `confirmed: false`: the extension reads
    // the latter as a deliberate "no" to a `confirm` rather than "the user
    // walked away", and for a `select` it is not a valid answer at all.
    const validValue =
      method === "confirm"
        ? typeof outcome.value === "boolean"
        : typeof outcome.value === "string" &&
          (method !== "select" || pending.options?.includes(outcome.value))
    if (!outcome.granted || !validValue) {
      return record.peer.sendFrame({
        type: "extension_ui_response",
        id: requestId,
        cancelled: true,
      })
    }
    // `confirm` is the only method that answers with a boolean; every other
    // dialog collects a string.
    if (method === "confirm") {
      return record.peer.sendFrame({
        type: "extension_ui_response",
        id: requestId,
        confirmed: outcome.value,
      })
    }
    return record.peer.sendFrame({
      type: "extension_ui_response",
      id: requestId,
      value: outcome.value,
    })
  }

  /**
   * Cancel every dialog still open on a session.
   *
   * Called as the session closes. Without it the extension keeps waiting on a
   * process that is about to be killed, and on a graceful `abort` that wait is
   * what stops Pi from exiting.
   */
  private cancelPendingDialogs(sessionId: string, record: PiProcess): void {
    for (const [requestId, pending] of [...this.pendingDialogs]) {
      if (pending.sessionId !== sessionId) continue
      this.pendingDialogs.delete(requestId)
      if (record.exited) continue
      try {
        Promise.resolve(
          record.peer.sendFrame({
            type: "extension_ui_response",
            id: requestId,
            cancelled: true,
          })
        ).catch(() => {
          // Cancellation must not produce an unhandled rejection after exit.
        })
      } catch {
        // The process may already be gone; the kill below is the guarantee.
      }
    }
  }

  // ------------------------------------------------------- credential checks

  /**
   * Ask Pi whether one provider's credentials resolve (ADR-0119).
   *
   * The whole point of routing this through `pi auth check` is that Cognia
   * never opens Pi's credential files: Pi answers with a status, and
   * `--no-refresh` makes it open its own store read-only, so a Cognia
   * diagnostic cannot refresh, rotate or expire the user's credentials as a
   * side effect of being run.
   *
   * A probe that produces no parseable verdict resolves to `unreadable`, never
   * to `not_ready` — see `pi-auth.ts` for why the exit code cannot be trusted
   * to tell those apart.
   */
  async checkProviderAuth(provider: string): Promise<PiAuthVerdict> {
    const config = this._config
    if (!config) return { status: "unreadable", provider: null, unreadableReason: "no_output" }
    const { stdout, exitCode, timedOut } = await this.runCliProbe(
      config,
      buildPiAuthCheckArgs({ provider }),
      "auth",
      15000
    )
    if (timedOut) {
      return { status: "unreadable", provider, unreadableReason: "no_output" }
    }
    const verdict = classifyPiAuthProbe({ stdout, exitCode })
    // Pi echoes the provider it resolved; when it answered without one, keep
    // the id we asked about so the caller can still label the row.
    return verdict.provider ? verdict : { ...verdict, provider }
  }

  /**
   * The providers Pi can actually reach right now, via `pi --list-models`.
   *
   * `auth check` has no "check everything" form, so the diagnostic needs a set
   * to iterate, and this is the honest source: Pi filters the listing down to
   * providers whose credentials resolve. An `unreadable` result is distinct
   * from an empty one on purpose — an empty list is the real diagnosis ("Pi has
   * no usable model"), while unreadable means the listing itself failed and
   * must not be shown as if Pi had answered.
   */
  async listModelProviders(): Promise<PiProviderListing> {
    const config = this._config
    if (!config) return { status: "unreadable" }
    const { stdout, exitCode, timedOut } = await this.runCliProbe(
      config,
      this.listModelsArgs(),
      "models",
      20000
    )
    if (timedOut || exitCode !== 0) return { status: "unreadable" }
    return parsePiModelProviders(stdout)
  }

  /**
   * Every model Pi can run, without a session.
   *
   * `get_available_models` is an RPC and needs a live process; a picker that
   * opens before the first turn has none, and used to show nothing. This is
   * the same `pi --list-models` the credential diagnostic reads, kept as one
   * parse so both surfaces describe the same catalog.
   */
  async listAgentModels(): Promise<PiModelListing> {
    const config = this._config
    if (!config) return { status: "unreadable" }
    const { stdout, exitCode, timedOut } = await this.runCliProbe(
      config,
      this.listModelsArgs(),
      "models",
      20000
    )
    if (timedOut || exitCode !== 0) return { status: "unreadable" }
    return parsePiModelListing(stdout)
  }

  /** Use the same extension policy for catalog discovery and actual sessions. */
  private listModelsArgs(): string[] {
    return ["--list-models", ...extensionPolicyArgs(this.extensionPolicy())]
  }

  /**
   * Every model Pi can run, read through the SAME RPC a live session uses.
   *
   * `--list-models` answers the same SET, verified against Pi 0.85.1 as 75 ids
   * on both sides with zero difference, but it is a different PROJECTION of
   * it. The table has no display-name column, so a catalog built from it
   * labels every row `provider/id` and orders them alphabetically by provider,
   * while a session labels them with Pi's own `name` ("DeepSeek V4 Flash") in
   * Pi's own order. The picker therefore changed shape the moment the first
   * turn opened a session, which reads as the agent having offered a different
   * list, and the row the user had picked from the first list was no longer
   * where they left it.
   *
   * So discovery asks the way a session asks, on a process that exists only
   * for the question: `--mode rpc --no-session`, with no bundled extension and
   * no tool floor, so nothing here can run a tool or write a session file. The
   * extension policy IS the configured one, because it decides which providers
   * Pi can see at all, and a catalog read under a different policy would offer
   * models the session then refuses.
   *
   * `null` means the probe could not answer, which the caller renders as
   * "asked and could not say" rather than as "this agent has no models".
   */
  async listAgentModelsViaRpc(): Promise<AcpSessionModelState | null> {
    const config = this._config
    if (!config) return null
    const probeId = `${config.id}:models-rpc-probe:${Date.now()}:${++this.probeSeq}`
    const peer = new PiRpcPeer({
      writeRaw: (frame) => this.processHost.send(probeId, frame).then(() => undefined),
      // A discovery process is asked one question and answers it. Pi still
      // emits startup events on the same stream. None of them belong to a
      // session, so none of them are dispatched anywhere.
      onEvent: () => {},
      onOrphanResponse: () => {},
      // The pending command below carries the failure through its own reject.
      onProtocolError: () => {},
    })
    // Same two-framing latch as `startSession`: the Node backend emits base64
    // on `stdout-raw`, the Rust host emits `\n`-stripped lines on `stdout`.
    let framing: "unknown" | "raw" | "line" = "unknown"
    const unlisten: Array<() => void> = []
    try {
      unlisten.push(
        await this.processHost.onStdoutRaw((payload) => {
          if (payload.processId !== probeId) return
          framing = "raw"
          peer.ingest(base64ToBytes(payload.data))
        })
      )
      unlisten.push(
        await this.processHost.onStdoutLine((payload) => {
          if (payload.processId !== probeId || framing === "raw") return
          framing = "line"
          peer.ingest(textToBytes(`${payload.data}\n`))
        })
      )
      unlisten.push(
        await this.processHost.onExit((payload) => {
          if (payload.processId !== probeId) return
          peer.endOfStream()
          peer.rejectAll(`Pi discovery process exited (code ${payload.code ?? "unknown"})`)
        })
      )

      await this.processHost.spawn({
        id: probeId,
        sandboxPolicy: config.sandboxPolicy,
        command: config.process?.command ?? "pi",
        args: [
          "--mode",
          "rpc",
          "--no-session",
          "--no-mcp",
          "--no-tools",
          ...extensionPolicyArgs(this.extensionPolicy()),
        ],
        cwd: config.process?.cwd,
        // The same env a session gets. Provider credentials live here, and
        // reading the catalog under a different environment is exactly how
        // two lists of the same thing learn to disagree.
        env: config.process?.env,
        framing: "raw",
      })
      const reply = await peer.sendCommand<{
        models?: PiCatalogModel[]
      }>("get_available_models", {}, PI_MODEL_DISCOVERY_TIMEOUT_MS)
      const models = reply.models ?? []
      if (models.length === 0) return null
      return {
        // No session, so no current model. The picker falls back to the
        // conversation's stored choice, which is what the agent will be asked
        // to run. See `catalogModelSurface`.
        currentModelId: "",
        availableModels: models.map(piCatalogChoice),
      }
    } catch {
      return null
    } finally {
      peer.close("Pi model discovery finished")
      for (const off of unlisten) off()
      try {
        await this.processHost.kill(probeId)
      } catch {
        // Already exited, or never started.
      }
    }
  }

  /**
   * Sessions Pi has stored for a working directory (stable-surface shape).
   *
   * Scoped to `options.cwd`, falling back to the configured process cwd, and
   * to every directory when neither is set. Resume works on the id alone
   * because `startSession` re-launches with `--session-id`.
   */
  async listSessions(options?: SessionListOptions): Promise<
    Array<{
      sessionId: string
      cwd?: string
      title?: string
      createdAt?: string
      updatedAt?: string
    }>
  > {
    const cwd = options?.cwd ?? this._config?.process?.cwd
    const listOverrides = this.sessionListOverrides()
    const records = listOverrides
      ? await this.services.listSessions(cwd, listOverrides)
      : await this.services.listSessions(cwd)
    const list = Array.isArray(records) ? records : []
    return list
      .filter((record) => typeof record?.id === "string" && record.id.length > 0)
      .map((record) => ({
        sessionId: record.id,
        ...(record.cwd ? { cwd: record.cwd } : {}),
        ...(record.name ? { title: record.name } : {}),
        ...(record.createdAt ? { createdAt: record.createdAt } : {}),
        ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
      }))
      .sort((a, b) =>
        (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? "")
      )
  }

  async healthCheck(): Promise<boolean> {
    if (!this.isConnected()) return false
    const live = [...this.processes.values()].filter((record) => !record.exited)
    if (live.length === 0) return true
    try {
      await live[0].peer.sendCommand("get_state", {}, 5000)
      return true
    } catch {
      return false
    }
  }

  // ------------------------------------------------------------------ helpers

  private requireProcess(sessionId: string): PiProcess {
    const record = this.processes.get(sessionId)
    if (!record) throw new Error(`Unknown Pi session: ${sessionId}`)
    if (record.retiring) {
      if (record.closing) throw new Error(`Pi session ${sessionId} is closing`)
      throw new Error(
        `Pi session ${sessionId} could not be retired after an uncertain turn; close the session before retrying`
      )
    }
    if (record.exited) throw new Error(`Pi session ${sessionId} is no longer running`)
    if (record.closing || record.disposing || record.cancelPromise)
      throw new Error(`Pi session ${sessionId} is closing`)
    return record
  }

  private requireSession(sessionId: string): ExternalAgentSession {
    const session = this._sessions.get(sessionId)
    if (!session) throw new Error(`Unknown Pi session: ${sessionId}`)
    return session
  }
}

/** Raised when the installed Pi is older than the certified floor. */
export class PiVersionError extends Error {
  readonly reasonCode = "runtime_version_unsupported"
  constructor(readonly verdict: PiVersionVerdict) {
    super(
      verdict.status === "unsupported" && verdict.version
        ? `Pi ${verdict.version} is not supported (requires ${PI_MINIMUM_VERSION} or newer)`
        : `Could not determine the Pi version (requires ${PI_MINIMUM_VERSION} or newer)`
    )
    this.name = "PiVersionError"
  }
}

/**
 * Operator kill switch (ADR-0119).
 *
 * Blocks NEW Pi RPC sessions without terminating sessions already running — a
 * switch that killed live turns mid-tool-call could leave half-written files
 * behind, which is a worse outcome than letting them finish.
 */
export const PI_KILL_SWITCH_ENV = "COGNIA_DISABLE_PI_RPC"

export function isPiRpcDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[PI_KILL_SWITCH_ENV]?.trim().toLowerCase()
  return value === "1" || value === "true" || value === "yes"
}

/** Raised when the operator kill switch is engaged. */
export class PiDisabledError extends Error {
  readonly reasonCode = "agent_disabled"
  constructor() {
    super(`Pi RPC sessions are disabled by ${PI_KILL_SWITCH_ENV}`)
    this.name = "PiDisabledError"
  }
}

/** Env var carrying Cognia's PII-gated system prompt to the bundled extension. */
export const PI_SYSTEM_PROMPT_ENV = "COGNIA_TOOLHOST_PI_SYSTEM_PROMPT"

/**
 * Assemble the system prompt Cognia injects into Pi, refusing to send it if it
 * would leak PII.
 *
 * Throws rather than silently redacting: a prompt the gate rejects means
 * something upstream put personal data somewhere it should not be, and
 * quietly sending a scrubbed version would hide that.
 */
export function buildPiSystemPrompt(
  options: SessionCreateOptions,
  gate: AgentOutboundGate
): string | undefined {
  const pieces = [composeInstructions(options)].filter(Boolean)

  if (options.context) {
    const { workingDirectory: _cwd, custom, ...semantic } = options.context
    const customContext =
      custom && typeof custom === "object" && !Array.isArray(custom)
        ? Object.fromEntries(
            Object.entries(custom).filter(
              ([key, value]) =>
                ![
                  "cwd",
                  "workingDirectory",
                  "additionalDirectories",
                  "mcpServers",
                  "traceId",
                  "spanId",
                  "parentSpanId",
                  "sessionId",
                  "turnId",
                ].includes(key) && value !== undefined
            )
          )
        : undefined
    const payload = {
      ...semantic,
      ...(customContext && Object.keys(customContext).length ? { custom: customContext } : {}),
    }
    if (Object.keys(payload).length) pieces.push(`Task context: ${JSON.stringify(payload)}`)
  }

  if (pieces.length === 0) return undefined

  if (!gate(pieces)) {
    throw new PiOutboundBlockedError()
  }
  return pieces.join("\n\n")
}

/** Raised when the outbound PII gate refuses to let a prompt reach Pi. */
export class PiOutboundBlockedError extends Error {
  readonly reasonCode = "permission_denied"
  constructor() {
    super("Pi session input blocked by the outbound PII gate")
    this.name = "PiOutboundBlockedError"
  }
}

/**
 * How long the bundled extension has to announce itself before the session
 * fails, under `isolated` — the only policy whose startup Cognia controls.
 *
 * Measured against Pi 0.84.3 on a cold working directory: 250ms with the
 * user's stack off. Five seconds is a wide margin over that.
 */
export const PI_EXTENSION_HANDSHAKE_TIMEOUT_MS = 5000

/**
 * The same budget under a policy that loads the user's own extensions.
 *
 * `session_start` does not fire until every loaded extension has initialised,
 * and under `global` that set is whatever the user installed: on a real
 * machine, an LSP bridge, an MCP client dialing five servers, a background-task
 * poller, a status line, a permission engine. Measured on that machine, the
 * same handshake that takes 250ms isolated took 5578ms — just past the
 * isolated budget, so every Pi session on that install was refused with
 * "the extension did not report ready", about an extension that was loading
 * perfectly well behind somebody else's.
 *
 * Waiting longer is the honest answer rather than a workaround: the time is
 * spent in code Cognia neither ships nor can bound, and the gate exists to
 * catch an extension that is ABSENT or tampered with, which no amount of
 * waiting will fix. `isolated` keeps the tight budget precisely because its
 * startup set is ours.
 */
export const PI_EXTENSION_HANDSHAKE_TIMEOUT_GLOBAL_MS = 30_000

/**
 * Extra handshake budget per plugin Pi package extension (ADR-0210).
 *
 * `session_start` waits for every loaded extension, and a plugin extension is
 * code Cognia did not write: an async factory may load a toolchain, warm a
 * cache or dial a local service before it returns. The gate still exists to
 * catch Cognia's own extension being absent, which no wait fixes, so the
 * allowance is bounded per extension and capped with everything else.
 */
export const PI_PLUGIN_EXTENSION_HANDSHAKE_EXTRA_MS = 15_000

/** The budget this policy's startup set deserves. */
export function piHandshakeTimeoutMs(
  policy: PiExtensionPolicy,
  mcpServerCount = 0,
  pluginExtensionCount = 0
): number {
  const base =
    policy === "isolated"
      ? PI_EXTENSION_HANDSHAKE_TIMEOUT_MS
      : PI_EXTENSION_HANDSHAKE_TIMEOUT_GLOBAL_MS
  // Each declared MCP server has a bounded connect and tools/list round-trip.
  return Math.min(
    120_000,
    base + mcpServerCount * 30_000 + pluginExtensionCount * PI_PLUGIN_EXTENSION_HANDSHAKE_EXTRA_MS
  )
}

/** Marker the bundled extension writes on `session_start`. */
export const PI_HANDSHAKE_MARKER = "cognia-ready"

/**
 * Is this frame the bundled extension announcing itself?
 *
 * The extension reports through Pi's `setStatus` UI method, which arrives as
 * an `extension_ui_request`. Matching on the marker rather than on the mere
 * presence of a status keeps another extension's status line from satisfying
 * Cognia's gate.
 */
export function isCogniaHandshake(event: PiEvent): boolean {
  if (event.type !== "extension_ui_request") return false
  if (event.method !== "setStatus") return false
  // `statusText` / `statusKey`, NOT `text` / `title` — confirmed by running
  // the bundled extension under real Pi 0.84.1. Matching the wrong field made
  // the gate silently unsatisfiable.
  const statusText = typeof event.statusText === "string" ? event.statusText : ""
  const statusKey = typeof event.statusKey === "string" ? event.statusKey : ""
  return `${statusKey}${statusText}`.includes(PI_HANDSHAKE_MARKER)
}

/**
 * Raised when no verified extension is available, so the session must not
 * start. Distinct from `PiExtensionHandshakeError`, which means an extension
 * WAS loaded but never announced itself — the two have different remedies and
 * collapsing them is what made the old failure mode unreadable.
 */
export class PiExtensionUnavailableError extends Error {
  readonly reasonCode = "extension_unavailable"
  constructor(reason: string) {
    super(reason)
    this.name = "PiExtensionUnavailableError"
  }
}

/**
 * Raised when the bundled extension never proved it loaded.
 *
 * Names the policy, because the two cases need different things from the user.
 * Under `isolated` the startup set is ours and a timeout means the extension is
 * genuinely not loading. Under `global` it means the user's own Pi extensions
 * are still starting, and the actionable advice is to switch this agent to
 * isolated rather than to go looking for a broken Cognia file.
 */
export class PiExtensionHandshakeError extends Error {
  readonly reasonCode = "extension_handshake_failed"
  constructor(
    sessionId: string,
    policy: PiExtensionPolicy = "isolated",
    mcpServerCount = 0,
    pluginExtensionCount = 0
  ) {
    const timeout = piHandshakeTimeoutMs(policy, mcpServerCount, pluginExtensionCount)
    super(
      `The Cognia Pi extension did not report ready for session ${sessionId} within ` +
        `${timeout}ms` +
        (policy === "isolated"
          ? ""
          : `. This agent runs with extension policy "${policy}", so Pi loads your own ` +
            `extensions before the session starts. Switch it to "isolated" if they are slow ` +
            `or failing.`) +
        (pluginExtensionCount > 0
          ? ` ${pluginExtensionCount} plugin Pi package extension(s) also load first; ` +
            `remove a package from this agent if one of them is failing.`
          : "")
    )
    this.name = "PiExtensionHandshakeError"
  }
}

/**
 * A plugin Pi package this agent opted into cannot be loaded (ADR-0210), so the
 * session does not start. `code` says why: `not-found` (plugin missing or
 * disabled), `not-on-disk`, `invalid-path`, `not-hosted`, `not-prepared`,
 * `workspace-required`, `double-load` (also installed in a Pi scope this
 * session loads), `env-conflict`, `pi-version`, `isolated-launch` or
 * `resolution-failed`. The English `message` is diagnostic detail; surfaces
 * show the localized message for `code` (`lib/plugin/pi-packages/error-keys.ts`).
 */
export class PiPackageUnavailableError extends Error {
  readonly reasonCode = "pi_package_unavailable"
  constructor(
    readonly ref: string,
    readonly code: string,
    message: string,
    /** ICU values for the localized message (`plugins.piPackages.errors.*`). */
    readonly params: Readonly<Record<string, string>> = {}
  ) {
    super(message)
    this.name = "PiPackageUnavailableError"
  }
}

/**
 * The Pi process exited before the bundled extension reported ready — the
 * session never started, so no turn ran. Typed (and given the lifecycle reason
 * code) so the chat can mark the turn as failed-to-start instead of printing
 * this sentence in a transient toast.
 */
export class PiProcessExitedError extends Error {
  readonly reasonCode = "initialization_failed"
  readonly exitCode: number | null
  constructor(exitCode: number | null | undefined) {
    super(
      typeof exitCode === "number"
        ? `Pi process exited (code ${exitCode}) before the Cognia extension was ready`
        : "Pi process exited before the Cognia extension was ready"
    )
    this.name = "PiProcessExitedError"
    this.exitCode = typeof exitCode === "number" ? exitCode : null
  }
}

/**
 * Raised when a Pi prompt may already have reached the process, so its
 * delivery outcome is unknown. The process is retired to prevent late frames
 * from bleeding into a later turn, and callers must never auto-retry it.
 */
export class PiTurnDeliveryUncertainError extends Error {
  readonly errorCode = TURN_DELIVERY_UNCERTAIN_ERROR_CODE
  readonly reasonCode = "execution_failed"
  readonly retryable = false
  readonly deliveryUncertain = true
  constructor(
    readonly sessionId: string,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = "PiTurnDeliveryUncertainError"
  }
}

/** Raised when resuming a Pi session whose persisted history is missing on this host. */
export class PiSessionNotFoundError extends Error {
  readonly reasonCode = "session_resolution_failed"
  constructor(readonly sessionId: string) {
    super(`Pi session "${sessionId}" was not found on this host`)
    this.name = "PiSessionNotFoundError"
  }
}

/** Raised when every Pi process slot on this host is occupied by a live turn. */
export class PiResourceLimitError extends Error {
  readonly reasonCode = "resource_limit"
  constructor(limit: number) {
    super(`All ${limit} Pi processes on this host are busy`)
    this.name = "PiResourceLimitError"
  }
}

function qualifyModel(model: { id?: string; provider?: string }): string {
  return model.provider ? `${model.provider}/${model.id ?? ""}` : (model.id ?? "")
}

/**
 * One record of Pi's `get_available_models` reply. Pi sends its whole `Model`
 * object; these are the fields the picker reads.
 */
interface PiCatalogModel {
  id?: string
  provider?: string
  name?: string
  reasoning?: unknown
  input?: unknown
  contextWindow?: unknown
}

/** A catalog record as an ACP model choice, keeping what Pi says it can do. */
function piCatalogChoice(model: PiCatalogModel): AcpSessionModelState["availableModels"][number] {
  const capabilities = catalogModelCapabilities(model)
  return {
    modelId: qualifyModel(model),
    name: model.name ?? qualifyModel(model),
    ...(capabilities ? { capabilities } : {}),
  }
}

function messageToPiPrompt(message: ExternalAgentMessage): {
  message: string
  images?: Array<{ type: "image"; data: string; mimeType: string }>
} {
  const text = message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .filter(Boolean)
    .join("\n")
  const images = message.content.flatMap((block) => {
    if (block.type !== "image") return []
    if (block.source.type !== "base64" || !block.source.data) {
      throw new Error("Pi RPC image prompts require base64 image data")
    }
    return [
      {
        type: "image" as const,
        data: block.source.data,
        mimeType: block.source.mediaType,
      },
    ]
  })
  return { message: text, ...(images.length > 0 ? { images } : {}) }
}

/**
 * UTF-8 encode a line-framed chunk for the byte-oriented decoder.
 *
 * `TextEncoder` rather than `Buffer.from` so the same path works in the
 * renderer, where this adapter also runs.
 */
function textToBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(base64, "base64"))
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** A copy of `env` without `key` (the agent's configured env is never mutated). */
function withoutKey(
  env: Record<string, string> | undefined,
  key: string
): Record<string, string> | undefined {
  if (!env || !(key in env)) return env
  const { [key]: _dropped, ...rest } = env
  return rest
}

/** What one session start loads from plugin Pi packages. */
interface SessionPackages {
  refs: string[]
  extensions: string[]
  env: Record<string, string>
  tools: string[]
  readableRoots: string[]
}

const EMPTY_SESSION_PACKAGES: SessionPackages = {
  refs: [],
  extensions: [],
  env: {},
  tools: [],
  readableRoots: [],
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

interface PiSessionTreeNode {
  entry: Record<string, unknown>
  children: PiSessionTreeNode[]
}

/** Project durable entries without leaking vendor message shapes into shared consumers. */
function normalizePiSessionEntry(raw: Record<string, unknown>): ExternalAgentSessionEntry {
  const { id, parentId, type, timestamp, message, ...metadata } = raw
  const entry: ExternalAgentSessionEntry = {
    id: String(id),
    parentId: typeof parentId === "string" ? parentId : null,
    type: String(type),
    ...(typeof timestamp === "string" ? { timestamp } : {}),
    ...(Object.keys(metadata).length ? { metadata } : {}),
  }
  if (message && typeof message === "object") {
    const input = message as Record<string, unknown>
    const content: ExternalAgentMessage["content"] = []
    if (typeof input.content === "string") content.push({ type: "text", text: input.content })
    if (Array.isArray(input.content))
      for (const block of input.content) {
        if (block.type === "text" && typeof block.text === "string")
          content.push({ type: "text", text: block.text })
        else if (block.type === "thinking" && typeof block.thinking === "string")
          content.push({ type: "thinking", thinking: block.thinking })
        else if (
          block.type === "image" &&
          typeof block.data === "string" &&
          typeof block.mimeType === "string"
        )
          content.push({
            type: "image",
            source: { type: "base64", data: block.data, mediaType: block.mimeType },
          })
        else if (block.type === "toolCall")
          content.push({
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: block.arguments ?? {},
          })
      }
    if (input.role === "bashExecution") {
      if (typeof input.command === "string")
        content.push({ type: "text", text: `$ ${input.command}` })
      if (typeof input.output === "string") content.push({ type: "text", text: input.output })
    }
    const { content: _content, role: _role, timestamp: _timestamp, ...messageMetadata } = input
    entry.message = {
      id: entry.id,
      metadata: messageMetadata,
      role:
        input.role === "assistant"
          ? "assistant"
          : input.role === "toolResult" || input.role === "bashExecution"
            ? "tool"
            : input.role === "user"
              ? "user"
              : "system",
      content,
      timestamp: new Date(
        typeof input.timestamp === "number"
          ? input.timestamp
          : typeof timestamp === "string"
            ? timestamp
            : 0
      ),
    }
    if (input.role === "toolResult")
      entry.metadata = {
        ...entry.metadata,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        isError: input.isError,
      }
  }
  return entry
}

/**
 * A path Pi reported, resolved against the session's working directory when
 * relative, in the cwd's own separator. Same rule as the terminal's link
 * resolver (`lib/terminal/terminal-links.ts`), which this package cannot import.
 */
function resolveAgainstCwd(cwd: string | null | undefined, path: string): string {
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return path
  if (!cwd) return path
  const stripped = path.replace(/^\.\//, "")
  const sep = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/"
  return cwd.replace(/[\\/]+$/, "") + sep + stripped
}

/**
 * Pi's own controls (the `pi auth check` credential diagnostic, which is not
 * a protocol call), for the UI. Hosts resolve it through the manager's
 * extension lookup instead of importing this class.
 */
export const piRpcExtension = defineAdapterExtension<PiRpcClientAdapter>("pi.rpc", (adapter) =>
  adapter instanceof PiRpcClientAdapter ? adapter : undefined
)
