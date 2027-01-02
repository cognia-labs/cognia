/**
 * Calls one operation of an imported API for a conversation or a workflow.
 *
 * It goes through what every integration write goes through: the connection and
 * its grants decide whether the caller may (`authorizeExternalCapability`), the
 * outbound policy decides about a change (`planIntegrationWrite`, ADR-0239), a
 * conversation uses the sign-in only for its own person (ADR-0243), the
 * serialized request passes the PII gate, and whatever the service repeats of
 * the secret is masked before anything else sees the answer.
 */

import { loggers } from "@cognia/logging"
import { createCredentialEchoMask, hasNoLeakingPiiDeep } from "@cognia/redact"
import { isBodylessResponse, ResponseTooLargeError } from "@cognia/web-search/bounded-response"

import { appendIntegrationAudit } from "@/lib/db/integrations"
import { listCapabilityGrants, updateServiceConnectionStatus } from "@/lib/db/external-services"
import {
  admitPersonalCredential,
  LOCAL_PERSON,
  PersonalCredentialRefusedError,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import { runPersonalEgressOperation } from "@/lib/execution/personal-egress"
import { sanitizeForIntegrationPiiScan } from "@/lib/integrations/action-runner"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { isCliHost, isHeadlessHost } from "@/lib/platform/detect"
import { authorizedOutboundToolCall } from "@/lib/policy/action-review/authorized-tool-calls"
import {
  OUTBOUND_FENCED_ERROR,
  OUTBOUND_HELD_REQUEST_ERROR,
  planIntegrationWrite,
  type IntegrationAuthorization,
} from "@/lib/policy/action-review/plan-integration"
import { isTauri } from "@/lib/tauri"
import { isPrivateOrLocalHost } from "@/lib/web/fetch-guard"
import { authorizeExternalCapability, type CapabilityAuthorizationDecision } from "../grants"
import { openApiOwner } from "./catalog-projection"
import type { CompiledOpenApiOperation } from "./compiler"
import {
  createOpenApiCredentialStore,
  isOpenApiSignedIn,
  selectOpenApiSignIn,
  signOpenApiRequest,
  type OpenApiCredentialStore,
} from "./credentials"
import {
  executeOpenApiOperation,
  openApiCapability,
  type OpenApiOperationResult,
  type OpenApiRawResponse,
  type OpenApiRequest,
} from "./runtime"
import { getOpenApiService, isOpenApiServiceActive, type OpenApiService } from "./services"

const log = loggers.app.child("openapi-services")

/** The most one answer may hold, as for every other integration. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 60_000

/** Who calls. The host fills this in; nothing of it comes from the model or the document. */
export type OpenApiCaller =
  | {
      surface: "chat"
      sessionId: string
      executionRunId: string
      toolUseId: string
      /** The id the calling tool family runs under (`cognia-<module>-builtin`). */
      toolOwner: string
    }
  | { surface: "workflow"; workflowId: string; runId: string }

export type OpenApiCallErrorCode =
  | "not-found"
  | "unavailable"
  | "needs-auth"
  | "grant-required"
  | "approval-required"
  | "refused"
  | "blocked-pii"
  | "unsupported-host"
  | "invalid-request"

/** The call was refused, and nothing was sent. */
export class OpenApiCallError extends Error {
  constructor(
    readonly code: OpenApiCallErrorCode,
    message: string
  ) {
    super(message)
    this.name = "OpenApiCallError"
  }
}

/**
 * The request went out and its outcome is unknown, or its answer could not be
 * read. A change must not be tried again on the strength of this.
 */
export class OpenApiOutcomeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "OpenApiOutcomeError"
  }
}

export interface OpenApiCallDeps {
  service: typeof getOpenApiService
  grants: typeof listCapabilityGrants
  credentials: OpenApiCredentialStore
  setStatus: typeof updateServiceConnectionStatus
  plan: typeof planIntegrationWrite
  admit: typeof admitPersonalCredential
  audit: typeof appendIntegrationAudit
  fetch: typeof proxyFetch
}

const defaultDeps: OpenApiCallDeps = {
  service: getOpenApiService,
  grants: listCapabilityGrants,
  credentials: createOpenApiCredentialStore(),
  setStatus: updateServiceConnectionStatus,
  plan: planIntegrationWrite,
  admit: admitPersonalCredential,
  audit: appendIntegrationAudit,
  fetch: proxyFetch,
}

function denial(
  reason: Extract<CapabilityAuthorizationDecision, { decision: "deny" }>["reason"],
  service: OpenApiService,
  operation: CompiledOpenApiOperation
): OpenApiCallError {
  if (reason === "grant-required") {
    return new OpenApiCallError(
      "grant-required",
      `Workflows may not run "${operation.operationId}" of ${service.row.label} yet. ` +
        "Allow it in Settings → External services."
    )
  }
  return new OpenApiCallError("unavailable", `${service.row.label} is not available here`)
}

