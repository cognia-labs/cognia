/**
 * OpenAPI specification fetcher, inspector, and installer for external services.
 *
 * Enforces HTTPS, size budgets, and approved external reference origins during
 * inspection, then persists reviewed imports and registers their services and
 * capabilities in the external service catalog.
 */

import type {
  ExternalServiceSurface,
  OpenApiImportRow,
  OpenApiOperationReview,
  ServiceConnection,
} from "@cognia/plugin-contract/types/external-service"
import type { OpenApiRiskOverride } from "@cognia/plugin-contract/types/plugin/plugin-service"

import { ResponseTooLargeError } from "@cognia/web-search/bounded-response"

import { putOpenApiImportConnection } from "@/lib/db/external-services"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { sha256Hex } from "@/lib/share/hash"
import { evaluateFetchTarget } from "@/lib/web/fetch-guard"
import { projectOpenApiImport, USER_OPENAPI_OWNER } from "./catalog-projection"
import { compileOpenApiDocument, isCallable, type CompiledOpenApiProvider } from "./compiler"
import {
  cleanOpenApiCredentials,
  createOpenApiCredentialStore,
  isOpenApiSignedIn,
  mergeOpenApiCredentials,
  type OpenApiCredentialChanges,
  type OpenApiCredentialStore,
} from "./credentials"
import {
  MAX_OPENAPI_DOCUMENT_BYTES,
  OpenApiReferenceScan,
  utf8Bytes,
  type UnknownRecord,
} from "./document"

const MAX_EXTERNAL_BYTES = 8 * 1024 * 1024
const MAX_EXTERNAL_DOCUMENTS = 32

type OpenApiFetch = typeof proxyFetch

export type OpenApiImportErrorCode =
  | "insecure-source"
  | "invalid-source"
  | "blocked-source"
  | "credentials-in-source"
  | "redirected"
  | "request-failed"
  | "document-too-large"
  | "external-origins"
  | "too-many-documents"
  | "external-too-large"
  | "review-incomplete"
  | "origins-not-approved"

/** Why an import stopped, for a page that says it in the person's language. */
export class OpenApiImportError extends Error {
  constructor(
    readonly code: OpenApiImportErrorCode,
    message: string,
    /** The origins waiting for approval, a status, or an address. */
    readonly details: readonly string[] = []
  ) {
    super(message)
    this.name = "OpenApiImportError"
  }
}

/** Inspection artifact produced from a raw OpenAPI document and its fetched external references. */
export interface OpenApiInspection {
  document: string
  sourceKind: OpenApiImportRow["sourceKind"]
  sourceUrl?: string
  documentFingerprint: string
  approvedExternalRefOrigins: string[]
  externalDocuments: Record<string, string>
  serverBaseUrl?: string
  serverVariables?: Record<string, string>
  /** What the plugin that brings the document says about it. */
  riskOverrides?: readonly OpenApiRiskOverride[]
  allowedOrigins?: readonly string[]
  provider: CompiledOpenApiProvider
}

/** Input parameters for parsing, resolving, and fingerprinting an OpenAPI document. */
export interface InspectOpenApiInput {
  document: string
  sourceKind: OpenApiInspection["sourceKind"]
  sourceUrl?: string
  /** Origins external references may be fetched from, besides the document's own. */
  approvedExternalRefOrigins?: string[]
  riskOverrides?: readonly OpenApiRiskOverride[]
  /** The only server origins a plugin allows for its API. */
  allowedOrigins?: readonly string[]
  serverBaseUrl?: string
  serverVariables?: Record<string, string>
}

export interface ImporterDeps {
  fetch: OpenApiFetch
  hash: typeof sha256Hex
  persist: typeof putOpenApiImportConnection
  credentials: OpenApiCredentialStore
  randomUUID: () => string
}

const defaultDeps: ImporterDeps = {
  fetch: proxyFetch,
  hash: sha256Hex,
  persist: putOpenApiImportConnection,
  credentials: createOpenApiCredentialStore(),
  randomUUID: () => crypto.randomUUID(),
}

function sourceAddress(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new OpenApiImportError("invalid-source", "OpenAPI document address is not valid")
  }
  if (url.protocol !== "https:") {
    throw new OpenApiImportError("insecure-source", "Remote OpenAPI documents must use HTTPS")
  }
  if (url.username || url.password) {
    throw new OpenApiImportError("credentials-in-source", "OpenAPI URLs cannot contain credentials")
  }
  if (!evaluateFetchTarget(url.href).allowed) {
    throw new OpenApiImportError("blocked-source", "OpenAPI document address is not public")
  }
  return url
}

