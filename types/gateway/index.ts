/**
 * Inbound LLM Gateway types (ADR-0043).
 *
 * Mirror the Rust serde shapes in `src-tauri/src/gateway/{types,snapshot,api_keys}.rs`
 * (camelCase). The gateway is desktop-only (it needs an HTTP listener, which
 * only the Tauri shell provides) — web/mobile builds hide the whole surface.
 */

import type { GatewayModelMetadata } from "@cognia/agent-contracts/gateway-task"

export type { GatewayModelMetadata }

/** Which interface the listener binds to. */
export type GatewayBindInterface = "loopback" | "lan"

/**
 * Config fields the listener reads once when it binds; every other field is
 * read live per request. Mirrors Rust `BindTimeField` (its serialization is
 * pinned by `bind_time_fields_serialize_as_renderer_config_keys`).
 */
export const GATEWAY_BIND_TIME_FIELDS = [
  "port",
  "bindInterface",
  "allowlist",
  "rateLimitPerMin",
  "connectTimeoutSecs",
] as const satisfies readonly (keyof GatewayConfig)[]
export type GatewayBindTimeField = (typeof GATEWAY_BIND_TIME_FIELDS)[number]

/** Persisted gateway configuration. */
export interface GatewayConfig {
  enabled: boolean
  /** TCP port; 0 = OS-assigned ephemeral. */
  port: number
  /** IPv4 allowlist (CIDR strings). */
  allowlist: string[]
  /** Fixed-window per-minute request budget. */
  rateLimitPerMin: number
  /** Interface the listener binds to. */
  bindInterface: GatewayBindInterface
  /**
   * The origin callers reach this gateway at, when that is not the address the
   * connection arrived on — a reverse proxy, a tunnel, a container port map.
   * `scheme://host[:port]`, no path. An artifact `read_url` is built from it,
   * so the link names an address the caller can actually dial.
   *
   * `null` (the default) keeps the derived behaviour: the `Host` header when
   * the gateway can vouch for it, otherwise the listener's own address.
   */
  publicOrigin: string | null
  /** Upstream TCP+TLS connect timeout (seconds). Bounds hung connects. */
  connectTimeoutSecs: number
  /** Total timeout (seconds) for NON-streaming requests; 0 = no cap. */
  requestTimeoutSecs: number
  /** Max candidate attempts before giving up; 0 = walk the whole chain. */
  maxRetries: number
  /** Upstream statuses that advance the failover walk. */
  retryStatusCodes: number[]
  /** Exponential retry backoff floor in milliseconds. */
  retryBackoffBaseMs: number
  /** Exponential retry backoff ceiling in milliseconds. */
  retryBackoffMaxMs: number
  /** Total time budget spent waiting between attempts. */
  maxRetryWaitMs: number
  /** Prefer upstream recovery headers over the local backoff schedule. */
  respectRetryAfter: boolean
  /** Rollout kill switch for the Rust-local V2 planner. */
  gatewayLocalRoutingV2: boolean
  /** Optional text masking at the native gateway; media bytes are not redacted. */
  privacyMode?: "off" | "mask"
  middlewareEnabled?: boolean
  bridgeModels?: { search?: string; vision?: string }
  /** Explicit vault-account rotation consent; absent/empty uses one selected account. */
  subscriptionRotationProviderIds?: string[]
  /** Model/alias ids the gateway advertises + serves. Empty = expose all. */
  exposedModels: string[]
  /** List only aliases in `/v1/models` (hide raw provider model ids). */
  hideRawProviderModels: boolean

  // ---- W1.1 upstream cooldown (per pooled key) ------------------------------
  /** Cooldown (seconds) for a 429 with no parseable recovery header; `0`
   * disables the header-less fallback. Header-derived cooldowns always apply. */
  cooldownFallbackSecs: number
  /** Cooldown (seconds) for a 529 "overloaded" with no recovery header. */
  overloadCooldownSecs: number