/** The reviewed server an operation goes to: the chosen one where it applies. */
export function openApiBaseUrl(
  row: Pick<OpenApiService["row"], "approvedOrigins" | "serverUrl">,
  operation: Pick<CompiledOpenApiOperation, "serverUrls">
): string | undefined {
  const approved = operation.serverUrls.filter((url) =>
    row.approvedOrigins.includes(new URL(url).origin)
  )
  return approved.find((url) => url === row.serverUrl) ?? approved[0]
}

function personalContext(caller: OpenApiCaller): PersonalCredentialContext {
  return caller.surface === "chat"
    ? { sessionId: caller.sessionId, executionRunId: caller.executionRunId }
    : { executionRunId: `execution:workflow:${caller.runId}` }
}

/**
 * A change a person just approved on its own card is their confirmation of
 * exactly this request. Every other one is planned like any integration write.
 */
function authorizationOf(caller: OpenApiCaller): IntegrationAuthorization {
  if (caller.surface === "workflow") {
    return { kind: "workflow", workflowId: caller.workflowId, runId: caller.runId }
  }
  const { sessionId, toolUseId, executionRunId } = caller
  return authorizedOutboundToolCall(sessionId, toolUseId)?.authority === "human"
    ? { kind: "person", surface: "openapi-tool", sessionId }
    : { kind: "tool-call", pluginId: caller.toolOwner, sessionId, executionRunId }
}

async function assertChangeAuthorized(
  service: OpenApiService,
  operation: CompiledOpenApiOperation,
  request: OpenApiRequest,
  caller: OpenApiCaller,
  grantId: string | undefined,
  deps: OpenApiCallDeps
): Promise<void> {
  const url = new URL(request.url)
  const requestUrl = `${url.origin}${url.pathname}`
  const decision = await deps.plan({
    category: "integration",
    targets: [
      {
        kind: "unknown",
        channel: "integration",
        recipient: JSON.stringify([service.connection.id, operation.method, requestUrl]),
      },
    ],
    operation: operation.operationId,
    payload: request.init.body,
    request: {
      integrationId: service.row.serviceId,
      method: operation.method,
      url: requestUrl,
    },
    ...(grantId ? { consumerGrant: { grantId, operationId: operation.operationId } } : {}),
    authorization: authorizationOf(caller),
  })
  if (decision.receipt) {
    const { projectActionReviewSettled } = await import("@/lib/policy/action-review/projection")
    // The receipt is a record of the decision, not a condition of it.
    await projectActionReviewSettled(decision.receipt.request, decision.receipt.decision).catch(
      () => {}
    )
  }
  if (decision.action === "deny") throw new OpenApiCallError("refused", OUTBOUND_FENCED_ERROR)
  if (decision.action === "park") {
    throw new OpenApiCallError("approval-required", OUTBOUND_HELD_REQUEST_ERROR)
  }
}

/** A browser owns the cookie header, and drops a request's own without a word. */
function canSendCookies(): boolean {
  return isTauri() || isHeadlessHost() || isCliHost()
}