async function fetchSpecDocument(
  value: string,
  fetchImpl: OpenApiFetch,
  maxBytes = MAX_OPENAPI_DOCUMENT_BYTES
): Promise<string> {
  const url = sourceAddress(value)
  let response: Response
  let document: string
  try {
    response = await fetchImpl(url.href, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      blockPrivateHosts: true,
      maxResponseBytes: maxBytes,
      timeout: 20_000,
    })
    // A browser hides where a redirect it did not follow points.
    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400 && response.status !== 304)
    ) {
      const target = response.headers.get("location")
      throw new OpenApiImportError(
        "redirected",
        "OpenAPI document redirects require a new origin review",
        target ? [new URL(target, url).href] : []
      )
    }
    if (!response.ok) {
      throw new OpenApiImportError(
        "request-failed",
        `OpenAPI document request failed with ${response.status}`,
        [String(response.status)]
      )
    }
    document = await response.text()
  } catch (error) {
    if (error instanceof ResponseTooLargeError) throw tooLarge(maxBytes)
    throw error
  }
  if (utf8Bytes(document) > maxBytes) throw tooLarge(maxBytes)
  return document
}

function tooLarge(maxBytes: number): OpenApiImportError {
  return maxBytes < MAX_OPENAPI_DOCUMENT_BYTES
    ? new OpenApiImportError("external-too-large", "OpenAPI external references exceed 8 MiB")
    : new OpenApiImportError("document-too-large", "OpenAPI document exceeds 2 MiB")
}

/**
 * Fetch what the document refers to, layer by layer. Each document is read
 * once, the bytes left of the total bound every next one while it is read, and
 * an origin nobody approved stops the import before anything is sent to it.
 */
async function fetchExternalDocuments(
  scan: OpenApiReferenceScan,
  input: InspectOpenApiInput,
  deps: ImporterDeps
): Promise<Record<string, string>> {
  const texts: Record<string, string> = {}
  const ownOrigin = input.sourceUrl ? new URL(input.sourceUrl).origin : undefined
  const approved = new Set([ownOrigin, ...(input.approvedExternalRefOrigins ?? [])])
  let bytesLeft = MAX_EXTERNAL_BYTES
  for (let missing = scan.missing(); missing.length > 0; missing = scan.missing()) {
    const unapproved = [...new Set(missing.map((url) => new URL(url).origin))].filter(
      (origin) => !approved.has(origin)
    )
    if (unapproved.length > 0) {
      throw new OpenApiImportError(
        "external-origins",
        `OpenAPI external reference origin is not approved: ${unapproved.join(", ")}`,
        unapproved.sort()
      )
    }
    if (Object.keys(texts).length + missing.length > MAX_EXTERNAL_DOCUMENTS) {
      throw new OpenApiImportError(
        "too-many-documents",
        `OpenAPI import exceeds ${MAX_EXTERNAL_DOCUMENTS} external documents`
      )
    }
    for (const url of missing) {
      if (bytesLeft <= 0) throw tooLarge(0)
      const text = await fetchSpecDocument(
        url,
        deps.fetch,
        Math.min(MAX_OPENAPI_DOCUMENT_BYTES, bytesLeft)
      )
      bytesLeft -= utf8Bytes(text)
      texts[url] = text
      scan.provide(url, text)
    }
  }
  return texts
}

/** Fetch an OpenAPI specification over HTTPS and inspect it with its external references. */
export async function loadOpenApiFromUrl(
  sourceUrl: string,
  options: Omit<InspectOpenApiInput, "document" | "sourceKind" | "sourceUrl"> & {
    sourceKind?: OpenApiInspection["sourceKind"]
  } = {},
  deps: ImporterDeps = defaultDeps
): Promise<OpenApiInspection> {
  const document = await fetchSpecDocument(sourceUrl, deps.fetch)
  return inspectOpenApiDocument(
    { ...options, document, sourceKind: options.sourceKind ?? "url", sourceUrl },
    deps
  )
}

