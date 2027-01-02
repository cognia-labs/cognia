/**
 * Execution engine for plugin and third-party integration actions.
 *
 * Enforces outbound personal-egress and PII policies, resolves action
 * availability and consumer grants, performs authenticated requests, and
 * manages approval-gated integration jobs.
 */
import { passesLuhn } from "@cognia/redact"
import {
  assertPersonalEgress,
  runPersonalEgressOperation,
  PersonalEgressDeniedError,
} from "@/lib/execution/personal-egress"
import {
  bindPersonalOperationSources,
  copyPersonalOperation,
  personalOperationSources,
} from "@/lib/execution/personal-operation"
import * as personalSinkHost from "@/lib/execution/personal-sink"
import {
  createPluginCredentialAccess,
  pluginExecutionContext,
  restrictPluginCredentialContext,
  withPluginJobExecutionContext,
} from "@/lib/plugin/core/invocation-identity"
import {
  LOCAL_PERSON_RUN,
  resolveRunActingIdentity,
  startJobExecutionRun,
  startToolExecutionRun,
  finishToolExecutionRun,
} from "@/lib/execution/acting-authority"
import {
  assertPersonalSink,
  explicitHostPersonalSinkContext,
  type PersonalSinkContext,
} from "@/lib/execution/personal-sink"
import {
  hasUnknownIntegrationWrite,
  isIntegrationActionJobTerminal,
  reconcileIntegrationJobExecutions,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import {
  isPluginRuntimeDetached,
  isPluginRuntimeStarting,
} from "@/lib/plugin/lifecycle/runtime-state"
import {
  admitPersonalCredential,
  LOCAL_PERSON,
  PersonalCredentialRefusedError,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import type {
  ExecuteIntegrationActionInput,
  IntegrationActionHandler,
  IntegrationActionHandlerContext,
  IntegrationActionJob,
  IntegrationAccount,
  IntegrationBotBindingRef,
  IntegrationRequestInit,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { ExternalCapability } from "@cognia/plugin-contract/types/external-service"
import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"
import {
  getConnectionManager,
  ConnectionUnavailableError,
  ConnectionRevisionChanged,
  type ConnectionCredentials,
} from "@/lib/plugin/auth/connection-manager"
export { ConnectionRevisionChanged } from "@/lib/plugin/auth/connection-manager"
import { ConnectionKeyUnavailable } from "@/lib/plugin/auth/connection-keys"
import { listConsumerGrants, listServiceConnections } from "@/lib/db/external-services"
import {
  authorizeExternalCapability,
  extractCapabilityResourceScopes,
} from "@/lib/external-services/grants"
import { createCredentialEchoMask, hasNoLeakingPiiDeep } from "@cognia/redact"
import { evaluateFetchTarget } from "@cognia/network-guard"
import { isBodylessResponse } from "@cognia/web-search/bounded-response"
import { liveQuery } from "dexie"
import { loggers } from "@cognia/logging"
import {
  appendIntegrationAudit,
  cancelIntegrationActionJobRecord,
  claimIntegrationActionJob,
  enqueueIntegrationActionJob,
  findIntegrationActionJobByIdempotencyKey,
  getIntegrationAccount,
  getIntegrationActionJob,
  listDueIntegrationActionJobIds,
  listIntegrationActionJobAccounts,
  updateIntegrationAccount,
  updateIntegrationActionJob,
} from "@/lib/db/integrations"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import {
  authStrategyMatchesProvider,
  connectionMetadata,
} from "@/lib/plugin/auth/connection-access"
import { classifyIntegrationResponse } from "@/lib/external-services/routing"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { validateAgainstJsonSchema } from "@/lib/workflow/nodes/ai/schema-validate"
import { isLeaseLostError } from "@/lib/workflow/runtime/run-lease"
import { raceWithAbortSignal } from "@cognia/primitives/with-timeout"
import {
  getIntegrationActionHandler,
  getRegisteredIntegration,
  integrationToolName,
  subscribeIntegrationRegistry,
} from "@/lib/integrations/registry"
import { runGithubIssueLoop } from "@/lib/integrations/github-issue-loop"
import { isTauri } from "@/lib/tauri"
import {
  assertBotIntegrationAction,
  canonicalIntegrationValue,
} from "@/lib/plugin/api/bot-integration-binding"
import {
  githubActionTargets,
  githubRequestApiBaseUrl,
  githubRequestTargets,
  githubWebHost,
  isGithubWriteAction,
} from "@/lib/policy/action-review/github-targets"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import type { AuthConnectionRow } from "@/lib/db/auth-connections"
import type { OutboundTarget } from "@/lib/policy/action-review/outbound-targets"
import {
  heldJobAnswerReceipt,
  OUTBOUND_FENCED_ERROR,
  OUTBOUND_HELD_REQUEST_ERROR,
  planIntegrationWrite,
  type IntegrationAuthorization,
  type IntegrationReceipt,
  type IntegrationWriteDecision,
  type IntegrationWritePlanInput,
} from "@/lib/policy/action-review/plan-integration"
import { createActionDrain } from "./action-drain"
import { isGithubProvider, isUnverifiedGithubAccount } from "./github-account"
import {
  GithubInstallationUnavailable,
  resentGithubTarget,
  shouldResendGithubRequest,
  type GithubResend,
} from "./github-app-tokens"
import { githubHostOfConnection } from "./github-connection"
import {
  ACCEPTED_PERMISSIONS,
  assertGithubNotPaused,
  GithubAccountUnverified,
  githubKeyTarget,
  githubRefusalAnswer,
  githubRefusalMessage,
  githubRequestTarget,
  githubWaitUntil,
  noteGithubAnswer,
  type GithubAuthority,
} from "./github-request"
import { looksUpEarlierWrite } from "./github-write-lookup"
import { pushHeldIntegrationJob, withdrawHeldIntegrationJob } from "./outbound-hold"
import { isIntegrationRuntimeOwner } from "./runtime-owner"
import {
  confirmedWriteDigest,
  holdsOnlyOwnGithubContent,
  isConfirmedWrite,
  issuePublicationMarker,
  sendsOnlyConfirmed,
  type ConfirmedRequest,
} from "./confirmed-write"

/**
 * Who asks for an integration write, as the host knows it (ADR-0239).
 * Host-only: never part of the plugin-facing `ExecuteIntegrationActionInput`,
 * so a plugin cannot claim to be a chat tool call or a workflow step. A Bot
 * binding is resolved by the host itself; anything else is the plugin's own
 * code.
 */
export type IntegrationActionCaller =
  | { kind: "tool-call"; sessionId?: string; executionRunId?: string; signal?: AbortSignal }
  | { kind: "workflow"; workflowId: string; runId: string; signal?: AbortSignal }
  /**
   * A person confirmed this exact write by hand (a writeback or publish
   * dialog). Its human receipt is the write's authority; the outbound policy
   * does not hold it.
   */
  | {
      kind: "person"
      surface: string
      sessionId?: string
      localAuthorization?: import("@/lib/execution/acting-authority").LocalPersonRun
      /**
       * The surface showed the complete input before the person pressed send.
       * Only then may the write use the person's own token (`confirmed-write.ts`).
       */
      sawInput?: true
    }

/** Who answers a held job: only a person releases it (ADR-0239). */
export interface IntegrationJobAnswer {
  actor?: "person"
  /** A person allowed the recipients for the rest of the request. */
  forRequest?: boolean
  /** The caller that waits for the approved job. Stopping it cancels the job. */
  signal?: AbortSignal
}

const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"])

/** Safe prompt payload for ADR-0246; never includes credentials or request bodies. */
export class ConsumerGrantRequired extends Error {
  constructor(
    readonly connectionRef: string,
    readonly consumerPluginId: string,
    readonly operation: string,
    readonly revision: number
  ) {
    super("A consumer grant is required for this connection operation")
    this.name = "ConsumerGrantRequired"
  }
}

interface RequestOperation {
  actionId: string
  input: Record<string, unknown>
}

const accessOf = (method: string) =>
  READ_METHODS.has(method.toUpperCase()) ? ("read" as const) : ("write" as const)

/**
 * Runs before credential resolution, again at dispatch, and for queued handlers.
 * Action operations use operationId or <integrationId>.<actionId>. Raw requests
 * use <integrationId>.request.<UPPERCASE_METHOD>, with GET/HEAD/OPTIONS as reads.
 * These are the same exact/prefix-wildcard operationPatterns as action grants.
 */
async function authorizeAccountConnection(
  account: IntegrationAccount & Pick<IntegrationAccountRow, "installation">,
  method: string,
  operation?: RequestOperation,
  expectedRevision?: number
) {
  if (isUnverifiedGithubAccount(account)) throw new GithubAccountUnverified(account.id)
  if (account.installation === "revoked")
    throw new GithubInstallationUnavailable("revoked", { access: accessOf(method) })
  if (account.connectionId === undefined) return undefined
  const manager = getConnectionManager()
  let connection
  try {
    connection = await manager.getConnection(
      account.connectionId as AuthConnectionRef,
      expectedRevision
    )
    if (
      connection.providerId !== account.providerId ||
      connection.ownerPluginId !== account.providerOwnerPluginId
    )
      throw new ConnectionUnavailableError("provider-owner-changed")
  } catch (error) {
    // The refusal marked the account when it came, and named the reason (ADR-0287).
    if (
      isGithubProvider(account.providerId) &&
      error instanceof ConnectionUnavailableError &&
      error.reason === "needs-reauth"
    )
      throw new ConnectionKeyUnavailable("key-rejected", { access: accessOf(method) })
    // A revision race is not an outage: the caller re-authorizes at the new revision.
    if (error instanceof ConnectionUnavailableError || error instanceof ConnectionRevisionChanged)
      await updateIntegrationAccount(account.pluginId, account.id, {
        health: error instanceof ConnectionUnavailableError ? "revoked" : "degraded",
        status: {
          health: "degraded",
          code:
            error instanceof ConnectionUnavailableError
              ? "connection-unavailable"
              : "connection-revision-changed",
          checkedAt: new Date().toISOString(),
          recoveryAction: "reauthorize",
        },
      })
    throw error
  }
  // Availability is authoritative on the Host connection. A previous outage
  // marked the projection needs-auth; restore it before checking its grants.
  if (account.health === "revoked")
    await updateIntegrationAccount(account.pluginId, account.id, { health: "unknown" })
  if (connection.ownerPluginId === account.pluginId) return connection
  const definition = getRegisteredIntegration(account.pluginId, account.integrationId)?.definition
  const action =
    operation && definition?.actions.find((candidate) => candidate.id === operation.actionId)
  const operationId = operation
    ? (action?.operationId ?? `${account.integrationId}.${operation.actionId}`)
    : `${account.integrationId}.request.${method.toUpperCase()}`
  const required = () =>
    new ConsumerGrantRequired(connection.id, account.pluginId, operationId, connection.revision)
  if (operation && !action) throw required()
  const projections = (await listServiceConnections({ pluginId: account.pluginId })).filter(
    (candidate) =>
      candidate.providerRef.kind === "integration" &&
      candidate.providerRef.accountId === account.id &&
      candidate.providerRef.authConnectionRef === account.connectionId
  )
  for (const projection of projections) {
    const capability: ExternalCapability = {
      pluginId: account.pluginId,
      serviceId: projection.serviceId,
      providerId: projection.providerId,
      capabilityId: operation?.actionId ?? operationId,
      operationId,
      kind: "action",
      risk: action ? action.risk : READ_METHODS.has(method.toUpperCase()) ? "read" : "write",
      scopeSelectors: action?.scopeSelectors,
      surfaces: projection.enabledSurfaces,
    }
    const scopes = extractCapabilityResourceScopes(capability, operation?.input)
    if (!scopes.ok) continue
    const authorization = authorizeExternalCapability({
      capability,
      connection: projection,
      grants: await listConsumerGrants(projection.id, account.pluginId),
      context: {
        interactive: false,
        integrationAccountId: account.id,
        consumerPluginId: account.pluginId,
        connectionRevision: connection.revision,
        resourceScopes: scopes.scopes,
      },
    })
    if (authorization.decision === "allow") return connection
  }
  await updateIntegrationAccount(account.pluginId, account.id, {
    health: "degraded",
    status: {
      health: "degraded",
      code: "consumer-grant-required",
      checkedAt: new Date().toISOString(),
      recoveryAction: "review-permissions",
    },
  })
  throw required()
}

const OPAQUE_CURSOR_KEYS = new Set([
  "page_token",
  "sync_token",
  "next_page_token",
  "cursor",
  "continuation_token",
  "scroll_id",
])

const OPAQUE_ID_KEYS = new Set(["meeting_id", "meeting_no", "reserve_id", "room_id"])

const OPAQUE_PROTOCOL_HEADERS = new Set([
  "etag",
  "if-none-match",
  "idempotency-key",
  "x-request-id",
])

// Word-bounded secret & PII smuggling guards covering every detector class in
// `@cognia/redact` that could otherwise fit inside opaque vendor tokens/IDs.
const KNOWN_SECRET_PREFIX_RE =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|EAA[A-Za-z0-9]{20,}|(?<![.:/])1\/\/[0-9A-Za-z_-]{20,})\b/
const DASHED_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/
const CREDENTIAL_PATH_RE = /(?:^|[\\/])\.(?:ssh|aws|kube|gnupg|config[\\/]gcloud)(?![\w.-])/i
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/
const CN_ID_RE = /\b\d{17}[\dXx]\b/
const PASSPORT_RE = /\b(?:[A-Z]{1,2}\d{7,8}|[EeGg]\d{8}|[Ee][HhJj]\d{7})\b/
const CN_OR_US_PHONE_RE = /^(?:1\d{10}|\d{10,11})$/
// 13-16 digit contiguous or dashed payment cards; 19-digit vendor Snowflake IDs
// starting with 6/7 (e.g. Feishu meeting_id `7453201511283036672`) are distinct.
const PAYMENT_CARD_SHAPE_RE =
  /(?:^|\D)(?:\d(?:[ -]?\d){12,15}|(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|3[47]\d{13}|6(?:011|5\d{2})\d{12}|62\d{14,17}|35\d{14}))(?:\D|$)/
// Base64 padding `=` is permitted ONLY at the tail (`={0,2}`), never inside the
// value (which prevents `AWS_SECRET_ACCESS_KEY=...` / `api_key=...` smuggling).
const OPAQUE_CURSOR_VALUE_RE = /^[A-Za-z0-9_./+-]{1,510}={0,2}$/
const OPAQUE_ID_VALUE_RE = /^[A-Za-z0-9_-]{1,64}$/
const MEETING_PIN_VALUE_RE = /^[A-Za-z0-9]{1,12}$/
const OPAQUE_HEADER_TOKEN_RE = /^(?:W\/)?"?[A-Za-z0-9_/+=-]{1,128}"?$/
const OPAQUE_HEADER_INNER_RE = /^[A-Za-z0-9_/+-]{1,126}={0,2}$/
const VENDOR_SNOWFLAKE_PATH_RE = /(\/(?:meetings|reserves|rooms)\/)([67]\d{18})(?=[/?#]|$)/g
const JSON_OPAQUE_STRING_PAIR_RE =
  /"(page_token|sync_token|next_page_token|cursor|continuation_token|scroll_id|meeting_id|meeting_no|reserve_id|room_id|password)"(\s*:\s*)"([^"\\]*)"/gi
const JSON_OPAQUE_ID_NUMBER_PAIR_RE =
  /"(meeting_id|meeting_no|reserve_id|room_id)"(\s*:\s*)([67]\d{18})\b/gi
const JSON_MEETING_IDS_ARRAY_RE = /"(meeting_ids|reserve_ids|room_ids)"(\s*:\s*)\[([^\]]*)\]/gi

const EMBEDDED_CARD_CANDIDATE_RE = /\b\d(?:[ -]?\d){12,18}\b/g

function isPaymentCardDigits(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) return false
  if (!passesLuhn(digits)) return false
  if (digits.length <= 16) return true
  return /^62\d{14,17}$/.test(digits)
}