  // ---- W3.1 permanent key disable -------------------------------------------
  /** Case-insensitive substrings that, in a failing body, permanently disable
   * the pooled key (quota exhausted / org disabled). A 401 is always permanent. */
  disableKeywords: string[]

  // ---- W1.2 in-flight concurrency caps --------------------------------------
  /** Max simultaneous in-flight requests per gateway API key; `0` = unlimited. */
  maxConcurrentPerKey: number
  /** Max simultaneous in-flight upstream calls per pooled key; `0` = unlimited. */
  maxConcurrentPerUpstreamKey: number
  /** Wait (ms) for a concurrency slot before rejecting with 429; `0` = no queue. */
  concurrencyWaitMs: number
  /** Seconds an SSE pump tolerates TOTAL upstream silence before abandoning the
   * stream; `0` = wait forever. Streaming skips `requestTimeoutSecs` (a long
   * generation is not a hung one), so without this a silent upstream parks the
   * pump and leaks its concurrency slots + in-flight tally. */
  streamIdleTimeoutSecs: number
  /** Optional explicit upstream response-header timeout (seconds) for streaming
   * requests; omitted/`null` inherits `streamIdleTimeoutSecs`, `0` disables it. */
  streamHeaderTimeoutSecs?: number | null

  // ---- W3.2 outbound field stripping ----------------------------------------
  /** Dotted-path fields stripped from every upstream request body. */
  strippedRequestFields: string[]
  /** Per-provider re-permits (`"providerId:field"`) that keep a stripped field. */
  fieldStripAllow: string[]
}

export type GatewayClientId = "claude-code" | "codex" | "gemini" | "opencode"

export interface GatewayClientConnectionStatus {
  client: GatewayClientId
  installed: boolean
  path: string
  sourcePaths: string[]
  revision: string
  state: "unmanaged" | "configured" | "drifted" | "restore-needed" | "other-account" | "unavailable"
  modelAlias: string | null
  helperAlias: string | null
  endpoint: string | null
  backupPaths: string[]
  connectionVerified: boolean
  supportsHelper: boolean
  errorCode: string | null
}

export interface GatewayClientConnectionReport {
  ownerAccountId: string | null
  accountGeneration: number
  clients: GatewayClientConnectionStatus[]
}

export interface GatewayClientConnectionRequest {
  client: GatewayClientId
  modelAlias: string
  helperAlias?: string | null
  expectedRevision: string
  ownerAccountId: string | null
  accountGeneration: number
}

export type GatewayClientRollbackRequest = Omit<
  GatewayClientConnectionRequest,
  "modelAlias" | "helperAlias"
>

export const DEFAULT_GATEWAY_CONFIG: GatewayConfig = {
  enabled: false,
  port: 47823,
  allowlist: ["127.0.0.1/32"],
  rateLimitPerMin: 600,
  bindInterface: "loopback",
  publicOrigin: null,
  connectTimeoutSecs: 30,
  requestTimeoutSecs: 300,
  maxRetries: 0,
  retryStatusCodes: [408, 409, 429, 500, 502, 503, 504],
  retryBackoffBaseMs: 250,
  retryBackoffMaxMs: 4000,
  maxRetryWaitMs: 60000,
  respectRetryAfter: true,
  gatewayLocalRoutingV2: true,
  privacyMode: "off",
  subscriptionRotationProviderIds: [],
  exposedModels: [],
  hideRawProviderModels: false,
  cooldownFallbackSecs: 20,
  overloadCooldownSecs: 600,
  disableKeywords: [
    "insufficient_quota",
    "organization has been disabled",
    "deactivated_workspace",
    "account_deactivated",
  ],
  maxConcurrentPerKey: 0,
  maxConcurrentPerUpstreamKey: 0,
  concurrencyWaitMs: 10_000,
  streamIdleTimeoutSecs: 300,
  strippedRequestFields: [
    "service_tier",
    "store",
    "safety_identifier",
    "stream_options.include_obfuscation",
  ],
  fieldStripAllow: [],
}

