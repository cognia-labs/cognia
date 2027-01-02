/**
 * What a person decides about an API before it is connected: where its
 * requests may go, and which operations may be called at which risk. Starting
 * values come from the document, or from the last review when a new version of
 * an imported API is looked at.
 */

import type { OpenApiOperationReview } from "@cognia/plugin-contract/types/external-service"

import { isCallable, type CompiledOpenApiOperation, type CompiledOpenApiProvider } from "./compiler"
import type { OpenApiService } from "./services"

export interface OpenApiReview {
  approvedOrigins: string[]
  /** The document server to use when several are approved. */
  serverUrl?: string
  operations: Record<string, OpenApiOperationReview>
}

type ReviewedBefore = Pick<OpenApiService, "row" | "provider">

const originOf = (url: string) => new URL(url).origin

/** Origins that reach every operation: the first server's, and the ones only some operations use. */
function neededOrigins(provider: CompiledOpenApiProvider, chosen: readonly string[]): string[] {
  const approved = new Set(chosen)
  for (const { serverUrls } of provider.operations.filter(isCallable)) {
    if (!serverUrls.some((url) => approved.has(originOf(url))))
      approved.add(originOf(serverUrls[0]))
  }
  return [...approved]
}

/** The server to use: the one named, as long as it is approved. */
function approvedServer(
  provider: CompiledOpenApiProvider,
  approvedOrigins: readonly string[],
  wanted: string | undefined
): string | undefined {
  const usable = provider.servers.filter(({ origin }) => approvedOrigins.includes(origin))
  return (usable.find(({ url }) => url === wanted) ?? usable[0])?.url
}

/**
 * How an operation stands to the last review. `undefined` when it was reviewed
 * as it is, and for one that cannot be called, which has no review.
 */
export function openApiReviewChange(
  operation: CompiledOpenApiOperation,
  before: ReviewedBefore | undefined
): "new" | "changed" | undefined {
  if (!before || !isCallable(operation)) return undefined
  if (!Object.hasOwn(before.row.operations, operation.operationId)) return "new"
  // One that was left out is not in the compiled provider, and stays out.
  const known = before.provider.operations.find(
    ({ operationId }) => operationId === operation.operationId
  )
  return known && (known.method !== operation.method || known.path !== operation.path)
    ? "changed"
    : undefined
}

/** The values a review starts from. */
export function startOpenApiReview(
  provider: CompiledOpenApiProvider,
  before?: ReviewedBefore
): OpenApiReview {
  const kept = (before?.row.approvedOrigins ?? []).filter((origin) =>
    provider.allowedOrigins.includes(origin)
  )
  return applyOpenApiServers(
    {
      approvedOrigins: kept,
      ...(before?.row.serverUrl ? { serverUrl: before.row.serverUrl } : {}),
      operations: Object.fromEntries(
        provider.operations
          .filter((operation) => openApiReviewChange(operation, before) === undefined)
          .flatMap(({ operationId, risk }) => {
            const review = before?.row.operations[operationId]
            if (!review) return []
            // What it did when it was left out is not known, so only that stays.
            return [[operationId, review.disabled ? { risk, disabled: true as const } : review]]
          })
      ),
    },
    provider
  )
}

/**
 * The same review for a document whose servers were filled in differently, and
 * with it the operations that can be called only now.
 */
export function applyOpenApiServers(
  review: OpenApiReview,
  provider: CompiledOpenApiProvider
): OpenApiReview {
  const declared = review.approvedOrigins.filter((origin) =>
    provider.allowedOrigins.includes(origin)
  )
  const approvedOrigins = neededOrigins(
    provider,
    declared.length > 0 ? declared : provider.servers.slice(0, 1).map(({ origin }) => origin)
  )
  const serverUrl = approvedServer(provider, approvedOrigins, review.serverUrl)
  return {
    approvedOrigins,
    ...(serverUrl ? { serverUrl } : {}),
    operations: Object.fromEntries(
      provider.operations.filter(isCallable).map((operation) => [
        operation.operationId,
        review.operations[operation.operationId] ?? {
          risk: operation.risk,
          ...(operation.idempotency ? { idempotency: operation.idempotency } : {}),
        },
      ])
    ),
  }
}

/** Approve an origin, or take it back. */
export function toggleOpenApiOrigin(
  review: OpenApiReview,
  provider: CompiledOpenApiProvider,
  origin: string,
  approved: boolean
): OpenApiReview {
  const approvedOrigins = approved
    ? [...new Set([...review.approvedOrigins, origin])]
    : review.approvedOrigins.filter((entry) => entry !== origin)
  const serverUrl = approvedServer(provider, approvedOrigins, review.serverUrl)
  const { serverUrl: _serverUrl, ...rest } = review
  return { ...rest, approvedOrigins, ...(serverUrl ? { serverUrl } : {}) }
}

/** Change one operation's risk, or whether it may be called. */
export function reviewOpenApiOperation(
  review: OpenApiReview,
  operationId: string,
  change: { risk?: OpenApiOperationReview["risk"]; enabled?: boolean }
): OpenApiReview {
  const { disabled, ...current } = review.operations[operationId]
  const off = change.enabled === undefined ? disabled : change.enabled ? undefined : true
  return {
    ...review,
    operations: {
      ...review.operations,
      [operationId]: {
        ...current,
        ...(change.risk ? { risk: change.risk } : {}),
        ...(off ? { disabled: true as const } : {}),
      },
    },
  }
}

/** The operations a connection made from this review could call. */
export function reviewedOpenApiOperations(
  provider: CompiledOpenApiProvider,
  review: OpenApiReview
): CompiledOpenApiOperation[] {
  return provider.operations.filter(
    (operation) =>
      isCallable(operation) &&
      review.operations[operation.operationId]?.disabled !== true &&
      operation.serverUrls.some((url) => review.approvedOrigins.includes(originOf(url)))
  )
}