function looksLikePaymentCard(value: string): boolean {
  const digits = value.replace(/[ -]/g, "")
  if (isPaymentCardDigits(digits)) return true
  if (/^\d{4}(?:[ -]\d{4}){3}$/.test(value)) return true
  for (const match of value.matchAll(EMBEDDED_CARD_CANDIDATE_RE)) {
    const candidateDigits = match[0].replace(/[ -]/g, "")
    if (isPaymentCardDigits(candidateDigits)) return true
  }
  return PAYMENT_CARD_SHAPE_RE.test(value) && value.includes("-")
}

function containsDisallowedSecretOrPiiMarker(value: string): boolean {
  return (
    KNOWN_SECRET_PREFIX_RE.test(value) ||
    DASHED_SSN_RE.test(value) ||
    CREDENTIAL_PATH_RE.test(value) ||
    JWT_RE.test(value) ||
    IPV4_RE.test(value) ||
    CN_ID_RE.test(value) ||
    PASSPORT_RE.test(value) ||
    looksLikePaymentCard(value)
  )
}

function isSafeOpaqueCursorValue(value: string): boolean {
  return OPAQUE_CURSOR_VALUE_RE.test(value) && !containsDisallowedSecretOrPiiMarker(value)
}

function isSafeOpaqueIdValue(value: string): boolean {
  return OPAQUE_ID_VALUE_RE.test(value) && !containsDisallowedSecretOrPiiMarker(value)
}

function isSafeMeetingPinValue(value: string): boolean {
  if (!MEETING_PIN_VALUE_RE.test(value)) return false
  if (CN_OR_US_PHONE_RE.test(value)) return false
  return !containsDisallowedSecretOrPiiMarker(value)
}

function isSafeOpaqueHeaderValue(value: string): boolean {
  if (!OPAQUE_HEADER_TOKEN_RE.test(value)) return false
  const inner = value.replace(/^W\//, "").replace(/^"|"$/g, "")
  if (!OPAQUE_HEADER_INNER_RE.test(inner)) return false
  return !containsDisallowedSecretOrPiiMarker(inner)
}

function sanitizeRawUrlForPiiScan(rawUrl: string): string {
  // Operate directly on the raw URL string (never via `URLSearchParams.append`)
  // so remaining query params keep their exact wire representation and cannot
  // evade `@cognia/redact` detectors via percent-encoding drift.
  const hashIdx = rawUrl.indexOf("#")
  const withoutHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
  const hashPart = hashIdx >= 0 ? rawUrl.slice(hashIdx) : ""
  const queryIdx = withoutHash.indexOf("?")
  const basePath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash
  const rawQuery = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : ""

  const cleanedPath = basePath.replace(
    VENDOR_SNOWFLAKE_PATH_RE,
    (match, prefix: string, id: string) =>
      looksLikePaymentCard(id) ? match : `${prefix}<VENDOR_ID>`
  )
  if (queryIdx < 0) return `${cleanedPath}${hashPart}`

  const keptSegments: string[] = []
  for (const segment of rawQuery.split("&")) {
    const eqIdx = segment.indexOf("=")
    if (eqIdx <= 0) {
      keptSegments.push(segment)
      continue
    }
    const rawKey = segment.slice(0, eqIdx)
    const rawVal = segment.slice(eqIdx + 1)
    const lowerKey = rawKey.toLowerCase()
    let decodedVal = rawVal
    try {
      decodedVal = decodeURIComponent(rawVal)
    } catch {
      keptSegments.push(segment)
      continue
    }
    const safeCursor = OPAQUE_CURSOR_KEYS.has(lowerKey) && isSafeOpaqueCursorValue(decodedVal)
    const safeId = OPAQUE_ID_KEYS.has(lowerKey) && isSafeOpaqueIdValue(decodedVal)
    if (safeCursor || safeId) continue
    keptSegments.push(segment)
  }
  return keptSegments.length > 0
    ? `${cleanedPath}?${keptSegments.join("&")}${hashPart}`
    : `${cleanedPath}${hashPart}`
}

function sanitizeRawJsonBodyForPiiScan(rawBody: string): string {
  // Replace ONLY validated opaque leaf tokens directly inside the raw JSON text
  // without `JSON.parse`/`JSON.stringify` so duplicate keys and `"__proto__"`
  // payloads can never drop or hide PII/secrets from the scanner.
  let out = rawBody.replace(
    JSON_OPAQUE_STRING_PAIR_RE,
    (match, key: string, sep: string, val: string) => {
      const lower = key.toLowerCase()
      if (OPAQUE_CURSOR_KEYS.has(lower) && isSafeOpaqueCursorValue(val)) {
        return `"${key}"${sep}"<OPAQUE>"`
      }
      if (OPAQUE_ID_KEYS.has(lower) && isSafeOpaqueIdValue(val)) {
        return `"${key}"${sep}"<OPAQUE>"`
      }
      if (lower === "password" && isSafeMeetingPinValue(val)) {
        return `"${key}"${sep}"<PIN>"`
      }
      return match
    }
  )
  out = out.replace(JSON_OPAQUE_ID_NUMBER_PAIR_RE, (match, key: string, sep: string, id: string) =>
    looksLikePaymentCard(id) ? match : `"${key}"${sep}0`
  )
  out = out.replace(JSON_MEETING_IDS_ARRAY_RE, (match, key: string, sep: string, inner: string) => {
    const sanitizedInner = inner.replace(/"([^"\\]*)"/g, (itemMatch, itemVal: string) =>
      isSafeOpaqueIdValue(itemVal) ? '"<OPAQUE>"' : itemMatch
    )
    return sanitizedInner === inner ? match : `"${key}"${sep}[${sanitizedInner}]`
  })
  return out
}

/**
 * Produce a PII-scan projection of an integration HTTP request (Fix 3.2):
 * masks ONLY strictly shape-validated opaque vendor cursors, 19-digit vendor
 * Snowflake IDs, short alphanumeric meeting PINs (<=12 chars), and opaque
 * protocol headers in-place on the raw wire strings — preserving duplicate JSON
 * keys, `"__proto__"`, raw query encoding, and every PII/secret detector.
 */
export function sanitizeForIntegrationPiiScan(input: {
  url: string
  headers?: Record<string, string>
  body?: string
}): { url: string; headers?: Record<string, string>; body?: string } {
  const scannedUrl = sanitizeRawUrlForPiiScan(input.url)

  let scannedHeaders: Record<string, string> | undefined
  if (input.headers) {
    const kept: Record<string, string> = {}
    for (const [k, v] of Object.entries(input.headers)) {
      const lower = k.toLowerCase()
      if (OPAQUE_PROTOCOL_HEADERS.has(lower) && isSafeOpaqueHeaderValue(v)) continue
      kept[k] = v
    }
    if (Object.keys(kept).length > 0) scannedHeaders = kept
  }

  let scannedBody: string | undefined = input.body
  if (typeof input.body === "string") {
    const trimmed = input.body.trim()
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      scannedBody = sanitizeRawJsonBodyForPiiScan(input.body)
    }
  }

  return {
    url: scannedUrl,
    ...(scannedHeaders ? { headers: scannedHeaders } : {}),
    ...(scannedBody !== undefined ? { body: scannedBody } : {}),
  }
}

/**
 * Host-owned lookup of whether `account` holds an active, user-approved
 * Consumer Grant (ADR-0246 `CapabilityGrant`) for `method` / `operation`.
 */
async function resolveExplicitConsumerGrant(
  account: IntegrationAccountRow,
  method: string,
  operation?: RequestOperation,
  scope?: {
    sessionId?: string
    workflowId?: string
    hostBotOnly?: boolean
    grantId?: string
    revision?: number
  }
): Promise<{ grantId: string; operationId: string } | undefined> {
  if (!account.connectionId) return undefined
  let connection: AuthConnectionRow
  try {
    connection = await getConnectionManager().getConnection(
      account.connectionId as AuthConnectionRef
    )
  } catch {
    return undefined
  }
  if (
    connection.status !== "connected" ||
    connection.providerId !== account.providerId ||
    connection.ownerPluginId !== account.providerOwnerPluginId
  ) {
    return undefined
  }
  const definition = getRegisteredIntegration(account.pluginId, account.integrationId)?.definition
  const action =
    operation && definition?.actions.find((candidate) => candidate.id === operation.actionId)
  if (operation && !action) return undefined
  const upperMethod = method.toUpperCase()
  if (
    scope?.hostBotOnly &&
    (connection.ownerPluginId === account.pluginId ||
      connection.principalKind !== "bot" ||
      connection.authMethod !== "client-credentials" ||
      (scope.revision !== undefined && scope.revision !== connection.revision) ||
      action?.risk !== "write" ||
      action.id.includes("*") ||
      account.integrationId.includes("*") ||
      /^request\./i.test(action.id) ||
      (action.operationId !== undefined &&
        action.operationId !== `${account.integrationId}.${action.id}`))
  )
    return undefined
  const operationId = operation
    ? (action?.operationId ?? `${account.integrationId}.${operation.actionId}`)
    : `${account.integrationId}.request.${upperMethod}`
  const risk: ExternalCapability["risk"] = action
    ? action.risk
    : READ_METHODS.has(upperMethod)
      ? "read"
      : upperMethod === "DELETE"
        ? "destructive"
        : "write"
  const projections = (await listServiceConnections({ pluginId: account.pluginId })).filter(
    (candidate) =>
      candidate.providerRef.kind === "integration" &&
      candidate.providerRef.accountId === account.id &&
      candidate.providerRef.authConnectionRef === account.connectionId
  )
  for (const projection of projections) {
    const capability: ExternalCapability = {
      pluginId: account.pluginId,
      serviceId: projection.serviceId,
      providerId: projection.providerId,
      capabilityId: operation?.actionId ?? operationId,
      operationId,
      kind: "action",
      risk,
      scopeSelectors: action?.scopeSelectors,
      surfaces: projection.enabledSurfaces,
    }
    const scopes = extractCapabilityResourceScopes(capability, operation?.input)
    if (!scopes.ok) continue
    const available = await listConsumerGrants(projection.id, account.pluginId)
    const grants = scope?.hostBotOnly
      ? available.filter(
          (grant) =>
            (!scope.grantId || scope.grantId === grant.id) &&
            grant.operationPatterns.includes(operationId)
        )
      : available
    const authorization = authorizeExternalCapability({
      capability,
      connection: projection,
      grants,
      context: {
        interactive: false,
        integrationAccountId: account.id,
        consumerPluginId: account.pluginId,
        connectionRevision: connection.revision,
        ...(scope?.sessionId ? { sessionId: scope.sessionId } : {}),
        ...(scope?.workflowId ? { workflowId: scope.workflowId } : {}),
        resourceScopes: scopes.scopes,
      },
    })
    if (authorization.decision === "allow") {
      return {
        grantId: authorization.grantId ?? grants[0]?.id ?? projection.id,
        operationId,
      }
    }
  }
  return undefined
}