export interface GatewayAccountScope {
  /** Desktop snapshots are bound to this unlocked local account and generation. */
  ownerAccountId?: string | null
  accountGeneration?: number
}

/** Live status surfaced to the settings UI. */
export interface GatewayStatus extends GatewayAccountScope {
  accountRequired?: boolean
  /** Unbound keys from older versions cannot authorize an account-scoped gateway. */
  legacyKeyCount?: number
  running: boolean
  boundPort: number | null
  /** Whether at least one usable API key exists. */
  hasToken: boolean
  /** Interface the running listener is bound to; the configured one while stopped. */
  bindInterface: GatewayBindInterface
  /**
   * Bind-time fields edited since the running listener started, in the order
   * of {@link GATEWAY_BIND_TIME_FIELDS}. Empty while stopped. Computed by Rust
   * against the copy the listener was spawned with, so it survives the
   * settings page being closed and reopened.
   */
  pendingRestartFields: GatewayBindTimeField[]
  callsTotal: number
  lastCallAt: string | null
  snapshotGeneratedAtMs: number | null
  snapshotProviderCount: number
  snapshotAliasCount: number
  /** Aliases currently executable and exposed by the accepted live snapshot. */
  modelAliases?: string[]
  /** Safe inventory from the accepted snapshot, including providers not opted in. */
  subscriptionRotationProviders?: GatewaySubscriptionRotationProvider[]
  /** Active V2 policy revision; absent for legacy snapshots. */
  routingPolicyRevision?: string | null
  /** Effective built-in strategy used for the virtual `auto` model. */
  routingStrategy?: GatewayRoutingStrategy | null
  /** Requested plugin/custom strategy that degraded to reliability. */
  routingStrategyUnavailable?: string | null
  /** True when requests are planned locally without renderer IPC. */
  localRoutingEnabled?: boolean
  /** Settings of the current snapshot that are not in service, and why. */
  snapshotProblems?: GatewaySnapshotProblem[]
}

/** A scoped API key WITH its secret — returned only on create / reveal. */
export interface GatewayApiKey {
  id: string
  name: string
  secret: string
  modelAllowlist: string[]
  /** Run API scopes (ADR-0188). A newly issued key carries none. */
  scopes: GatewayRunApiScope[]
  expiresAtMs: number | null
  enabled: boolean
  rateLimitPerMin: number | null
  /** Cumulative token budget (input + output); `null` = unlimited. */
  quotaTokens: number | null
  /** Tokens consumed so far against `quotaTokens`. */
  quotaUsedTokens: number
  createdAtMs: number
  lastUsedAtMs: number | null
}

/** What a gateway key may do on the Run API. Mirrors `RUN_API_SCOPES`. */
export const GATEWAY_RUN_API_SCOPES = [
  "runs:create",
  "runs:read",
  "runs:cancel",
  "runs:approve",
  "artifacts:read",
  "feedback:write",
] as const
export type GatewayRunApiScope = (typeof GATEWAY_RUN_API_SCOPES)[number]

/** A key with its secret redacted to a fingerprint — the list shape. */
export interface GatewayApiKeyRedacted {
  id: string
  name: string
  modelAllowlist: string[]
  /**
   * Run API scopes this key carries (ADR-0188). Empty — which is what every
   * key issued before scopes existed has — means passthrough only: the chat
   * endpoints work exactly as before and `/v1/runs` refuses the key.
   */
  scopes: GatewayRunApiScope[]
  expiresAtMs: number | null
  enabled: boolean
  rateLimitPerMin: number | null
  quotaTokens: number | null
  quotaUsedTokens: number
  createdAtMs: number
  lastUsedAtMs: number | null
  /** e.g. `sk-cognia-…a1b2` — enough to identify, not to use. */
  secretPreview: string
}

/** Mutable fields on an existing key. Absent = unchanged; explicit `null`
 * clears an optional value (expiry / per-key rate limit / quota). */