/** Call one operation. Resolves with whatever the service answered, also an error status. */
export async function callOpenApiOperation(
  input: {
    connectionId: string
    operationId: string
    args: Record<string, unknown>
    caller: OpenApiCaller
    signal?: AbortSignal
  },
  overrides: Partial<OpenApiCallDeps> = {}
): Promise<OpenApiOperationResult> {
  const deps = { ...defaultDeps, ...overrides }
  const { caller, operationId, signal } = input
  const service = await deps.service(input.connectionId)
  const operation = service?.provider.operations.find((entry) => entry.operationId === operationId)
  if (!service || !operation) {
    throw new OpenApiCallError("not-found", `There is no imported operation "${operationId}"`)
  }
  const { row, connection, provider } = service
  if (connection.status === "needs-auth") {
    throw new OpenApiCallError("needs-auth", `${row.label} needs a sign-in in Settings`)
  }
  if (!isOpenApiServiceActive(service, caller.surface)) {
    throw new OpenApiCallError("unavailable", `${row.label} is not available here`)
  }

  const pluginId = openApiOwner(row)
  const decision = authorizeExternalCapability({
    capability: openApiCapability(
      {
        pluginId,
        serviceId: connection.serviceId,
        providerId: connection.providerId,
        surfaces: connection.enabledSurfaces,
      },
      operation
    ),
    connection,
    grants: await deps.grants(connection.id),
    context: {
      interactive: caller.surface === "chat",
      surface: caller.surface,
      ...(caller.surface === "chat"
        ? { sessionId: caller.sessionId }
        : { workflowId: caller.workflowId }),
    },
  })
  if (decision.decision === "deny") throw denial(decision.reason, service, operation)

  const baseUrl = openApiBaseUrl(row, operation)
  if (!baseUrl) {
    throw new OpenApiCallError("unavailable", `No approved server for "${operationId}"`)
  }
  const credentials = await deps.credentials.load(row.id)
  const signIn = selectOpenApiSignIn(provider, operation, credentials)
  if (!signIn) {
    // A backup restored elsewhere brings the import without its secrets.
    if (!isOpenApiSignedIn(provider, credentials)) await deps.setStatus(connection.id, "needs-auth")
    throw new OpenApiCallError("needs-auth", `"${operationId}" needs a sign-in in Settings`)
  }

  let dispatched = false
  const send = async (url: string, init: OpenApiRequest["init"]): Promise<OpenApiRawResponse> => {
    const request: OpenApiRequest = { url, init }
    // Percent-encoding hides an address from the scan, so the arguments are
    // read as they were given as well as how they go out.
    const scanned = [
      sanitizeForIntegrationPiiScan({ url, headers: init.headers, body: init.body }),
      sanitizeForIntegrationPiiScan({ url: "", body: JSON.stringify(input.args) }),
    ]
    if (!hasNoLeakingPiiDeep(scanned)) {
      throw new OpenApiCallError(
        "blocked-pii",
        "The request was blocked by the PII gate. Review the identifiers in it before sending."
      )
    }
    if (operation.risk !== "read") {
      const grantId = decision.decision === "allow" ? decision.grantId : undefined
      await assertChangeAuthorized(service, operation, request, caller, grantId, deps)
    }
    const signed = signOpenApiRequest(request, provider, signIn, credentials)
    if (signed.request.init.headers.cookie !== undefined && !canSendCookies()) {
      throw new OpenApiCallError(
        "unsupported-host",
        `"${operationId}" sends a cookie, which only the desktop app and a Host can do`
      )
    }
    // An address the person approved as itself private is the one exception;
    // a public name that resolves into the local network stays refused.
    const ownNetwork = isPrivateOrLocalHost(new URL(baseUrl).hostname)
    return runPersonalEgressOperation(personalContext(caller), async (context) => {
      // To a workflow the sign-in is configuration, as an MCP server's static key
      // is: its author chose the API, and the person settled under Workflow
      // access what workflows may do with it, whoever starts them.
      if (caller.surface === "chat" && signIn.length > 0) {
        const admission = await deps.admit(context, {
          source: "integration-user",
          person: LOCAL_PERSON,
        })
        if (!admission.ok) throw new PersonalCredentialRefusedError(admission)
      }
      signal?.throwIfAborted()
      return createCredentialEchoMask(signed.secrets).dispatch(async () => {
        dispatched = true
        const response = await deps.fetch(signed.request.url, {
          ...signed.request.init,
          credentials: "omit",
          signal,
          blockPrivateHosts: !ownNetwork,
          maxResponseBytes: MAX_RESPONSE_BYTES,
          timeout: REQUEST_TIMEOUT_MS,
        })
        return {
          // A browser reports a redirect it did not follow as status 0.
          status: response.type === "opaqueredirect" ? 302 : response.status,
          headers: Object.fromEntries(response.headers.entries()),
          text: isBodylessResponse(response, operation.method) ? "" : await response.text(),
        }
      })
    })
  }

  // By now the request is answered or refused, so a record that cannot be
  // written must not change what the caller is told about it.
  const audit = (outcome: "succeeded" | "failed" | "denied", detail: Record<string, unknown>) =>
    deps
      .audit({
        pluginId,
        integrationId: connection.serviceId,
        kind: `openapi.${operationId}`,
        outcome,
        detail: { connectionId: connection.id, surface: caller.surface, ...detail },
      })
      .catch((error: unknown) => log.warn("could not record an API call", { operationId, error }))
  try {
    const result = await executeOpenApiOperation({
      provider,
      operationId,
      baseUrl,
      approvedOrigins: row.approvedOrigins,
      args: input.args,
      request: send,
    })
    await audit(result.ok ? "succeeded" : "failed", { status: result.status })
    return result
  } catch (error) {
    const reason = error instanceof OpenApiCallError ? error.code : (error as Error)?.name
    await audit(dispatched ? "failed" : "denied", { reason: reason ?? "error" })
    if (!dispatched) throw error
    throw new OpenApiOutcomeError(
      error instanceof ResponseTooLargeError
        ? "The service answered with more than 8 MiB"
        : `The request was sent, and its outcome is not known: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
}