/** An error the outbound policy raised: retrying cannot change it. */
class OutboundPolicyError extends Error {
  readonly outboundPolicy = true
}

/** A plugin-supplied sender header is not a verified account identity. */
export class IntegrationPiiPolicyError extends OutboundPolicyError {
  readonly category = "pii_policy"

  constructor() {
    super(
      "Integration authenticated request blocked by the PII gate. Review identifiers before sending."
    )
    this.name = "IntegrationPiiPolicyError"
  }
}

async function recordIntegrationReceipt(receipt: IntegrationReceipt | undefined): Promise<void> {
  if (!receipt) return
  try {
    const { projectActionReviewSettled } = await import("@/lib/policy/action-review/projection")
    await projectActionReviewSettled(receipt.request, receipt.decision)
  } catch {
    // Audit is best-effort, as at the delivery gateway.
  }
}

/** The GitHub repositories a job writes to, or `[]` for any other job. */
async function githubJobTargets(job: IntegrationActionJob): Promise<OutboundTarget[]> {
  const registered = getRegisteredIntegration(job.pluginId, job.integrationId)
  const action = registered?.definition.actions.find((candidate) => candidate.id === job.actionId)
  if (!registered || !action || !isGithubWriteAction({ definition: registered.definition, action }))
    return []
  const account = await getIntegrationAccount(job.pluginId, job.accountId)
  const host = account ? githubWebHost(await integrationApiBaseUrl(account)) : undefined
  return githubActionTargets(action, job.input, host ? { host } : {})
}

/**
 * Plan every raw request that is not a read, and act on the plan: record its
 * receipt, and throw when the policy holds or refuses it. A synchronous
 * request cannot wait for a person.
 */
async function planAuthenticatedRequest(
  pluginId: string,
  connectorAccountId: string,
  input: string,
  method: string,
  authorization: IntegrationAuthorization,
  payload?: unknown,
  options?: {
    operation?: RequestOperation
    humanApprovedJob?: boolean
    /** The person's confirmation covers this request (`confirmed-write.ts`). */
    released?: boolean
  }
): Promise<void> {
  if (READ_METHODS.has(method)) return
  const account = await getIntegrationAccount(pluginId, connectorAccountId)
  const registered = account ? getRegisteredIntegration(pluginId, account.integrationId) : undefined
  if (!account || !registered) throw new Error("Integration request account is unavailable")
  let apiBaseUrl = githubRequestApiBaseUrl(input, await integrationApiBaseUrl(account))
  if (!apiBaseUrl) {
    // A plugin can reach a known Enterprise host through a different provider
    // account. Classification follows the destination, not that provider.
    const { configuredGithubHosts } = await import("./github-auth")
    apiBaseUrl = (await configuredGithubHosts())
      .map((host) => githubRequestApiBaseUrl(input, host.apiBaseUrl))
      .find((base) => base !== undefined)
  }
  const url = new URL(input)
  const requestUrl = `${url.origin}${url.pathname}`
  const category = apiBaseUrl ? "github" : "integration"
  const grantScope =
    authorization.kind === "plugin" || authorization.kind === "tool-call"
      ? { sessionId: authorization.sessionId }
      : authorization.kind === "workflow"
        ? { workflowId: authorization.workflowId }
        : authorization.kind === "job" && authorization.outbound?.rootSessionId
          ? { sessionId: authorization.outbound.rootSessionId }
          : undefined
  let consumerGrant: { grantId: string; operationId: string } | undefined
  if (category === "integration") {
    consumerGrant =
      (options?.operation
        ? await resolveExplicitConsumerGrant(account, method, options.operation, grantScope)
        : undefined) ?? (await resolveExplicitConsumerGrant(account, method, undefined, grantScope))
  }
  const effectiveAuthorization: IntegrationAuthorization =
    category === "integration" && options?.humanApprovedJob
      ? {
          kind: "person",
          surface: "action-approval",
          ...(authorization.kind === "job" && authorization.outbound?.rootSessionId
            ? { sessionId: authorization.outbound.rootSessionId }
            : {}),
        }
      : authorization
  const plan: IntegrationWritePlanInput = {
    category,
    targets: apiBaseUrl
      ? githubRequestTargets(input, apiBaseUrl)
      : [
          {
            kind: "unknown",
            channel: "integration",
            // No generic recipient contract exists yet. Bind the fingerprint to
            // this exact account and request, without query, fragment or body.
            recipient: JSON.stringify([
              pluginId,
              account.integrationId,
              account.id,
              method,
              requestUrl,
            ]),
          },
        ],
    operation: method,
    payload,
    ...(apiBaseUrl ? { host: githubWebHost(apiBaseUrl) } : {}),
    ...(category === "integration"
      ? {
          request: { integrationId: account.integrationId, method, url: requestUrl },
          ...(consumerGrant ? { consumerGrant } : {}),
        }
      : {}),
    authorization: effectiveAuthorization,
    account: { pluginId, integrationAccountId: account.id },
  }
  const decision = await planIntegrationWrite(
    plan,
    options?.released ? { personalSink: async () => {} } : {}
  )
  await recordIntegrationReceipt(decision.receipt)
  if (decision.action === "deny") throw new OutboundPolicyError(OUTBOUND_FENCED_ERROR)
  if (decision.action === "park") throw new OutboundPolicyError(OUTBOUND_HELD_REQUEST_ERROR)
}

export type VerifiedBotAccount = {
  pluginId: string
  integrationAccountId: string
  binding?: { pluginId: string; ref: IntegrationBotBindingRef }
}

/** What the Host itself saw of one write: that it left, then the status that came back. */
type RemoteWriteProgress = "dispatched" | { status: number }

type AuthenticatedRequestExecutor = <T>(
  pluginId: string,
  connectorAccountId: string,
  input: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
    beforeSend?: () => Promise<void>
    operation?: RequestOperation
    connectionRef?: AuthConnectionRef
    credentialContext?: PersonalCredentialContext
    hostBound?: boolean
    onRemoteWrite?: (progress: RemoteWriteProgress) => void
    verifiedBotAccount?: VerifiedBotAccount
  }
) => Promise<{ status: number; headers: Record<string, string>; data: T }>

// Host-only, never serialized into plugin arguments or new persisted fields.
// Jobs recovered without their admission fail closed; Bot bindings are reverified below.
// The Host enqueue creates this exact execution. Its persisted root survives
// approval, retries and process restarts; approval labels never grant authority.
const jobCredentialContext = (jobId: string): PersonalCredentialContext => ({
  executionRunId: `execution:job:integration:${jobId}`,
})
const BOT_SERVICE_ROOT = "execution:integration-bot:"

const runningControllers = new Map<string, AbortController>()
const runningPerAccount = new Map<string, number>()
const MAX_ACCOUNT_CONCURRENCY = 4

function canClaimIntegrationAction(pluginId: string): boolean {
  return !isPluginRuntimeStarting() && !isPluginRuntimeDetached(pluginId)
}

function shouldProcessIntegrationJob(job: IntegrationActionJob): boolean {
  return (
    canClaimIntegrationAction(job.pluginId) ||
    (hasUnknownIntegrationWrite(job) && !looksUpEarlierWrite(job))
  )
}

const actionDrain = createActionDrain(
  {
    dueIds: () => listDueIntegrationActionJobIds(),
    accountsOf: (ids) => listIntegrationActionJobAccounts(ids, shouldProcessIntegrationJob),
    run: (jobId) => runIntegrationActionJob(jobId),
    running: (accountId) => runningPerAccount.get(accountId) ?? 0,
    onError: (jobId, error) =>
      loggers.plugin.error("Integration action job could not be run", { jobId, error }),
  },
  { total: 16, perAccount: MAX_ACCOUNT_CONCURRENCY, page: 100 }
)
const claimOwner = crypto.randomUUID()
let requestOverride: AuthenticatedRequestExecutor | undefined
let githubIssueLoopExecutor: IntegrationActionHandler = runGithubIssueLoop
let githubIssueLoopDesktopHostOverride: boolean | undefined

export interface IntegrationActionAvailability {
  available: boolean
  reason?: string
}

export function resolveIntegrationActionAvailability(
  pluginId: string,
  integrationId: string,
  actionId: string
): IntegrationActionAvailability {
  if (
    pluginId === "github-delivery" &&
    integrationId === "github" &&
    actionId === "runIssueLoop" &&
    !(githubIssueLoopDesktopHostOverride ?? isTauri())
  ) {
    return {
      available: false,
      reason: "GitHub Issue Loop requires a desktop host.",
    }
  }
  return { available: true }
}

function retryDelayMs(error: unknown, attempts: number): number {
  if (error && typeof error === "object") {
    const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs
    if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)) {
      return Math.max(0, Math.min(24 * 60 * 60 * 1000, retryAfterMs))
    }
    const retryAfter = (error as { retryAfter?: unknown }).retryAfter
    if (typeof retryAfter === "string") {
      const seconds = Number(retryAfter)
      if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
      const at = Date.parse(retryAfter)
      if (Number.isFinite(at)) return Math.max(0, at - Date.now())
    }
  }
  return Math.min(60_000, 1000 * 2 ** (attempts - 1))
}

function assertActionInput(schema: Record<string, unknown>, value: unknown): void {
  const validation = validateAgainstJsonSchema(schema, value)
  if (!validation.ok) {
    throw new Error(`Integration action input is invalid: ${validation.errors.join("; ")}`)
  }
}

function integrationErrorDetail(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object") return {}
  const candidate = error as Record<string, unknown>
  return {
    requestId: candidate.requestId,
    status: candidate.status,
    statusClass: candidate.category,
    retryAfter: candidate.retryAfter,
    rateLimitReset: candidate.rateLimitReset,
  }
}

function trackWrite(writes: (number | undefined)[]): (progress: RemoteWriteProgress) => void {
  let index = -1
  return (progress) => {
    if (progress === "dispatched") index = writes.push(undefined) - 1
    else writes[index] = progress.status
  }
}

/**
 * The service answered that it did not apply the write. A 408 or a 5xx can
 * come after it did; a 2xx whose body was lost certainly did.
 */
function isRefusal(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 408
}

/**
 * Builtin Issue Loop only: raw git credentials obey the same job admission as
 * HTTP. Returns who the credential is opened for.
 */
export async function assertIntegrationJobCredential(
  jobId: string,
  account: IntegrationAccount
): Promise<GithubAuthority> {
  const job = await getIntegrationActionJob(jobId)
  if (
    !job ||
    job.status !== "running" ||
    job.pluginId !== account.pluginId ||
    job.accountId !== account.id
  )
    throw new Error("Integration credential has no executing job")
  if (job.botBinding) {
    const bound = await assertBotIntegrationAction(
      job.botBinding.pluginId,
      job.botBinding,
      job,
      job.botBinding.approvalId
    )
    if (bound.account.pluginId !== account.pluginId || bound.account.id !== account.id)
      throw new Error("Bot integration binding changed")
    return { bot: { pluginId: job.botBinding.pluginId, binding: job.botBinding } }
  }
  const connection = await authorizeAccountConnection(account, "GET", {
    actionId: job.actionId,
    input: job.input,
  })
  const credentialContext = jobCredentialContext(job.id)
  if (connection && connection.principalKind !== "user") return { credentialContext }
  const admission = await admitPersonalCredential(credentialContext, {
    source: account.providerId.startsWith("github") ? "github-user" : "integration-user",
    person: LOCAL_PERSON,
  })
  if (!admission.ok) throw new PersonalCredentialRefusedError(admission)
  return { credentialContext }
}