/** Read an OpenAPI document, fetch what it refers to, compile it once and fingerprint its content. */
export async function inspectOpenApiDocument(
  input: InspectOpenApiInput,
  deps: ImporterDeps = defaultDeps
): Promise<OpenApiInspection> {
  if (utf8Bytes(input.document) > MAX_OPENAPI_DOCUMENT_BYTES) {
    throw tooLarge(MAX_OPENAPI_DOCUMENT_BYTES)
  }
  const scan = new OpenApiReferenceScan(input.document, input.sourceUrl)
  const externalDocuments = await fetchExternalDocuments(scan, input, deps)
  const parsed: Record<string, UnknownRecord> = Object.fromEntries(
    [...scan.documents].map(([url, document]) => [url, document.root])
  )
  const provider = compileOpenApiDocument(scan.main.root, {
    sourceUrl: input.sourceUrl,
    approvedExternalOrigins: input.approvedExternalRefOrigins,
    externalDocuments: parsed,
    riskOverrides: input.riskOverrides,
    allowedOrigins: input.allowedOrigins,
    serverBaseUrl: input.serverBaseUrl,
    serverVariables: input.serverVariables,
  })
  const fingerprint = await deps.hash(
    JSON.stringify({
      document: input.document,
      externalDocuments: Object.entries(externalDocuments).sort(([left], [right]) =>
        left.localeCompare(right)
      ),
    })
  )
  return {
    document: input.document,
    sourceKind: input.sourceKind,
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    documentFingerprint: `sha256:${fingerprint}`,
    approvedExternalRefOrigins: [...new Set(input.approvedExternalRefOrigins ?? [])].sort(),
    externalDocuments,
    ...(input.serverBaseUrl ? { serverBaseUrl: input.serverBaseUrl } : {}),
    ...(input.serverVariables ? { serverVariables: input.serverVariables } : {}),
    ...(input.riskOverrides ? { riskOverrides: input.riskOverrides } : {}),
    ...(input.allowedOrigins ? { allowedOrigins: input.allowedOrigins } : {}),
    provider,
  }
}

/** The same inspection with other server settings. Nothing is fetched again. */
export function withOpenApiServers(
  inspection: OpenApiInspection,
  servers: { serverBaseUrl?: string; serverVariables?: Record<string, string> }
): OpenApiInspection {
  const { serverBaseUrl: _base, serverVariables: _variables, ...rest } = inspection
  return {
    ...rest,
    ...(servers.serverBaseUrl ? { serverBaseUrl: servers.serverBaseUrl } : {}),
    ...(servers.serverVariables ? { serverVariables: servers.serverVariables } : {}),
    provider: compileOpenApiDocument(inspection.document, {
      sourceUrl: inspection.sourceUrl,
      approvedExternalOrigins: inspection.approvedExternalRefOrigins,
      externalDocuments: inspection.externalDocuments,
      riskOverrides: inspection.riskOverrides,
      allowedOrigins: inspection.allowedOrigins,
      ...servers,
    }),
  }
}

/** Compile a stored import exactly as it was reviewed. */
export function compileOpenApiImport(row: OpenApiImportRow): CompiledOpenApiProvider {
  const provider = compileOpenApiDocument(row.document, {
    sourceUrl: row.sourceUrl,
    approvedExternalOrigins: row.approvedExternalRefOrigins,
    externalDocuments: row.externalDocuments,
    serverBaseUrl: row.serverBaseUrl,
    serverVariables: row.serverVariables,
    riskOverrides: Object.entries(row.operations).map(([operationId, review]) => ({
      operationId,
      risk: review.risk,
      ...(review.idempotency ? { idempotency: review.idempotency } : {}),
    })),
  })
  return {
    ...provider,
    operations: provider.operations.filter((operation) => {
      const review = Object.hasOwn(row.operations, operation.operationId)
        ? row.operations[operation.operationId]
        : undefined
      return review !== undefined && !review.disabled
    }),
  }
}

/** User-reviewed installation options binding origins, operations, and surfaces to an inspection. */
export interface InstallReviewedOpenApiInput {
  inspection: OpenApiInspection
  label: string
  runtimeTargetId: string
  /** The server origins requests may go to. Operations elsewhere stay uncallable. */
  approvedOrigins: string[]
  /** The document server to use when it lists several. */
  serverUrl?: string
  /** A review for every callable operation. */
  operations: Record<string, OpenApiOperationReview>
  /** The sign-in, or what changes about the one the replaced import has. */
  credentials?: OpenApiCredentialChanges
  enabledSurfaces?: ExternalServiceSurface[]
  pluginId?: string
  serviceId?: string
  providerId?: string
  /** An import this one takes the place of: it keeps its ids and its sign-in. */
  replaces?: { row: OpenApiImportRow; connection: ServiceConnection }
}