export interface GatewayApiKeyPatch {
  name?: string
  modelAllowlist?: string[]
  /** The whole scope set, replaced. An empty array takes every scope away. */
  scopes?: GatewayRunApiScope[]
  expiresAtMs?: number | null
  enabled?: boolean
  rateLimitPerMin?: number | null
  /** Explicit `null` clears the quota (→ unlimited); never resets used. */
  quotaTokens?: number | null
}

/** One entry in an alias's pre-ordered deployment chain. */
export interface GatewaySnapshotEntry {
  providerId: string
  modelId: string
  /** Share of a weighted alias. 0 is tried only after every other entry. */
  weight?: number
  deploymentId?: string
  available?: boolean
  /** `auto` may not pick this model by itself. An alias may still name it. */
  autoExcluded?: boolean
  /** Where it differs from the provider's own. */
  locality?: "local" | "remote"
  /** An absent flag is unknown, not "no". */
  capabilities?: {
    tools?: boolean
    vision?: boolean
    audio?: boolean
    video?: boolean
    structuredOutput?: boolean
    streaming?: boolean
    /** Input tokens it takes: the window minus room for the answer. */
    contextTokens?: number
  }
  /** Blended USD per 1M tokens, for ranking and price ceilings. 0 is free. */
  pricingPer1M?: number
  /** USD per 1M tokens in each direction, for the cap on one request. */
  inputPer1M?: number
  outputPer1M?: number
  /** The provider's median latency. Absent until one was measured. */
  latencyMs?: number
  /** Results of this deployment, or of its provider while it has none. */
  health?: {
    requests: number
    successRate: number
    /** 95th percentile, or the median when that is all there is. */
    latencyMs?: number
    lastErrorAtMs?: number
  }
  /** An open circuit breaker keeps requests away until this time. */
  circuitOpenUntilMs?: number
  conditions?: { maxCostPer1M?: number; maxLatencyMs?: number }
}

/** An alias and its routing-engine-ordered entries. */
export interface GatewayAliasSnapshot {
  alias: string
  /** Explicit aliases own their distribution policy. Legacy snapshots default to priority. */
  distribution?: "priority" | "weighted" | "round-robin"
  entries: GatewaySnapshotEntry[]
  /** Cognia's own guess at a tier rather than an alias the user wrote. */
  isDefault?: boolean
  parameterDefaults?: {
    temperature?: number
    maxTokens?: number
    topP?: number
    frequencyPenalty?: number
    presencePenalty?: number
  }
}

export type GatewayRoutingStrategy =
  | "reliability"
  | "quality"
  | "cost"
  | "speed"
  | "balanced"
  | "adaptive"
  | "least-busy"
  | "difficulty"

export interface GatewayAutoRoutingPolicy {
  modelId: string
  /** One the gateway cannot run, such as a plugin's, falls back to reliability. */
  strategy: GatewayRoutingStrategy | (string & {})
  /** The tiers, low to high. Empty means fast, balanced and powerful. */
  candidateAliases: string[]
  thresholds?: { balanced: number; powerful: number }
  /** Task category to alias, tried before the tiers. */
  categoryAliases?: Record<string, string>
  /**
   * Every model `auto` may use, tried after the tiers. Each tier lists all of
   * them, best first, as positions in `entries`.
   */
  catalog?: {
    entries: GatewaySnapshotEntry[]
    fast: number[]
    balanced: number[]
    powerful: number[]
  }
  /** Where `auto` goes when nothing else can serve: an alias, then entries. */
  fallback?: { alias?: string; entries: GatewaySnapshotEntry[] }
  /** The pair the `difficulty` strategy picks from, while it is set up. */
  difficulty?: {
    threshold: number
    strong: { providerId: string; modelId: string }
    weak: { providerId: string; modelId: string }
  }
}

/** Which providers Cognia may choose on its own. It never binds a named pair. */
export interface GatewayDataPolicySnapshot {
  locality: "any" | "local-only"
  allowedProviderIds?: string[]
  excludedProviderIds: string[]
}