const MAX_INTEGRATION_RESPONSE_BYTES = 8 * 1024 * 1024

/** The repository an action works for, when the request's address names none. */
function operationRepository({ operation }: { operation?: RequestOperation }): string | undefined {
  const repository = operation?.input.repoFullName
  return typeof repository === "string" && repository ? repository : undefined
}

/** A refusal made here, as the answer a plugin written against GitHub understands. */
function refusedAnswer<T>(error: unknown): {
  status: number
  headers: Record<string, string>
  data: T
} {
  const answer = githubRefusalAnswer(error)
  if (!answer) throw error
  return { status: answer.status, headers: answer.headers, data: { message: answer.message } as T }
}

/** Undefined when GitHub's refusal calls for the same request with another token. */
async function defaultAuthenticatedRequest<T>(
  pluginId: string,
  connectorAccountId: string,
  input: string,
  init: {
    connectionRef?: AuthConnectionRef
    method?: string
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
    beforeSend?: () => Promise<void>
    operation?: RequestOperation
    credentialContext?: PersonalCredentialContext
    hostBound?: boolean
    onRemoteWrite?: (progress: RemoteWriteProgress) => void
    verifiedBotAccount?: VerifiedBotAccount
    released?: () => Promise<boolean>
    /** What was tried for the request already. */
    resend: GithubResend
  }
): Promise<{ status: number; headers: Record<string, string>; data: T } | undefined> {
  const credentialContext = init.hostBound
    ? init.credentialContext
    : restrictPluginCredentialContext(
        "credentialContext" in init ? init.credentialContext : pluginExecutionContext(pluginId),
        pluginExecutionContext(pluginId)
      )
  const account = await getIntegrationAccount(pluginId, connectorAccountId)
  if (!account) throw new Error(`Integration account "${connectorAccountId}" is disabled`)
  if (init.connectionRef !== undefined && account.connectionId !== init.connectionRef)
    throw new ConnectionUnavailableError("connection-binding-changed")
  const registered = getRegisteredIntegration(pluginId, account.integrationId)
  if (!registered) throw new Error(`Integration "${account.integrationId}" is not registered`)
  if (
    !account.connectionId &&
    registered.definition.authStrategies.every((strategy) => strategy.type === "connection")
  )
    throw new ConnectionUnavailableError("connection-required")
  const url = new URL(input)
  // ADR-0176. The third source is the deployment this account's own credential
  // belongs to. A plugin manifest can only declare the vendor's public origin,
  // so without this a GitHub Enterprise account is blocked here before it ever
  // reaches its own server. It widens nothing: the origin comes from the host
  // the user configured on this account, and the credential being sent is the
  // one that server issued.
  const accountOrigin = await integrationApiBaseUrl(account)
    .then((base) => (base ? new URL(base).origin : undefined))
    .catch(() => undefined)
  const allowed = [
    ...(registered.definition.allowedOrigins ?? []),
    ...(account.approvedOrigins ?? []),
    ...(accountOrigin ? [accountOrigin] : []),
  ]
  if (!allowed.includes(url.origin)) {
    throw new Error(`Integration request origin "${url.origin}" is not allowlisted`)
  }
  // Preserve an explicitly bound Enterprise deployment. Public provider
  // origins use native DNS checks on desktop and literal checks on the Web.
  const deployment = accountOrigin === url.origin && accountOrigin !== "https://api.github.com"
  if (
    url.username ||
    url.password ||
    !evaluateFetchTarget(url.href, { allowPrivateHosts: deployment }).allowed
  )
    throw new Error("Integration request destination is not allowed")
  const connection = await authorizeAccountConnection(
    account,
    (init.method ?? "GET").toUpperCase(),
    init.operation
  )
  if (!account.enabled) throw new Error(`Integration account "${connectorAccountId}" is disabled`)
  const provider = getProvider(account.providerId)
  if (!provider) {
    if (connection) {
      await updateIntegrationAccount(pluginId, connectorAccountId, { health: "revoked" })
      throw new ConnectionUnavailableError("provider-unavailable")
    }
    throw new Error(`Auth provider "${account.providerId}" is not registered`)
  }
  const assertProviderOwner = async () => {
    if (
      getProvider(account.providerId) !== provider ||
      account.providerOwnerPluginId !== provider.pluginId
    ) {
      const message = `Auth provider owner changed for account "${connectorAccountId}"; reconnect the account`
      await updateIntegrationAccount(pluginId, connectorAccountId, {
        health: "revoked",
        status: {
          health: "revoked",
          code: "provider-owner-changed",
          message,
          checkedAt: new Date().toISOString(),
          recoveryAction: "reconnect",
        },
      })
      if (connection) throw new ConnectionUnavailableError("provider-unavailable")
      throw new Error(message)
    }
  }
  // Connection identity is authoritative. User sign-ins and unclassified legacy
  // providers require personal admission. Operator SecretRefs use the separate
  // MCP service path, never this personal fallback.
  const personal = !connection || connection.principalKind === "user"
  const pluginAccess = createPluginCredentialAccess(pluginId, async (ref) => {
    if (ref !== account.connectionId)
      throw new ConnectionUnavailableError("connection-binding-changed")
    await authorizeAccountConnection(
      account,
      (init.method ?? "GET").toUpperCase(),
      init.operation,
      connection?.revision
    )
  })
  const assertPersonalAdmission = async () => {
    // Outside a run a connection consumer's live operation grant decides.
    if (connection && credentialContext === undefined) return
    // Only assertBotIntegrationAction produces this Host-private exception.
    // Explicit operator credentialBindings migrate in ADR-0243
    if (
      !personal ||
      (init.verifiedBotAccount?.integrationAccountId === account.id &&
        init.verifiedBotAccount.pluginId === account.pluginId)
    )
      return
    const admission = await admitPersonalCredential(credentialContext, {
      source: account.providerId.startsWith("github") ? "github-user" : "integration-user",
      person: LOCAL_PERSON,
    })
    if (!admission.ok) throw new PersonalCredentialRefusedError(admission)
  }
  await assertProviderOwner()
  await assertPersonalAdmission()
  const sessions = connection ? [] : await provider.getSessions(undefined, { silent: true })
  const session = sessions.find((candidate) => candidate.id === account.authSessionId)
  if (!connection && !session) {
    await updateIntegrationAccount(pluginId, connectorAccountId, { health: "revoked" })
    throw new Error(`Credential handle for account "${connectorAccountId}" is unavailable`)
  }

  let strategy
  for (const candidate of registered.definition.authStrategies) {
    if (await authStrategyMatchesProvider(candidate, account.providerId, pluginId)) {
      strategy = candidate
      break
    }
  }
  if (!strategy) {
    throw new Error(`Auth strategy for provider "${account.providerId}" is not registered`)
  }
  const headers = new Headers(init.headers)
  const requestAuth = strategy.requestAuth ?? { type: "bearer" as const }
  // A connection with keys is GitHub's (ADR-0287).
  const keyed = connection?.keys ? connection : undefined
  if (keyed) await assertGithubNotPaused(keyed.id)
  const target =
    keyed &&
    resentGithubTarget(
      githubKeyTarget(
        account,
        githubRequestTarget(
          url.href,
          init,
          githubHostOfConnection(keyed),
          operationRepository(init)
        )
      ),
      init.resend
    )
  const credential = connection
    ? await (
        init.verifiedBotAccount?.binding
          ? getConnectionManager().getCredentialsForBotBinding(
              connection.id,
              init.verifiedBotAccount.binding.pluginId,
              init.verifiedBotAccount.binding.ref,
              target
            )
          : getConnectionManager().getCredentials(connection.id, {
              credentialContext,
              pluginAccess,
              target,
            })
      ).catch(async (error: unknown) => {
        if (error instanceof ConnectionUnavailableError)
          await updateIntegrationAccount(pluginId, connectorAccountId, { health: "revoked" })
        throw error
      })
    : provider.resolveRequestCredential
      ? await provider.resolveRequestCredential(session!.id, {
          connectorAccountId,
          origin: url.origin,
        })
      : { accessToken: session!.accessToken }
  await assertProviderOwner()
  if (requestAuth.type === "bearer") {
    headers.set("authorization", `Bearer ${credential.accessToken}`)
  } else {
    headers.set(requestAuth.name, `${requestAuth.prefix ?? ""}${credential.accessToken}`)
  }
  if (connection) await getConnectionManager().getConnection(connection.id, connection.revision)
  await init.beforeSend?.()
  await assertPersonalAdmission()
  await assertProviderOwner()
  if (connection)
    await authorizeAccountConnection(
      account,
      (init.method ?? "GET").toUpperCase(),
      init.operation,
      connection.revision
    )
  if (init.signal?.aborted) throw new Error("Action cancelled or timed out")
  if (!(await init.released?.())) await assertPersonalEgress(init.credentialContext ?? {})
  const mask = createCredentialEchoMask([
    credential.accessToken,
    headers.get(requestAuth.type === "bearer" ? "authorization" : requestAuth.name) ?? "",
  ])
  let tokenEnded = false
  const assertStillAuthorized = async () => {
    if (!connection) return
    try {
      await authorizeAccountConnection(
        account,
        (init.method ?? "GET").toUpperCase(),
        init.operation,
        connection.revision
      )
    } catch (error) {
      // Another request learned meanwhile that the token is gone. GitHub has
      // answered this one, and calling that a refusal would invite a repeat.
      if (!(error instanceof ConnectionKeyUnavailable)) throw error
      tokenEnded = true
    }
  }
  return mask.dispatch(async () => {
    init.onRemoteWrite?.("dispatched")
    const response = await proxyFetch(url, {
      method: init.method,
      headers,
      body: init.body,
      signal: init.signal,
      redirect: "error",
      blockPrivateHosts: !deployment,
      maxResponseBytes: MAX_INTEGRATION_RESPONSE_BYTES,
    })
    init.onRemoteWrite?.({ status: response.status })
    // Fence before parsing, and after body consumption: either may await the network.
    await assertStillAuthorized()
    const accepted = response.headers.get(ACCEPTED_PERMISSIONS)
    if (
      target &&
      (await shouldResendGithubRequest(
        credential.accessToken,
        target,
        {
          status: response.status,
          headers: response.headers,
          message: accepted
            ? githubRefusalMessage(response.status, await response.clone().text())
            : undefined,
          accepted,
        },
        init.resend
      ))
    )
      return undefined
    const responseHeaders = Object.fromEntries(response.headers.entries())
    // An upstream HTTP failure is authoritative even when its body cannot be parsed.
    // About one token, one repository or the person's quota, not the account.
    const accountUnaffected = !!keyed && [401, 403, 429].includes(response.status)
    const degradedByStatus =
      !accountUnaffected &&
      (response.status === 401 ||
        response.status === 403 ||
        (!response.ok &&
          classifyIntegrationResponse(url, response.status, undefined) === "upstream_failed"))
    if (degradedByStatus) {
      await updateIntegrationAccount(pluginId, connectorAccountId, { health: "degraded" })
    }
    const contentType = response.headers.get("content-type") ?? ""
    let data: T
    let text = ""
    try {
      text = await response.text()
      await assertStillAuthorized()
      const json =
        contentType.includes("application/json") && !isBodylessResponse(response, init.method)
      data = (json && text.length ? JSON.parse(text) : text) as T
    } finally {
      // HTTP rejection is authoritative even if its response body is malformed.
      // Host/legacy OAuth drivers own refresh independently of the token payload.
      const { key } = credential as ConnectionCredentials
      if (keyed && key)
        await noteGithubAnswer(
          { ref: keyed.id, key },
          {
            status: response.status,
            headers: response.headers,
            message: githubRefusalMessage(response.status, text),
          }
        )
      else if (
        connection &&
        !connection.hostMetadata &&
        !connection.legacySessionId &&
        response.status === 401 &&
        !("refreshToken" in credential && credential.refreshToken)
      )
        await getConnectionManager().retireHostConnection(
          connection.id,
          "needs-reauth",
          connection.credentialRevision,
          "api-key"
        )
    }
    const outcome =
      degradedByStatus || accountUnaffected || tokenEnded
        ? undefined
        : classifyIntegrationResponse(url, response.status, data)
    if (outcome === "success" || outcome === "empty" || outcome === "upstream_failed") {
      await updateIntegrationAccount(pluginId, connectorAccountId, {
        health: outcome === "upstream_failed" ? "degraded" : "healthy",
      })
    }
    return { status: response.status, headers: responseHeaders, data }
  })
}