/** Verify the operation and origin review, store the sign-in, and persist an import and its connection. */
export async function installReviewedOpenApi(
  input: InstallReviewedOpenApiInput,
  deps: ImporterDeps = defaultDeps
): Promise<{
  row: OpenApiImportRow
  connection: ServiceConnection
  provider: CompiledOpenApiProvider
}> {
  const { inspection, replaces } = input
  const unreviewed = inspection.provider.operations.filter(
    (operation) => isCallable(operation) && !Object.hasOwn(input.operations, operation.operationId)
  )
  if (unreviewed.length > 0) {
    throw new OpenApiImportError(
      "review-incomplete",
      "Every OpenAPI operation risk must be reviewed before connecting",
      unreviewed.map((operation) => operation.operationId)
    )
  }
  const declaredOrigins = new Set(inspection.provider.allowedOrigins)
  const approvedOrigins = [...new Set(input.approvedOrigins)].sort()
  const server = inspection.provider.servers.find(({ url }) => url === input.serverUrl)
  if (
    approvedOrigins.length === 0 ||
    approvedOrigins.some((origin) => !declaredOrigins.has(origin)) ||
    (input.serverUrl !== undefined && !(server && approvedOrigins.includes(server.origin)))
  ) {
    throw new OpenApiImportError(
      "origins-not-approved",
      "OpenAPI requests need at least one approved origin from the reviewed servers"
    )
  }

  const id = deps.randomUUID()
  const pluginId = replaces?.row.pluginId ?? input.pluginId ?? USER_OPENAPI_OWNER
  const now = new Date().toISOString()
  // One that cannot be called has no review to keep: once it can, it needs one.
  const operations = Object.fromEntries(
    inspection.provider.operations
      .filter(isCallable)
      .map(({ operationId }) => [operationId, input.operations[operationId]])
  )
  const row: OpenApiImportRow = {
    id: replaces?.row.id ?? `openapi-import:${id}`,
    pluginId,
    serviceId: replaces?.row.serviceId ?? input.serviceId ?? `openapi:${id}`,
    providerId: replaces?.row.providerId ?? input.providerId ?? "openapi",
    label: input.label.trim() || inspection.provider.title,
    sourceKind: inspection.sourceKind,
    sourceUrl: inspection.sourceUrl,
    document: inspection.document,
    externalDocuments: inspection.externalDocuments,
    documentFingerprint: inspection.documentFingerprint,
    approvedOrigins,
    approvedExternalRefOrigins: inspection.approvedExternalRefOrigins,
    ...(input.serverUrl ? { serverUrl: input.serverUrl } : {}),
    ...(inspection.serverBaseUrl ? { serverBaseUrl: inspection.serverBaseUrl } : {}),
    ...(inspection.serverVariables ? { serverVariables: inspection.serverVariables } : {}),
    operations,
    trust: pluginId === USER_OPENAPI_OWNER ? "untrusted" : "trusted",
    createdAt: replaces?.row.createdAt ?? now,
    updatedAt: now,
  }
  const provider = compileOpenApiImport(row)
  // Grants name this fingerprint, so a changed document, server or risk drops them.
  const providerFingerprint = `sha256:${await deps.hash(
    JSON.stringify({
      document: row.documentFingerprint,
      approvedOrigins,
      serverUrl: row.serverUrl,
      serverBaseUrl: row.serverBaseUrl,
      serverVariables: row.serverVariables,
      operations: Object.entries(operations).sort(([left], [right]) => left.localeCompare(right)),
    })
  )}`

  const before = replaces ? await deps.credentials.load(row.id) : {}
  const credentials = input.credentials
    ? cleanOpenApiCredentials(
        provider.securitySchemes,
        mergeOpenApiCredentials(before, input.credentials)
      )
    : before
  if (input.credentials) await deps.credentials.save(row.id, credentials)
  const connection: ServiceConnection = {
    id: replaces?.connection.id ?? `openapi:${id}`,
    pluginId,
    serviceId: row.serviceId,
    providerId: row.providerId,
    runtimeTargetId: input.runtimeTargetId,
    accountLabel: row.label,
    status: isOpenApiSignedIn(provider, credentials) ? "connected" : "needs-auth",
    providerFingerprint,
    providerRef: {
      kind: "openapi",
      accountId:
        replaces?.connection.providerRef.kind === "openapi"
          ? replaces.connection.providerRef.accountId
          : `openapi-account:${id}`,
      importId: row.id,
    },
    enabledSurfaces: input.enabledSurfaces ??
      replaces?.connection.enabledSurfaces ?? ["chat", "workflow"],
    createdAt: replaces?.connection.createdAt ?? now,
    updatedAt: now,
  }
  let stored: ServiceConnection
  try {
    stored = await deps.persist(row, connection)
  } catch (error) {
    // Without its rows nothing would ever find this secret again.
    if (input.credentials) await deps.credentials.save(row.id, before)
    throw error
  }
  projectOpenApiImport(row, stored, provider)
  return { row, connection: stored, provider }
}