/** Versioned, secret-free policy executed on the Rust request hot path. */
export interface GatewayRoutingPolicySnapshotV2 {
  schemaVersion: 2
  policyRevision: string
  auto: GatewayAutoRoutingPolicy
  /** Deployments tried after the first one. 0 means one attempt. */
  maxFallbackAttempts: number
  dataPolicy?: GatewayDataPolicySnapshot
  /** Tried ahead of the rest, in this order. */
  preferredProviders?: string[]
  maxCostPerRequestUsd?: number
  /** The user's own pre-call filters. Absent runs the built-in ones. */
  filterChain?: string[]
  providerConstraints?: Array<{
    providerId: string
    maxRequestsPerMinute?: number
    maxTokensPerMinute?: number
    dailyCostBudget?: number
    enabled: boolean
    currentRequestsPerMinute?: number
    currentTokensPerMinute?: number
    currentDailyCost?: number
    /** When the day the cost belongs to ends. */
    dailyCostResetsAtMs?: number
  }>
}

/** Why a part of the published settings is not in service. */
export type GatewaySnapshotProblemCode =
  | "provider-duplicate"
  | "provider-header"
  | "provider-account"
  | "provider-invalid"
  | "model-details"
  | "alias-duplicate"
  | "alias-reserved"
  | "alias-invalid"
  | "alias-entry-invalid"
  | "thresholds-invalid"
  | "limit-invalid"

/** One setting the gateway left out. It carries names, never credentials. */
export interface GatewaySnapshotProblem {
  code: GatewaySnapshotProblemCode
  /** The provider or alias it belongs to. */
  subject: string
  detail?: string
}

/** Upstream multi-account rotation strategy — mirrors the app's
 * `ApiKeyRotationStrategy`. */
export type GatewayRotationStrategy = "round-robin" | "random" | "least-used"

/** Wire/auth behavior projected from the Provider Profile Store's
 * TransportProfile (ADR-0090). Absent = legacy protocol defaults. */
export interface GatewayTransportSnapshot {
  authScheme: "x-api-key" | "bearer" | "custom-header"
  authHeaderName?: string
  staticHeaders?: Array<[string, string]>
  forwardedSemanticHeaders?: string[]
}

/**
 * A model's facts as the routing snapshot carries them: the published facts
 * plus the deployment's own price (ADR-0253 §10), which stays on the Host. The
 * person policy hands it to a member's brain; it is never part of a task lease.
 */
export interface GatewaySnapshotModelMetadata extends GatewayModelMetadata {
  pricing?: import("@cognia/provider-types/provider-profile").DeploymentModelPricing
}

export interface GatewaySubscriptionWindow {
  id: string
  usedPct: number
  resetAtMs?: number
  /** Absent for a provider-wide allowance; otherwise exact upstream model ids. */
  modelIds?: string[]
}

export interface GatewaySubscriptionAccountSnapshot {
  accountId: string
  apiKey: string
  baseUrl: string
  protocol?: string
  apiFlavor?: "chat" | "responses"
  transport?: GatewayTransportSnapshot
  expiresAtMs?: number
  lastUsedAtMs: number
  quotaObservedAtMs?: number
  windows: GatewaySubscriptionWindow[]
}

export interface GatewaySubscriptionPoolSnapshot {
  strategy: "allowance-reset"
  /** Bounded observation age; unknown/stale/reset windows never imply free allowance. */
  quotaFreshnessMs: number
  accounts: GatewaySubscriptionAccountSnapshot[]
}

export interface GatewaySubscriptionRotationProvider {
  providerId: string
  accountCount: number
}