/**
 * A direct UI dispatch carries only the Host's opaque proof. Never let that
 * proof replace run, session, or other producer provenance (even an empty run id).
 */
function isDirectUiDispatch(context: PersonalCredentialContext): boolean {
  return (
    context.localAuthorization === LOCAL_PERSON_RUN &&
    Object.keys(context).every((key) => key === "localAuthorization") &&
    !personalOperationSources(context)
  )
}

/**
 * The context of a request the Host already tied to one invocation: a running
 * job's own handler context, or a Bot run named by a verified binding.
 *
 * Without async-local storage the ambient plugin context turns ambiguous as
 * soon as the plugin has a second invocation open, which used to withhold both
 * of two concurrent jobs or Bot runs. Authority here stays `own`; every other
 * open invocation is kept as a content source, so one that is marked or
 * unverified still withholds the request.
 */
function hostBoundRequestContext(
  handlerPluginId: string,
  own: PersonalCredentialContext,
  captured?: PersonalCredentialContext
): PersonalCredentialContext {
  const open = [captured, pluginExecutionContext(handlerPluginId)].filter(
    (context) => context !== undefined
  )
  const sources = open.flatMap(
    (context) => (personalOperationSources(context) as PersonalCredentialContext[]) ?? [context]
  )
  const bound = copyPersonalOperation(
    sources.find((source) => source.executionRunId === own.executionRunId) ?? own,
    {
      ...own,
      ...(open.some((context) => context.externalEngine) ? { externalEngine: true } : {}),
      ...(open.some((context) => context.personalEgressBlocked)
        ? { personalEgressBlocked: true as const }
        : {}),
    }
  )
  return sources.every(
    (source) =>
      source.executionRunId === own.executionRunId &&
      source.localAuthorization === own.localAuthorization
  )
    ? bound
    : bindPersonalOperationSources(
        bound,
        [own, ...sources].map((source) =>
          isDirectUiDispatch(source) ? explicitHostPersonalSinkContext("typed-send") : source
        )
      )
}

function integrationRequestSinkContext(
  context: PersonalCredentialContext | undefined,
  hostBound = false
): PersonalSinkContext {
  if (context === undefined) return explicitHostPersonalSinkContext("background-service")
  const producers = hostBound ? personalOperationSources(context) : undefined
  if (producers)
    return {
      personalSources: producers.map((producer) =>
        integrationRequestSinkContext(producer as PersonalCredentialContext, true)
      ),
    }
  if (isDirectUiDispatch(context)) return explicitHostPersonalSinkContext("typed-send")
  return personalSinkHost.personalSinkContextForRun(context, "lib/integrations/action-runner.ts")
}

async function authenticatedRequest<T>(
  pluginId: string,
  connectorAccountId: string,
  input: string,
  init?: {
    connectionRef?: AuthConnectionRef
    method?: string
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
    beforeSend?: () => Promise<void>
    operation?: RequestOperation
    credentialContext?: PersonalCredentialContext
    /** See {@link hostBoundRequestContext}. */
    hostBound?: boolean
    onRemoteWrite?: (progress: RemoteWriteProgress) => void
    verifiedBotAccount?: VerifiedBotAccount
    /** Host only: whether the person's confirmation covers this request, read live. */
    released?: () => Promise<boolean>
  }
): Promise<{ status: number; headers: Record<string, string>; data: T }> {
  const released = await init?.released?.()
  if (!READ_METHODS.has((init?.method ?? "GET").toUpperCase()) && !released) {
    await assertPersonalSink(
      integrationRequestSinkContext(init?.credentialContext, init?.hostBound),
      { kind: "unknown", label: "integration HTTP write" },
      { method: init?.method ?? "GET", headers: init?.headers, body: init?.body },
      input
    )
  }
  if (
    !hasNoLeakingPiiDeep(
      sanitizeForIntegrationPiiScan({
        url: input,
        headers: init?.headers,
        body: init?.body,
      })
    )
  ) {
    throw new IntegrationPiiPolicyError()
  }
  const source = init?.credentialContext ?? {}
  const send = async (operation: object) => {
    const boundInit = {
      ...init,
      credentialContext:
        init?.credentialContext === undefined
          ? undefined
          : copyPersonalOperation(operation, { ...source }),
    }
    if (requestOverride) {
      await init?.beforeSend?.()
      if (init?.signal?.aborted) throw new Error("Action cancelled or timed out")
      if (!(await init?.released?.())) await assertPersonalEgress(boundInit.credentialContext ?? {})
      init?.onRemoteWrite?.("dispatched")
      const response = await requestOverride<T>(pluginId, connectorAccountId, input, boundInit)
      init?.onRemoteWrite?.({ status: response.status })
      return response
    }
    const resend: GithubResend = {}
    for (;;) {
      const response = await defaultAuthenticatedRequest<T>(pluginId, connectorAccountId, input, {
        ...boundInit,
        resend,
      })
      if (response) return response
    }
  }
  return runPersonalEgressOperation(source, send, false, released)
}

/**
 * Host-owned authenticated fetch boundary used by `ctx.integrations`.
 *
 * Every non-read request is planned first (ADR-0239). GitHub API/web hosts use
 * GitHub policy; other services use the integration category. A write the
 * policy holds or refuses fails before the authenticated transport runs.
 */
export async function authenticatedIntegrationRequest<T>(
  pluginId: string,
  connectorAccountId: string,
  input: string,
  init?: {
    connectionRef?: AuthConnectionRef
    method?: string
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
  },
  credentialContext?: PersonalCredentialContext,
  verifiedBotAccount?: VerifiedBotAccount,
  /** The Host opened this read through a resource or health provider. */
  providerRead = false
): Promise<{ status: number; headers: Record<string, string>; data: T }> {
  // An explicitly supplied undefined context records an outside-run entry.
  // Preserve it across awaits instead of borrowing a later plugin invocation.
  // A binding names one Bot run the Host has verified, and a provider read is
  // opened by the Host itself, so another open invocation of the same plugin
  // does not make either one's origin ambiguous.
  const binding = verifiedBotAccount?.binding
  const handlerPluginId = providerRead ? pluginId : (binding?.pluginId ?? pluginId)
  const hostBound = binding
    ? (credentialContext ?? pluginExecutionContext(handlerPluginId)) !== undefined
    : providerRead &&
      credentialContext !== undefined &&
      !personalOperationSources(credentialContext)
  const captured = hostBound
    ? hostBoundRequestContext(
        handlerPluginId,
        binding && !credentialContext?.executionRunId
          ? { executionRunId: binding.ref.runId }
          : credentialContext!,
        credentialContext
      )
    : restrictPluginCredentialContext(
        arguments.length >= 5 ? credentialContext : pluginExecutionContext(pluginId),
        pluginExecutionContext(pluginId)
      )
  // Snapshot public fields before any await. Runtime callers cannot supply
  // the Host-only action operation or change the method after write planning.
  const request = init
    ? {
        method: init.method,
        headers: init.headers ? { ...init.headers } : undefined,
        body: init.body,
        signal: init.signal,
        connectionRef: init.connectionRef,
      }
    : undefined
  if (request?.signal?.aborted) throw new Error("Action cancelled or timed out")
  // ADR-0243: every raw integration request (including GET) checks the personal
  // sink before account lookup, credential access, or fetch so tainted runs
  // cannot exfiltrate content via query parameters, headers, or path segments.
  const sinkContext = integrationRequestSinkContext(captured, hostBound)
  await assertPersonalSink(
    sinkContext,
    { kind: "unknown", label: "raw integration HTTP request" },
    {
      url: input,
      method: (request?.method ?? "GET").toUpperCase(),
      headers: request?.headers,
      body: request?.body,
    },
    input
  )
  await planAuthenticatedRequest(
    pluginId,
    connectorAccountId,
    input,
    (request?.method ?? "GET").toUpperCase(),
    {
      kind: "plugin",
      pluginId,
      sessionId: captured?.sessionId,
      executionRunId: captured?.executionRunId,
      ...(sinkContext.hostOrigin === "typed-send"
        ? { localAuthorization: captured?.localAuthorization }
        : {}),
    },
    { url: input, method: request?.method ?? "GET", headers: request?.headers, body: request?.body }
  )
  return authenticatedRequest<T>(pluginId, connectorAccountId, input, {
    ...request,
    credentialContext: captured,
    ...(hostBound ? { hostBound } : {}),
    verifiedBotAccount,
  }).catch(refusedAnswer<T>)
}

async function assertApprovedPublicationHead(
  binding: Awaited<ReturnType<typeof assertBotIntegrationAction>>,
  requestInit?: {
    signal?: AbortSignal
    beforeSend?: () => Promise<void>
    operation?: RequestOperation
    credentialContext?: PersonalCredentialContext
    verifiedBotAccount?: VerifiedBotAccount
  }
): Promise<void> {
  if (!binding.approvedPublication) return
  if (!binding.repository) throw new Error("Approved publication has no repository scope")
  const baseUrl = (await integrationApiBaseUrl(binding.account)) ?? "https://api.github.com"
  const current = await authenticatedRequest<{ sha?: string }>(
    binding.account.pluginId,
    binding.account.id,
    `${baseUrl}/repos/${binding.repository}/commits/${encodeURIComponent(binding.approvedPublication.branch)}`,
    {
      ...requestInit,
      verifiedBotAccount: requestInit?.verifiedBotAccount,
    }
  )
  if (current.status !== 200 || current.data.sha !== binding.approvedPublication.headSha) {
    throw new Error("Approved pull request head SHA changed")
  }
}

/** Who approved a Bot's action: its installation's policy, or a person. */
async function botApprovalDecidedBy(interruptId: string | undefined): Promise<"person" | "policy"> {
  if (!interruptId) return "policy"
  const { getDb } = await import("@/lib/db/schema")
  const approval = await getDb().executionRunInterrupts.get(interruptId)
  return approval?.approvalDecisionMode === "policy" || !approval ? "policy" : "person"
}

/** A caller-controlled key cannot borrow another run's credentials or results. */
async function assertIntegrationJobReplay(
  job: IntegrationActionJob,
  pluginId: string,
  input: ExecuteIntegrationActionInput,
  context: PersonalCredentialContext | undefined,
  botBinding: IntegrationActionJob["botBinding"]
): Promise<void> {
  if (
    job.pluginId !== pluginId ||
    job.accountId !== input.accountId ||
    job.integrationId !== input.integrationId ||
    job.actionId !== input.actionId ||
    canonicalIntegrationValue(job.input) !== canonicalIntegrationValue(input.input) ||
    canonicalIntegrationValue(job.botBinding) !== canonicalIntegrationValue(botBinding)
  ) {
    throw new Error("Integration idempotency key belongs to different approved content")
  }
  // assertBotIntegrationAction has already verified this exact Bot run/binding
  // and its approved content, including revocation on a cached-result replay.
  if (botBinding) return
  const original = await resolveRunActingIdentity(
    undefined,
    `execution:job:integration:${job.id}`,
    { delivery: true }
  )
  const caller = await resolveRunActingIdentity(context?.sessionId, context?.executionRunId)
  if (original?.rootRunId && caller?.rootRunId === original.rootRunId) return
  // Direct UI enqueue creates a local-person root on the job itself. The
  // opaque Host admission may continue that exact operation after waiting or
  // completion, but cannot adopt a job rooted in another tool/workflow run.
  if (
    context?.executionRunId === undefined &&
    context?.localAuthorization === LOCAL_PERSON_RUN &&
    original?.rootRunId === `execution:job:integration:${job.id}` &&
    original.trigger === "local" &&
    original.lane !== "service" &&
    original.authorizingPrincipal?.kind === "local-person" &&
    original.requesters.length <= 1
  )
    return
  throw new Error("Integration idempotency replay refused: caller identity root does not match")
}

/**
 * Execute an integration action through the broker.
 *
 * A GitHub write is planned by the outbound policy before it is queued
 * (ADR-0239, `plan-integration.ts`), for `caller`, else as the Bot
 * its binding names, else as the plugin's own code. A write the policy holds
 * is queued `awaiting_approval` with `outbound.held` set, whatever it would
 * otherwise have been (a capability grant's automatic approval, a Bot's
 * approved action), and pushed to a person; only a person's answer releases
 * it. A write a person refused for the current request fails
 * `outbound_fenced`.
 */
export async function executeIntegrationAction(
  pluginId: string,
  input: ExecuteIntegrationActionInput,
  caller?: IntegrationActionCaller,
  /** Host-only credential proof; separate from who approved the write. */
  hostCredentialContext?: PersonalCredentialContext
): Promise<IntegrationActionJob> {
  // Panel actions have no agent turn. Only a live Host bot with an exact
  // named write grant can originate a service run. A background or conflicting
  // dispatch has an explicit context and cannot fall back to this route.
  if (!caller && !hostCredentialContext && !input.binding && !pluginExecutionContext(pluginId)) {
    input = structuredClone(input)
    const account = await getIntegrationAccount(pluginId, input.accountId)
    const grant =
      account?.enabled &&
      account.integrationId === input.integrationId &&
      (await resolveExplicitConsumerGrant(
        account,
        "POST",
        { actionId: input.actionId, input: input.input },
        { hostBotOnly: true }
      ))
    if (grant) {
      const run = await startToolExecutionRun(undefined, {
        automation: "service",
        runId: `${BOT_SERVICE_ROOT}${crypto.randomUUID()}`,
      })
      let failed = true
      try {
        const job = await executeAuthorizedIntegrationAction(
          pluginId,
          input,
          undefined,
          {
            executionRunId: run.id,
          },
          grant.grantId
        )
        failed = isIntegrationActionJobTerminal(job.status) && job.status !== "succeeded"
        return job
      } finally {
        await finishToolExecutionRun(run.id, failed)
      }
    }
  }
  return executeAuthorizedIntegrationAction(pluginId, input, caller, hostCredentialContext)
}

async function executeAuthorizedIntegrationAction(
  pluginId: string,
  input: ExecuteIntegrationActionInput,
  caller?: IntegrationActionCaller,
  hostCredentialContext?: PersonalCredentialContext,
  serviceGrantId?: string
): Promise<IntegrationActionJob> {
  const callerCredentialContext: PersonalCredentialContext | undefined =
    caller?.kind === "tool-call"
      ? { sessionId: caller.sessionId, executionRunId: caller.executionRunId ?? "" }
      : caller?.kind === "workflow"
        ? { executionRunId: `execution:workflow:${caller.runId}` }
        : caller?.kind === "person" && caller.localAuthorization
          ? { localAuthorization: caller.localAuthorization }
          : undefined
  const credentialContext =
    callerCredentialContext?.executionRunId !== undefined
      ? callerCredentialContext
      : (hostCredentialContext ?? callerCredentialContext)
  const callerPluginId = pluginId
  const signal = caller && "signal" in caller ? caller.signal : undefined
  signal?.throwIfAborted()
  let botBinding: IntegrationActionJob["botBinding"]
  let botAuthorization: Extract<IntegrationAuthorization, { kind: "bot" }> | undefined
  if (input.binding) {
    const binding = await assertBotIntegrationAction(
      pluginId,
      input.binding,
      input,
      input.approval?.interruptId
    )
    await assertApprovedPublicationHead(binding, {
      operation: { actionId: input.actionId, input: input.input },
      verifiedBotAccount: {
        pluginId: binding.account.pluginId,
        integrationAccountId: binding.account.id,
        binding: { pluginId, ref: input.binding },
      },
    })
    if (input.accountId && input.accountId !== binding.account.id)
      throw new Error("Bot action account does not match its binding")
    pluginId = binding.account.pluginId
    input = {
      ...input,
      accountId: binding.account.id,
      idempotencyKey: input.idempotencyKey
        ? `${callerPluginId}:${input.binding.runId}:${input.idempotencyKey}`
        : undefined,
    }
    botBinding = {
      ...input.binding!,
      pluginId: callerPluginId,
      approvalId: input.approval?.interruptId,
    }
    botAuthorization = {
      kind: "bot",
      installation: binding.installation,
      runId: input.binding!.runId,
      decidedBy: await botApprovalDecidedBy(input.approval?.interruptId),
      ...(binding.repository ? { scopeRepository: binding.repository } : {}),
    }
  }
  const integrationAccountId = input.accountId
  const registered = getRegisteredIntegration(pluginId, input.integrationId)
  if (!registered) throw new Error(`Integration "${input.integrationId}" is not registered`)
  const action = registered.definition.actions.find((candidate) => candidate.id === input.actionId)
  if (!action) throw new Error(`Integration action "${input.actionId}" is not registered`)
  const account = await getIntegrationAccount(pluginId, integrationAccountId)
  if (!account || account.integrationId !== input.integrationId) {
    throw new Error(
      `Integration account "${integrationAccountId}" does not belong to this integration`
    )
  }
  if (!account.enabled) throw new Error(`Integration account "${integrationAccountId}" is disabled`)
  if (action.idempotency === "required" && !input.idempotencyKey) {
    throw new Error(`Integration action "${input.actionId}" requires an idempotency key`)
  }
  assertActionInput(action.inputSchema, input.input)
  if (action.risk !== "read") {
    await assertPersonalSink(
      personalSinkHost.personalSinkContextForRun(
        botAuthorization
          ? { executionRunId: botAuthorization.runId }
          : caller?.kind === "person"
            ? explicitHostPersonalSinkContext("typed-send")
            : (credentialContext ?? { executionRunId: "" }),
        "lib/integrations/action-runner.ts"
      ),
      { kind: "unknown", label: `${input.integrationId}.${input.actionId}` },
      // Plugin handlers can transform inputs or read referenced files. Only
      // their later authenticated HTTP boundary knows the actual payload.
      undefined,
      {
        pluginId,
        integrationId: input.integrationId,
        accountId: integrationAccountId,
        actionId: input.actionId,
      }
    )
  }
  await authorizeAccountConnection(account, "GET", { actionId: action.id, input: input.input })

  // A replay of an existing job keeps that job's plan.
  const existing = input.idempotencyKey
    ? await findIntegrationActionJobByIdempotencyKey(integrationAccountId, input.idempotencyKey)
    : undefined
  const buildAuthorization = (): IntegrationAuthorization =>
    botAuthorization ??
    (caller?.kind === "tool-call"
      ? {
          kind: "tool-call",
          pluginId,
          ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
          executionRunId: caller.executionRunId,
        }
      : caller?.kind === "workflow"
        ? caller.workflowId && caller.runId
          ? { kind: "workflow", workflowId: caller.workflowId, runId: caller.runId }
          : { kind: "plugin", pluginId }
        : caller?.kind === "person"
          ? {
              kind: "person",
              surface: caller.surface,
              ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
            }
          : {
              kind: "plugin",
              pluginId: callerPluginId,
              sessionId: credentialContext?.sessionId,
              executionRunId: credentialContext?.executionRunId,
            })

  let planned: IntegrationWriteDecision | undefined
  let targets: OutboundTarget[] = []
  let grantedWrite: { grantId: string; operationId: string } | undefined
  if (!existing && isGithubWriteAction({ definition: registered.definition, action })) {
    const host = githubWebHost(await integrationApiBaseUrl(account))
    targets = githubActionTargets(action, input.input, { host })
    planned = await planIntegrationWrite({
      targets,
      operation: `${input.integrationId}.${input.actionId}`,
      host,
      authorization: buildAuthorization(),
      account: { pluginId, integrationAccountId },
      action: {
        actionId: action.id,
        ...(action.operationId ? { operationId: action.operationId } : {}),
        risk: action.risk,
      },
    })
    await recordIntegrationReceipt(planned.receipt)
  } else if (!existing && action.risk === "write") {
    const scope =
      caller?.kind === "workflow"
        ? { workflowId: caller.workflowId }
        : { sessionId: caller?.sessionId ?? credentialContext?.sessionId }
    grantedWrite = await resolveExplicitConsumerGrant(
      account,
      "POST",
      { actionId: action.id, input: input.input },
      serviceGrantId ? { hostBotOnly: true, grantId: serviceGrantId } : scope
    )
    if (serviceGrantId && !grantedWrite) throw new OutboundPolicyError("Bot action grant changed")
    if (grantedWrite) {
      planned = await planIntegrationWrite({
        category: "integration",
        targets: [
          {
            kind: "unknown",
            channel: "integration",
            recipient: JSON.stringify([
              pluginId,
              input.integrationId,
              integrationAccountId,
              "ACTION",
              action.id,
            ]),
          },
        ],
        operation: `${input.integrationId}.${input.actionId}`,
        consumerGrant: grantedWrite,
        authorization: buildAuthorization(),
        account: { pluginId, integrationAccountId },
        action: {
          actionId: action.id,
          ...(action.operationId ? { operationId: action.operationId } : {}),
          risk: action.risk,
        },
      })
      await recordIntegrationReceipt(planned.receipt)
    }
  }
  const unplannedStatus =
    action.risk === "read" || botBinding || (planned?.action === "proceed" && grantedWrite)
      ? "queued"
      : "awaiting_approval"

  const confirmedDigest =
    caller?.kind === "person" && caller.sawInput
      ? await confirmedWriteDigest({
          pluginId,
          integrationId: input.integrationId,
          accountId: integrationAccountId,
          actionId: input.actionId,
          input: input.input,
        })
      : undefined
  await import("@/lib/db/execution-runs")
  const db = getDb()
  const job = await db.transaction(
    "rw",
    db.integrationActionJobs,
    db.executionRuns,
    db.executionRunEvents,
    db.notificationProjectionWork,
    async () => {
      // Re-read inside the enqueue transaction: another caller may have won
      // the key after the planning lookup. Never attach or schedule its job
      // before verifying both its content and identity root.
      const replay = input.idempotencyKey
        ? await findIntegrationActionJobByIdempotencyKey(integrationAccountId, input.idempotencyKey)
        : undefined
      if (replay) {
        await assertIntegrationJobReplay(replay, pluginId, input, credentialContext, botBinding)
        return replay
      }
      const queued = await enqueueIntegrationActionJob({
        pluginId,
        integrationId: input.integrationId,
        accountId: integrationAccountId,
        actionId: input.actionId,
        input: input.input,
        status:
          planned?.action === "park"
            ? "awaiting_approval"
            : planned?.action === "deny"
              ? "failed"
              : unplannedStatus,
        ...(planned?.action === "deny" ? { error: OUTBOUND_FENCED_ERROR } : {}),
        ...(botBinding ? { botBinding } : {}),
        ...(confirmedDigest ? { confirmedDigest } : {}),
        ...(planned
          ? {
              outbound: {
                ...planned.outbound,
                ...(planned.action === "park"
                  ? {
                      held: {
                        receiptId: planned.receipt.request.requestId,
                        heldAt: new Date().toISOString(),
                      },
                    }
                  : {}),
              },
            }
          : {}),
        ...(planned?.action === "proceed" && planned.authorizedBy
          ? { authorizedBy: planned.authorizedBy }
          : grantedWrite
            ? {
                authorizedBy: {
                  authority: "policy-rule" as const,
                  grantScope: "policy" as const,
                  policyRef: `consumer-grant:${grantedWrite.grantId}`,
                },
              }
            : {}),
        risk: action.risk,
        idempotencyKey: input.idempotencyKey,
        attempts: 0,
        maxAttempts: action.idempotency === "none" ? 1 : 5,
        source: input.source ?? "manual",
      })
      if (!isIntegrationActionJobTerminal(queued.status))
        await startJobExecutionRun(`integration:${queued.id}`, credentialContext)
      return queued
    }
  )
  if (planned?.action === "deny" && !existing) {
    await appendIntegrationAudit({
      pluginId,
      integrationId: input.integrationId,
      accountId: integrationAccountId,
      kind: `action.${input.actionId}.fenced`,
      outcome: "denied",
      detail: { jobId: job.id },
    })
  }
  if (
    planned?.action === "park" &&
    job.outbound?.held?.receiptId === planned.receipt.request.requestId
  ) {
    void pushHeldIntegrationJob({
      jobId: job.id,
      toolName: integrationToolName(pluginId, input.integrationId, input.actionId),
      label: `${registered.definition.label}: ${action.label}`,
      origin: botBinding ? "bot" : "plugin",
      review: planned.review,
      onAnswer: (answer) =>
        answer.kind === "approved"
          ? approveIntegrationActionJob(job.id, {
              actor: "person",
              ...(answer.forRequest ? { forRequest: true } : {}),
            })
          : cancelIntegrationActionJob(job.id, { actor: "person" }),
    })
  }
  if (job.status !== "queued") return job
  await appendIntegrationAudit({
    pluginId,
    integrationId: input.integrationId,
    accountId: integrationAccountId,
    kind: `action.${input.actionId}.queued`,
    outcome: "allowed",
  })
  return runForCaller(job.id, signal)
}