/** A provider the gateway can execute against. Credentials stay Rust-side. */
export interface GatewayProviderSnapshot {
  id: string
  /** Provider SDK registry identity when a private ticket uses a deployment id. */
  sourceProviderId?: string
  protocol: string
  apiFlavor?: "chat" | "responses"
  modelMetadata?: GatewaySnapshotModelMetadata[]
  baseUrl: string
  /** Primary / single credential; the fallback when no rotation pool is set. */
  apiKey?: string
  /** Upstream multi-account pool — mirrors the provider's
   * `UserProviderSettings.apiKeys[]` so the gateway rotates / fails over across
   * the same accounts the chat pipeline does. */
  apiKeys?: string[]
  /** Rotation strategy for the pool; `undefined` = round-robin. */
  rotationStrategy?: GatewayRotationStrategy
  /** Whether the pool actually rotates (mirrors `apiKeyRotationEnabled`). */
  rotationEnabled?: boolean
  enabled: boolean
  /** "local" when its requests stay on this device or its private network. */
  locality?: "local" | "remote"
  /**
   * What its requests are paid with. One that started on a subscription never
   * moves to another kind; absent is not known to be a subscription.
   */
  billing?: "subscription" | "metered"
  models: string[]
  /** Projection policy: an explicit disable must not be rescued by a vault key. */
  credentialFallbackAllowed?: boolean
  /** Provider Profile Store deployment this entry projects (ADR-0090). */
  deploymentId?: string
  /** Transport behavior override; absent = legacy protocol defaults. */
  transport?: GatewayTransportSnapshot
  subscriptionPool?: GatewaySubscriptionPoolSnapshot
  /** Exact chosen account; explicit selections and frozen tickets never expand beyond it. */
  selectedSubscriptionAccountId?: string
}

/** Routing + credential snapshot pushed into the Rust gateway. */
export interface GatewayRoutingSnapshot {
  subscriptionRotationProviders?: GatewaySubscriptionRotationProvider[]
  aliases: GatewayAliasSnapshot[]
  providers: GatewayProviderSnapshot[]
  generatedAtMs: number
  /** Present on V2 publishers; absent snapshots retain legacy priority behavior. */
  routingPolicy?: GatewayRoutingPolicySnapshotV2
  /** Provider Profile Store CAS version this snapshot projects (R3). */
  profileVersion?: number
  /** Publisher identity; required alongside profileVersion. */
  authority?: "renderer" | "profile-store"
  /**
   * The Router + Fusion surfaces this host has switched on (ADR-0188).
   * Absent means both off, which is the default and leaves every gateway
   * endpoint exactly as it was.
   */
  routerFusion?: GatewayRouterFusionSwitches
}

/** Mirrors `RouterFusionGatewaySwitches` in `crates/cognia-gateway/src/runs.rs`. */
export interface GatewayRouterFusionSwitches {
  /** `/v1/runs` and the `cognia/*` virtual models. */
  runsEnabled: boolean
  /** Ledger every model call the gateway proxies. */
  passthroughLedgerEnabled: boolean
}

/** Result of a snapshot push — a rejected push (stale/conflicting version)
 * keeps the previous snapshot serving and reports why. */
export interface GatewayPushSnapshotResult {
  accepted: boolean
  profileVersion?: number | null
  reason?: string | null
}

/** Inference-plane operations a route ticket may perform. */
export type GatewayTicketOperation =
  "chat" | "count-tokens" | "models" | "embeddings" | "responses" | "decisions"

/**
 * Optional consumption ceiling on a route ticket. `spent*` are registry-owned
 * counters (reset at mint); a mint request only sets the `max*` members.
 */
export interface GatewayTicketBudget {
  maxTokens?: number | null
  spentTokens?: number
  maxRequests?: number | null
  spentRequests?: number
  maxRequestsPerMin?: number | null
}

/** Route-ticket metadata (never the secret) — ADR-0090 §3.4. */
export interface GatewayRouteTicket {
  ticketId: string
  routePinId: string
  executionFingerprint: string
  sessionId: string
  parentSessionId?: string | null
  candidates: Array<{ deploymentId: string; modelId: string }>
  modelBindings: Record<string, string>
  selectorDeployments?: Record<string, string>
  strictSelectors?: boolean
  credentialAffinity: "session-sticky" | "sticky-with-failover" | "per-request"
  allowAuthFailover?: boolean
  routePolicy: string
  issuedAtMs: number
  expiresAtMs: number
  profileVersion?: number | null
  revoked?: boolean
  /** Absent on records minted before scoping existed ⇒ chat + count-tokens + models. */
  operations?: GatewayTicketOperation[]
  /** Absent ⇒ unmetered. */
  budget?: GatewayTicketBudget | null
}