/**
 * A caller that is stopped takes its job with it. A workflow run that only
 * moved to another executor still wants the job, and waits for it there.
 */
function cancelWithCaller(jobId: string, signal: AbortSignal | undefined): () => void {
  if (!signal) return () => {}
  const stop = () => {
    if (isLeaseLostError(signal.reason)) return
    cancelIntegrationActionJob(jobId).catch((error: unknown) =>
      loggers.plugin.error("Integration action cancellation failed", { jobId, error })
    )
  }
  if (signal.aborted) stop()
  else signal.addEventListener("abort", stop, { once: true })
  return () => signal.removeEventListener("abort", stop)
}

async function runForCaller(
  jobId: string,
  signal: AbortSignal | undefined
): Promise<IntegrationActionJob> {
  const release = cancelWithCaller(jobId, signal)
  try {
    return await runIntegrationActionJob(jobId)
  } finally {
    release()
  }
}

/**
 * The job once it has ended, however long a person or the service takes. The
 * stored row decides, so an answer given in another window or after a restart
 * counts. Stopping `signal` cancels the job.
 */
export async function finishedIntegrationActionJob(
  jobId: string,
  signal?: AbortSignal
): Promise<IntegrationActionJob> {
  const release = cancelWithCaller(jobId, signal)
  let detach = () => {}
  let subscription: { unsubscribe: () => void } | undefined
  try {
    return await new Promise((resolve, reject) => {
      const leave = () => {
        if (isLeaseLostError(signal?.reason)) reject(signal.reason)
      }
      detach = () => signal?.removeEventListener("abort", leave)
      signal?.addEventListener("abort", leave)
      leave()
      subscription = liveQuery(() => getIntegrationActionJob(jobId)).subscribe({
        next: (job) => {
          if (!job) reject(new Error(`Integration action job "${jobId}" was not found`))
          else if (isIntegrationActionJobTerminal(job.status)) resolve(job)
        },
        error: reject,
      })
    })
  } finally {
    subscription?.unsubscribe()
    detach()
    release()
  }
}

/**
 * What a person's answer to a held job changes on the job, and the receipt of
 * that answer. A refusal fences the recipients for the rest of the request
 * (ADR-0239). Two answers can race, so the receipt is recorded only once the
 * job took this one: see {@link recordAnswer}.
 */
async function answerHold(
  job: IntegrationActionJob,
  answer: "approved" | "denied",
  forRequest: boolean | undefined
): Promise<{
  change: Pick<IntegrationActionJob, "outbound" | "authorizedBy">
  receipt: IntegrationReceipt
}> {
  const { held: _held, ...outbound } = job.outbound!
  const receipt = heldJobAnswerReceipt({
    outbound,
    targets: await githubJobTargets(job),
    operation: `${job.integrationId}.${job.actionId}`,
    answer,
    ...(forRequest ? { forRequest: true } : {}),
  })
  return {
    receipt,
    change: {
      outbound,
      ...(answer === "approved"
        ? {
            authorizedBy: {
              receiptId: receipt.request.requestId,
              authority: "human" as const,
              grantScope: receipt.decision.grant?.scope ?? "once",
            },
          }
        : {}),
    },
  }
}

/** Record an answer when `job`, as the conditional write returned it, is the one that took it. */
async function recordAnswer(
  job: IntegrationActionJob,
  answer: Awaited<ReturnType<typeof answerHold>> | undefined
): Promise<void> {
  if (answer && job.outbound === answer.change.outbound)
    await recordIntegrationReceipt(answer.receipt)
}

/**
 * Approve a job waiting for approval and run it. A job the outbound policy
 * held is released only by a person (`answer.actor: "person"`): an automatic
 * approval (a capability grant, a workflow) leaves it held.
 */
export async function approveIntegrationActionJob(
  jobId: string,
  answer: IntegrationJobAnswer = {}
): Promise<IntegrationActionJob> {
  const job = await getIntegrationActionJob(jobId)
  if (!job) throw new Error(`Integration action job "${jobId}" was not found`)
  if (job.status !== "awaiting_approval") return job
  let hold: Partial<IntegrationActionJob> = {}
  let answered: Awaited<ReturnType<typeof answerHold>> | undefined
  if (job.outbound?.held) {
    if (answer.actor !== "person") return job
    withdrawHeldIntegrationJob(jobId)
    answered = await answerHold(job, "approved", answer.forRequest)
    hold = answered.change
  } else if (answer.actor === "person" && !job.authorizedBy) {
    hold = { authorizedBy: { authority: "human", grantScope: "once" } }
  }
  const approved = await updateIntegrationActionJob(
    jobId,
    { ...hold, status: "queued" },
    {
      statuses: ["awaiting_approval"],
      audit: {
        pluginId: job.pluginId,
        integrationId: job.integrationId,
        accountId: job.accountId,
        kind: `action.${job.actionId}.approved`,
        outcome: "allowed",
      },
    }
  )
  await recordAnswer(approved, answered)
  // Secondary windows do not have plugin handlers. The owner drain picks up
  // this durable approval; racing answers cannot queue a terminal job again.
  return approved.status === "queued" && (await isIntegrationRuntimeOwner())
    ? runForCaller(jobId, answer.signal)
    : approved
}

export async function runIntegrationActionJob(
  jobId: string,
  credentialContext?: PersonalCredentialContext
): Promise<IntegrationActionJob> {
  const candidate = await getIntegrationActionJob(jobId)
  if (!candidate) throw new Error(`Integration action job "${jobId}" was not found`)
  if (!(await isIntegrationRuntimeOwner()) || !shouldProcessIntegrationJob(candidate))
    return candidate
  // An explicit Host UI execution can bind legacy jobs, never actor/source data.
  // Existing execution rows are immutable and cannot be reauthorized this way.
  if (!isIntegrationActionJobTerminal(candidate.status))
    await startJobExecutionRun(`integration:${jobId}`, credentialContext)
  const integrationAccountId = candidate.accountId
  const running = runningPerAccount.get(integrationAccountId) ?? 0
  if (running >= MAX_ACCOUNT_CONCURRENCY) return candidate
  runningPerAccount.set(integrationAccountId, running + 1)
  const releaseSlot = () => {
    const remaining = (runningPerAccount.get(integrationAccountId) ?? 1) - 1
    if (remaining > 0) runningPerAccount.set(integrationAccountId, remaining)
    else runningPerAccount.delete(integrationAccountId)
    actionDrain.slotFreed()
  }
  const registered = getRegisteredIntegration(candidate.pluginId, candidate.integrationId)
  const action = registered?.definition.actions.find((entry) => entry.id === candidate.actionId)
  let claimedJob: IntegrationActionJob | undefined
  try {
    claimedJob = await claimIntegrationActionJob(jobId, {
      owner: claimOwner,
      leaseMs: (action?.timeoutMs ?? 30_000) + 5_000,
      canClaim: (job) =>
        canClaimIntegrationAction(job.pluginId) &&
        getRegisteredIntegration(job.pluginId, job.integrationId) === registered,
      looksUpEarlierWrite,
    })
  } catch (error) {
    releaseSlot()
    throw error
  }
  if (!claimedJob) {
    releaseSlot()
    return (await getIntegrationActionJob(jobId))!
  }
  const job = claimedJob
  const claimToken = job.claimToken!
  const condition = { claimToken }
  const controller = new AbortController()
  runningControllers.set(jobId, controller)
  const cancelClaim = (error: string) =>
    cancelIntegrationActionJobRecord(jobId, { error }, claimToken)
  const reportCancellationFailure = (error: unknown) =>
    loggers.plugin.error("Integration action cancellation failed", { jobId, error })
  const cancel = (reason: string) => {
    controller.abort()
    void cancelClaim(reason).catch(reportCancellationFailure)
  }
  const assertActiveClaim = async (write = false) => {
    if (getRegisteredIntegration(job.pluginId, job.integrationId) !== registered) {
      cancel("Integration plugin unregistered")
    }
    if (controller.signal.aborted) throw new Error("Action cancelled or timed out")
    const current = await updateIntegrationActionJob(
      jobId,
      write ? { remoteWriteStartedAt: new Date().toISOString() } : {},
      condition
    )
    if (
      controller.signal.aborted ||
      current.status !== "running" ||
      current.claimToken !== claimToken ||
      !current.claimLeaseExpiresAt ||
      current.claimLeaseExpiresAt <= new Date(Date.now()).toISOString()
    ) {
      controller.abort()
      throw new Error("Action execution claim is no longer active")
    }
  }
  const readRequestInit = {
    signal: controller.signal,
    beforeSend: () => assertActiveClaim(),
    operation: { actionId: job.actionId, input: job.input },
  }
  // Dexie observes cancellations/reclaims from other windows as well.
  const subscription = liveQuery(() => getIntegrationActionJob(jobId)).subscribe({
    next: (current) => {
      if (!current || current.status !== "running" || current.claimToken !== claimToken) {
        controller.abort()
      }
    },
    error: () => cancel("Execution lease could not be verified"),
  })
  const unsubscribeRegistry = subscribeIntegrationRegistry(() => {
    if (getRegisteredIntegration(job.pluginId, job.integrationId) !== registered) {
      cancel("Integration plugin unregistered")
    }
  })
  const timeout = setTimeout(
    () => cancel("Action cancelled or timed out"),
    action?.timeoutMs ?? 30_000
  )
  const attempts = job.attempts
  // Every write this attempt sent, by the status that came back; `undefined`
  // while no readable answer proves what the service did with it.
  const writes: (number | undefined)[] = []
  // Why the Host sent nothing. The handler saw it as GitHub's answer and may
  // have thrown its own error for it.
  let notSent: unknown
  try {
    let approvedHeadSha: string | undefined
    if (job.botBinding) {
      try {
        const binding = await assertBotIntegrationAction(
          job.botBinding.pluginId,
          job.botBinding,
          job,
          job.botBinding.approvalId
        )
        if (binding.account.id !== job.accountId || binding.account.pluginId !== job.pluginId) {
          throw new Error("Bot integration binding changed before publication")
        }
        await assertApprovedPublicationHead(binding, {
          ...readRequestInit,
          verifiedBotAccount: {
            pluginId: binding.account.pluginId,
            integrationAccountId: binding.account.id,
            binding: { pluginId: job.botBinding.pluginId, ref: job.botBinding },
          },
        })
        approvedHeadSha = binding.approvedPublication?.headSha
      } catch (error) {
        if (githubWaitUntil(error) !== undefined) throw error
        return updateIntegrationActionJob(
          job.id,
          {
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          },
          condition
        )
      }
    }
    const isGithubIssueLoop =
      job.pluginId === "github-delivery" &&
      job.integrationId === "github" &&
      job.actionId === "runIssueLoop"
    const handler = isGithubIssueLoop
      ? githubIssueLoopExecutor
      : getIntegrationActionHandler(job.pluginId, job.integrationId, job.actionId)
    if (!action || !handler) {
      return updateIntegrationActionJob(
        jobId,
        {
          status: "failed",
          error: `Integration action "${job.actionId}" is unavailable`,
        },
        condition
      )
    }
    const availability = resolveIntegrationActionAvailability(
      job.pluginId,
      job.integrationId,
      job.actionId
    )
    if (!availability.available) {
      return updateIntegrationActionJob(
        jobId,
        {
          status: "failed",
          error: availability.reason,
        },
        condition
      )
    }

    const jobAccount = await getIntegrationAccount(job.pluginId, job.accountId)
    if (jobAccount)
      await authorizeAccountConnection(jobAccount, "GET", {
        actionId: job.actionId,
        input: job.input,
      })
    const connection = jobAccount ? await integrationConnectionMetadata(jobAccount) : undefined
    const identity =
      !job.botBinding && job.risk === "write"
        ? await resolveRunActingIdentity(undefined, jobCredentialContext(job.id).executionRunId)
        : undefined
    const serviceWrite = identity?.rootRunId?.startsWith(BOT_SERVICE_ROOT)
    // Recheck the live account and the exact operation at each release point.
    // A replacement wildcard grant must not continue an already queued write.
    const assertServiceWrite = async () => {
      if (!serviceWrite) return
      const live = await getIntegrationAccount(job.pluginId, job.accountId)
      const policy = job.authorizedBy?.policyRef
      if (
        identity?.lane !== "service" ||
        !connection ||
        !live?.enabled ||
        live.integrationId !== job.integrationId ||
        live.connectionId !== connection.ref ||
        !(await resolveExplicitConsumerGrant(
          live,
          "POST",
          { actionId: job.actionId, input: job.input },
          {
            hostBotOnly: true,
            grantId: policy?.startsWith("consumer-grant:")
              ? policy.slice("consumer-grant:".length)
              : undefined,
            revision: connection.revision,
          }
        ))
      )
        throw new OutboundPolicyError("Bot action grant changed")
    }
    const apiBaseUrl = jobAccount ? await integrationApiBaseUrl(jobAccount) : undefined
    // A person's own confirmation is the only thing that lets the job write
    // with their token; everything else keeps the personal checks (ADR-0243).
    const confirmed = (await isConfirmedWrite(job)) && {
      input: job.input,
      targets: await githubJobTargets(job),
      apiBaseUrl,
      issueMarker: await issuePublicationMarker(job.id),
    }
    const released = async (request?: ConfirmedRequest) =>
      !!confirmed &&
      (!request || sendsOnlyConfirmed(request, confirmed)) &&
      (await holdsOnlyOwnGithubContent(jobCredentialContext(job.id).executionRunId!))
    const context: IntegrationActionHandlerContext = {
      connection: connection && { ...connection },
      pluginId: job.pluginId,
      integrationId: job.integrationId,
      accountId: job.accountId,
      jobId,
      signal: controller.signal,
      ...(job.remoteOutcome === "unknown"
        ? { earlierWriteStartedAt: candidate.remoteWriteStartedAt ?? candidate.createdAt }
        : {}),
      authenticatedRequest: async <T>(input: string, init?: IntegrationRequestInit) => {
        if (controller.signal.aborted) throw new Error("Action cancelled or timed out")
        init?.signal?.throwIfAborted()
        await assertServiceWrite()
        let verifiedBotAccount: VerifiedBotAccount | undefined
        if (job.botBinding) {
          const binding = await assertBotIntegrationAction(
            job.botBinding.pluginId,
            job.botBinding,
            job,
            job.botBinding.approvalId
          )
          if (binding.account.id !== job.accountId || binding.account.pluginId !== job.pluginId)
            throw new Error("Bot integration binding changed before publication")
          verifiedBotAccount = {
            pluginId: binding.account.pluginId,
            integrationAccountId: binding.account.id,
            binding: { pluginId: job.botBinding.pluginId, ref: job.botBinding },
          }
          await assertApprovedPublicationHead(binding, { ...readRequestInit, verifiedBotAccount })
          if (controller.signal.aborted) throw new Error("Action cancelled or timed out")
        }
        // A write the job makes on its own (the Issue Loop's pull request):
        // covered when it goes to a repository the job was planned for, else
        // planned in the job's origin (ADR-0239).
        const method = (init?.method ?? "GET").toUpperCase()
        const covered = () => released({ url: input, method, body: init?.body })
        if (!READ_METHODS.has(method)) {
          await planAuthenticatedRequest(
            job.pluginId,
            job.accountId,
            input,
            method,
            {
              kind: "job",
              jobId,
              ...(job.outbound ? { outbound: job.outbound } : {}),
              covers: await githubJobTargets(job),
            },
            { url: input, method, headers: init?.headers, body: init?.body },
            {
              operation: { actionId: job.actionId, input: job.input },
              humanApprovedJob: job.authorizedBy?.authority === "human",
              released: await covered(),
            }
          )
        }
        if (controller.signal.aborted) throw new Error("Action cancelled or timed out")
        return authenticatedRequest<T>(job.pluginId, job.accountId, input, {
          ...init,
          credentialContext: hostBoundRequestContext(job.pluginId, jobCredentialContext(job.id)),
          hostBound: true,
          ...(READ_METHODS.has(method) ? {} : { onRemoteWrite: trackWrite(writes) }),
          verifiedBotAccount,
          signal: init?.signal
            ? AbortSignal.any([controller.signal, init.signal])
            : controller.signal,
          beforeSend: async () => {
            await assertServiceWrite()
            await assertActiveClaim(!READ_METHODS.has(method))
          },
          operation: { actionId: job.actionId, input: job.input },
          released: covered,
        }).catch((error: unknown) => {
          const answer = refusedAnswer<T>(error)
          notSent = error
          return answer
        })
      },
      ...(jobAccount ? { apiBaseUrl } : {}),
    }
    await assertActiveClaim()
    if (action.risk !== "read" && !(await released())) {
      await assertPersonalSink(
        personalSinkHost.personalSinkContextForRun(
          jobCredentialContext(job.id),
          "lib/integrations/action-runner.ts"
        ),
        { kind: "unknown", label: `${job.integrationId}.${job.actionId}` },
        undefined,
        {
          pluginId: job.pluginId,
          accountId: job.accountId,
          integrationId: job.integrationId,
          actionId: job.actionId,
        }
      )
    }
    // Keep persisted/approved input immutable. This value comes only from the host publication.
    if (!(await released())) await assertPersonalEgress(jobCredentialContext(job.id))
    await assertServiceWrite()
    // A handler that ignores its signal must not keep the account's slot. What
    // it still does is without effect here: every request it could send checks
    // the signal, and nothing reads its result.
    const output = await raceWithAbortSignal(
      withPluginJobExecutionContext(job.pluginId, job.id, () =>
        handler(
          approvedHeadSha ? { ...job.input, expectedHeadSha: approvedHeadSha } : job.input,
          context
        )
      ),
      controller.signal
    )
    if (controller.signal.aborted) return cancelClaim("Action cancelled or timed out")
    const outputValidation = action.outputSchema
      ? validateAgainstJsonSchema(action.outputSchema, output)
      : { ok: true as const }
    if (!outputValidation.ok) {
      throw new Error(`Integration action output is invalid: ${outputValidation.errors.join("; ")}`)
    }
    const completed = await updateIntegrationActionJob(
      jobId,
      {
        status: "succeeded",
        output,
        error: undefined,
        nextAttemptAt: undefined,
        remoteOutcome: undefined,
      },
      {
        ...condition,
        audit: {
          pluginId: job.pluginId,
          integrationId: job.integrationId,
          accountId: job.accountId,
          kind: `action.${job.actionId}`,
          outcome: "succeeded",
          detail: { jobId, attempts },
        },
      }
    )
    return completed
  } catch (error) {
    if (controller.signal.aborted) {
      return cancelClaim("Action cancelled or timed out")
    }
    const cause = notSent ?? error
    const message = cause instanceof Error ? cause.message : String(cause)
    const refused = writes.length > 0 && writes.every(isRefusal)
    // An earlier attempt's unknown write stays unknown until a lookup settles it.
    const unknown = !refused && (writes.length > 0 || job.remoteOutcome === "unknown")
    const writeStartedAt = unknown
      ? ((await getIntegrationActionJob(jobId))?.remoteWriteStartedAt ??
        candidate.remoteWriteStartedAt)
      : null
    // Nothing went out, so waiting for GitHub or for a person costs no attempt.
    const waitUntil = !writes.length || refused ? githubWaitUntil(cause) : undefined
    if (waitUntil !== undefined)
      return updateIntegrationActionJob(
        jobId,
        {
          status: "retry_wait",
          attempts: attempts - 1,
          error: message,
          nextAttemptAt: new Date(waitUntil).toISOString(),
          remoteWriteStartedAt: writeStartedAt,
          remoteOutcome: unknown ? "unknown" : undefined,
        },
        condition
      )
    const retryable =
      !(cause instanceof ConnectionKeyUnavailable) &&
      !(error instanceof PersonalEgressDeniedError) &&
      !personalSinkHost.isPersonalSinkWithheldError(error) &&
      !(error instanceof OutboundPolicyError) &&
      !(error instanceof ConsumerGrantRequired) &&
      !(error instanceof PersonalCredentialRefusedError) &&
      !(error instanceof ConnectionUnavailableError) &&
      !(error instanceof ConnectionRevisionChanged) &&
      action?.idempotency !== "none" &&
      attempts < job.maxAttempts &&
      (!unknown || looksUpEarlierWrite({ ...job, remoteWriteStartedAt: writeStartedAt }))
    const nextAttemptAt = retryable
      ? new Date(Date.now() + retryDelayMs(cause, attempts)).toISOString()
      : undefined
    const failed = await updateIntegrationActionJob(
      jobId,
      {
        status: retryable ? "retry_wait" : attempts >= job.maxAttempts ? "deadlettered" : "failed",
        error: message,
        nextAttemptAt,
        remoteWriteStartedAt: writeStartedAt,
        remoteOutcome: unknown ? "unknown" : undefined,
      },
      {
        ...condition,
        audit: {
          pluginId: job.pluginId,
          integrationId: job.integrationId,
          accountId: job.accountId,
          kind: `action.${job.actionId}`,
          outcome: "failed",
          detail: {
            jobId,
            attempts,
            retryable,
            error: message,
            nextRetryAt: nextAttemptAt,
            ...(unknown ? { remoteOutcome: "unknown" } : {}),
            ...integrationErrorDetail(error),
          },
        },
      }
    )
    return failed
  } finally {
    clearTimeout(timeout)
    subscription.unsubscribe()
    unsubscribeRegistry()
    if (runningControllers.get(jobId) === controller) runningControllers.delete(jobId)
    releaseSlot()
  }
}

/** Runs every job that is due and resolves with their ids once they settled. */
export async function drainIntegrationActionJobs(): Promise<string[]> {
  if (!(await isIntegrationRuntimeOwner())) return []
  await reconcileIntegrationJobExecutions()
  return actionDrain.drain()
}

/**
 * Cancel a job. A person cancelling a job the outbound policy held refuses
 * its recipients for the rest of the request (ADR-0239): the next write to
 * them in that request fails `outbound_fenced` instead of asking again.
 */
export async function cancelIntegrationActionJob(
  jobId: string,
  answer: Pick<IntegrationJobAnswer, "actor"> = {}
): Promise<IntegrationActionJob> {
  const job = await getIntegrationActionJob(jobId)
  if (!job) throw new Error(`Integration action job "${jobId}" was not found`)
  if (isIntegrationActionJobTerminal(job.status)) return cancelIntegrationActionJobRecord(jobId)
  let hold: Partial<IntegrationActionJob> = {}
  let answered: Awaited<ReturnType<typeof answerHold>> | undefined
  if (job.outbound?.held) {
    withdrawHeldIntegrationJob(jobId)
    if (answer.actor === "person") answered = await answerHold(job, "denied", false)
    hold = answered?.change ?? { outbound: { ...job.outbound, held: undefined } }
  }
  const cancelled = await cancelIntegrationActionJobRecord(jobId, {
    ...hold,
    error: "Cancelled by user",
  })
  await recordAnswer(cancelled, answered)
  if (cancelled.status === "cancelled") {
    runningControllers.get(jobId)?.abort()
  }
  return cancelled
}

/** Host access teardown also aborts local executors; other windows observe the durable cancellation. */
export async function cancelIntegrationActionJobsForAccounts(accountIds: string[]): Promise<void> {
  const { getDb } = await import("@/lib/db/schema")
  const jobs = await getDb().integrationActionJobs.where("accountId").anyOf(accountIds).toArray()
  const results = await Promise.allSettled(jobs.map((job) => cancelIntegrationActionJob(job.id)))
  if (results.some((result) => result.status === "rejected"))
    throw new Error("Integration action cancellation incomplete")
}

/**
 * The REST root an account's credential belongs to (ADR-0176).
 *
 * Resolved from the auth session rather than stored on the account, so it can
 * never disagree with the credential it authenticates: one value, held where
 * the user configured it. `undefined` for every provider that is not
 * host-aware, which leaves the plugin's own default in place.
 *
 * Never throws. A plugin whose API origin cannot be resolved should run against
 * its default and fail on the request, with the request's own error, rather
 * than be refused here with an error about credential storage.
 */
export async function integrationApiBaseUrl(account: {
  providerId: string
  authSessionId: string
}): Promise<string | undefined> {
  if (!isGithubProvider(account.providerId)) return undefined
  try {
    const { githubHostForSession } = await import("./github-auth")
    return (await githubHostForSession(account.authSessionId))?.apiBaseUrl
  } catch {
    return undefined
  }
}

/** Credential-free metadata for deployment-aware integration handlers. */
export async function integrationConnectionMetadata(
  account: Pick<IntegrationAccount, "connectionId">
) {
  return account.connectionId
    ? connectionMetadata(
        await getConnectionManager().getConnection(account.connectionId as AuthConnectionRef)
      )
    : undefined
}

export function setIntegrationAuthenticatedRequestExecutorForTesting(
  executor?: AuthenticatedRequestExecutor
): void {
  requestOverride = executor
}

export function setGithubIssueLoopExecutorForTesting(
  executor: IntegrationActionHandler = runGithubIssueLoop
): void {
  githubIssueLoopExecutor = executor
}

export function setGithubIssueLoopDesktopHostAvailableForTesting(available?: boolean): void {
  githubIssueLoopDesktopHostOverride = available
}