/** Mint request for a route ticket (frozen spec projection). */
export interface GatewayMintRouteTicketRequest {
  /** Ephemeral task-specific upstreams; retained only inside the ticket lease. */
  providerOverrides?: GatewayProviderSnapshot[]
  sessionId: string
  parentSessionId?: string
  executionFingerprint: string
  /** May be empty when `model` is given: Rust derives the candidates from it. */
  candidates: Array<{ deploymentId: string; modelId: string }>
  /**
   * Omit to let Rust bind `primary` and the `sonnet` / `haiku` / `opus`
   * family selectors from `model` (`route_planner::default_model_bindings`).
   * Without bindings Claude Code's first background haiku turn fails closed.
   */
  modelBindings?: Record<string, string>
  selectorDeployments?: Record<string, string>
  strictSelectors?: boolean
  /** The model the execution will ask for. */
  model?: string
  credentialAffinity: "session-sticky" | "sticky-with-failover" | "per-request"
  allowAuthFailover?: boolean
  routePolicy: string
  ttlMs?: number
  /** Omit for the deny-safe default scope (chat, count-tokens, models). */
  operations?: GatewayTicketOperation[]
  /** Only `maxTokens` / `maxRequests` / `maxRequestsPerMin` are read. */
  budget?: Pick<GatewayTicketBudget, "maxTokens" | "maxRequests" | "maxRequestsPerMin">
}

/**
 * The ceilings a caller may set on a task lease. Spend counters are the
 * gateway's own and always start at zero.
 */
export type GatewayTaskBudget = Pick<
  GatewayTicketBudget,
  "maxTokens" | "maxRequests" | "maxRequestsPerMin"
>

/** Mint response: the secret appears ONCE and must never be persisted. */
export interface GatewayMintedRouteTicket {
  ticket: GatewayRouteTicket
  secret: string
}

/**
 * One durable request-log row (from the `gateway://request-log` event, also
 * the persisted Dexie shape). Emitted once per request — success, upstream
 * failure, or middleware rejection.
 */
export type GatewayStreamOutcome = "complete" | "error" | "cancelled"

export interface GatewayRequestLogRow extends GatewayAccountScope {
  id: string
  /** Ingress request id shared with all upstream `GatewayRequestOutcome` attempts. */
  requestId?: string | null
  /** Trusted gateway-derived conversation identity; older rows may omit it. */
  sessionId?: string | null
  /**
   * The Cognia conversation an external agent's gateway task ran this request
   * for, stamped when the row is stored. Its usage rows are filed under that
   * conversation, so the log links there instead of to `gateway:<sessionId>`.
   */
  conversationId?: string | null
  at: string
  route: string
  remoteIp: string
  keyId: string | null
  model: string | null
  providerId: string | null
  status: number
  latencyMs: number
  inputTokens: number | null
  outputTokens: number | null
  error: string | null
  stream: boolean
  /** Business terminal status for streaming responses, independent of HTTP wire status. */
  streamOutcome?: GatewayStreamOutcome | null
  /** True when latency could not be measured (distinguished from real 0 ms measurements; F02). */
  latencyUnknown?: boolean
  /**
   * True when the gateway answered without an upstream call (the local
   * `count_tokens` estimate). Such rows never draw quota or train cooldowns.
   */
  synthesized?: boolean
  decisionId?: string | null
  policyRevision?: string | null
  strategy?: GatewayRoutingStrategy | string | null
  distribution?: "priority" | "weighted" | "round-robin" | null
  routingLatencyMs?: number | null
  selectedDeployment?: string | null
  attempts?: Array<{
    providerId: string
    modelId: string
    deploymentId?: string | null
    status?: number | null
    latencyMs: number
    reason?: string | null
    keyFingerprint?: string | null
  }>
  fallbackReason?: string | null
  keyFingerprint?: string | null
}

/** Per-attempt outcome (from the `gateway://request-outcome` event). */
export interface GatewayRequestOutcome extends GatewayAccountScope {
  providerId: string
  modelId: string
  deploymentId?: string | null
  /** Redacted upstream credential identity; never contains the secret. */
  keyFingerprint?: string | null
  /** The account of a subscription pool that sent the request. */
  subscriptionAccountId?: string | null
  ok: boolean
  latencyMs: number
  inputTokens: number | null
  outputTokens: number | null
  errorMessage: string | null
  /** Upstream-derived cooldown window (W1.1) — feeds the breaker's dynamic
   * cooldown. Present only on a 429/529 with a recovery hint. */
  retryAfterMs?: number | null
  /** Gateway-derived affinity session key (W1.3) — a successful outcome pins
   * this deployment; a permanent failure releases the pin. */
  sessionId?: string | null
  /** The request this outcome answers: the key its usage row is booked under. */
  requestId?: string | null
  /** Zero-based attempt index within the logical request. */
  attemptIndex?: number | null
  /** Unique attempt correlation id (`<requestId>:attempt:<index>`). */
  attemptId?: string | null
  /** True when the client cancelled the request/download; never penalizes provider health or breaker. */
  cancelled?: boolean
  /**
   * The Passthrough Ledger books this request's usage itself (ADR-0188); the
   * renderer writes no row of its own for it.
   */
  ledgered?: boolean
}

/** One cooling / permanently-disabled upstream key (from
 * `gateway_list_cooldowns`; W1.1 + W3.1). Mirrors Rust `CooldownRow`. */
export interface GatewayKeyCooldown {
  providerId: string
  /** Key fingerprint (last 4 chars) — never the secret. */
  keyHint: string
  /** Epoch-ms the cooldown lifts; ignored when `permanent`. */
  untilMs: number
  permanent: boolean
  reason: string
}

/** One candidate's result from the upstream self-check (`gateway_probe_upstream`,
 * the IPC path onto the loopback-only `/healthz/upstream` route). Mirrors Rust
 * `UpstreamProbeResult`. */
export interface GatewayUpstreamProbeResult {
  providerId: string
  modelId: string
  ok: boolean
  /** Upstream HTTP status; `null` when the connection itself failed. */
  status: number | null
  latencyMs: number
  error: string | null
}

export const GATEWAY_REQUEST_LOG_EVENT = "gateway://request-log"
export const GATEWAY_REQUEST_OUTCOME_EVENT = "gateway://request-outcome"
export const GATEWAY_DECIDE_EVENT = "gateway://decide"
export const GATEWAY_SNAPSHOT_INVALIDATED_EVENT = "gateway://snapshot-invalidated"

/** Models authorized within one task deployment and account. */
/** The extra models one gateway task may reach, beside its primary. */
export interface GatewayTaskModelPlan {
  /** Plan models other than the primary, each one the task's deployment lists. */
  additionalModels: string[]
  /**
   * Reserved selector→model aliases. Slice 1 always sends `{}`: every runtime
   * names its models by their real IDs, and a strict ticket adds an identity
   * binding for each plan model itself. Pinned by the manager tests.
   */
  modelBindings: Record<string, string>
  /** Client selectors authorized on another selected provider/account. */
  bindings?: Record<string, { providerId: string; modelId: string; accountId?: string | null }>
  /** Resolved private deployment for each selector, frozen by the issuer. */
  selectorDeployments?: Record<string, string>
}

export interface GatewayPrepareLocalTaskRequest {
  requestId: string
  expectedOwnerAccountId?: string | null
  expectedAccountGeneration?: number
  claimDeadlineMs?: number
  mint: GatewayMintRouteTicketRequest
}

export interface GatewayPreparedLocalTask {
  ticketId: string
  secret: string
  boundPort: number
  accountGeneration: number
  leaseHandle: string
  claimDeadlineMs: number
}

export interface GatewayReleaseLocalTaskRequest {
  leaseHandle: string
  expectedAccountGeneration?: number
}
