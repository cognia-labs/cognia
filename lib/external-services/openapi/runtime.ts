/**
 * Execution runtime and capability projector for compiled OpenAPI providers.
 *
 * Builds one request from validated arguments, refuses everything the host
 * owns (its sign-in, transport headers, unapproved origins), and reads the
 * response by the status and media type the document declares for it. The
 * outbound policy, the PII gate and the sign-in belong to the transport it is
 * given, which `call.ts` provides.
 */

import type {
  ExternalCapability,
  ExternalServiceSurface,
  JsonSchema,
} from "@cognia/plugin-contract/types/external-service"
import { validateAgainstJsonSchema } from "@/lib/workflow/nodes/ai/schema-validate"
import { registerExternalCapabilities } from "../catalog"
import {
  HOST_HEADERS,
  isCallable,
  responseBodySchema,
  responseForStatus,
  type CompiledOpenApiOperation,
  type CompiledOpenApiParameter,
  type CompiledOpenApiProvider,
} from "./compiler"
import {
  encodeRequestBody,
  isJsonMediaType,
  isTextMediaType,
  serializeCookieParameter,
  serializeHeaderParameter,
  serializePathParameter,
  serializeQueryParameter,
} from "./serialize"

/** A request ready to send, before the host adds its sign-in. */
export interface OpenApiRequest {
  url: string
  init: {
    method: string
    headers: Record<string, string>
    body?: string
    redirect: "manual"
  }
}

/** What came back, with the body still unparsed. */
export interface OpenApiRawResponse {
  status: number
  headers: Record<string, string>
  text: string
}

/** Host-provided HTTP transport: applies the outbound policy and injects the credential. */
export type AuthenticatedOpenApiRequest = (
  url: string,
  init: OpenApiRequest["init"]
) => Promise<OpenApiRawResponse>

export interface OpenApiOperationResult {
  ok: boolean
  status: number
  headers: Record<string, string>
  /** Parsed JSON, text, or `null` when there is no body. */
  data: unknown
  /** Where the body differs from what the document declares for this status. */
  mismatches?: string[]
  /** Set when the body is neither JSON nor text; `data` is then `null`. */
  omittedContentType?: string
}

/** The request was refused before anything was sent. */
export class OpenApiRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OpenApiRequestError"
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Validate any value, not only an object, against a schema. */
function schemaErrors(schema: JsonSchema, value: unknown, name: string): string[] {
  const validation = validateAgainstJsonSchema(
    { type: "object", properties: { [name]: schema }, required: [name] },
    { [name]: value }
  )
  return validation.ok ? [] : validation.errors
}

const LOCATIONS = ["path", "query", "header", "cookie"] as const

/**
 * Names the operation does not take. The lenient schema check lets extra keys
 * through, and sending one would put an unreviewed header or query on the wire.
 */
function assertKnownArguments(
  provider: CompiledOpenApiProvider,
  operation: CompiledOpenApiOperation,
  args: Record<string, unknown>
): void {
  for (const location of LOCATIONS) {
    for (const name of Object.keys(record(args[location]))) {
      const same = (other: string | undefined) =>
        location === "header" ? other?.toLowerCase() === name.toLowerCase() : other === name
      // The selected sign-in belongs to the host, and so does every other one it declares.
      if (
        (location === "header" && HOST_HEADERS.has(name.toLowerCase())) ||
        provider.securitySchemes.some(
          (scheme) => scheme.type === "apiKey" && scheme.location === location && same(scheme.name)
        )
      ) {
        throw new OpenApiRequestError(`OpenAPI ${location} "${name}" is reserved for the host`)
      }
      if (!operation.parameters.some((entry) => entry.in === location && same(entry.name))) {
        throw new OpenApiRequestError(
          `OpenAPI operation "${operation.operationId}" has no ${location} parameter "${name}"`
        )
      }
    }
  }
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(record(operation.inputSchema.properties), key)) {
      throw new OpenApiRequestError(
        `OpenAPI operation "${operation.operationId}" takes no "${key}"`
      )
    }
  }
}

function argument(args: Record<string, unknown>, parameter: CompiledOpenApiParameter): unknown {
  const group = record(args[parameter.in])
  if (parameter.in !== "header") return group[parameter.name]
  const name = Object.keys(group).find((key) => key.toLowerCase() === parameter.name.toLowerCase())
  return name === undefined ? undefined : group[name]
}

/** The declared response types that can be read here, JSON first. */
function acceptedMediaTypes(operation: CompiledOpenApiOperation): string | undefined {
  const declared = new Set(
    operation.responses.flatMap(({ content }) => content.map(({ mediaType }) => mediaType))
  )
  const types = [
    ...[...declared].filter(isJsonMediaType),
    ...[...declared].filter((type) => isTextMediaType(type) && !isJsonMediaType(type)),
  ]
  return types.length > 0 ? types.join(", ") : undefined
}

/** Serialize validated arguments into a request for `baseUrl`. */
export function buildOpenApiRequest(
  provider: CompiledOpenApiProvider,
  operation: CompiledOpenApiOperation,
  baseUrl: string,
  args: Record<string, unknown>
): OpenApiRequest {
  const base = new URL(baseUrl)
  if (base.username || base.password) {
    throw new OpenApiRequestError("OpenAPI credentials must be injected by the host")
  }
  for (const name of base.searchParams.keys()) {
    if (
      provider.securitySchemes.some(
        (scheme) => scheme.type === "apiKey" && scheme.location === "query" && scheme.name === name
      )
    ) {
      throw new OpenApiRequestError(`OpenAPI query "${name}" is reserved for the host`)
    }
  }
  assertKnownArguments(provider, operation, args)
  const validation = validateAgainstJsonSchema(operation.inputSchema, args)
  if (!validation.ok) {
    throw new OpenApiRequestError(
      `OpenAPI operation input is invalid: ${validation.errors.join("; ")}`
    )
  }

  const inLocation = (location: CompiledOpenApiParameter["in"]) =>
    operation.parameters.filter((parameter) => parameter.in === location)
  const pathParameters = new Map(inLocation("path").map((entry) => [entry.name, entry]))
  const path = operation.path.replace(/\{([^{}]+)\}/g, (_match, name: string) => {
    const parameter = pathParameters.get(name)
    if (!parameter) throw new OpenApiRequestError(`OpenAPI path parameter "${name}" is required`)
    return serializePathParameter(name, argument(args, parameter), parameter)
  })
  // A value of `..` is all unreserved characters, and a URL parser would climb with it.
  if (path.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) {
    throw new OpenApiRequestError("OpenAPI path parameters must not name a parent path")
  }

  const query = inLocation("query").flatMap((parameter) =>
    serializeQueryParameter(parameter.name, argument(args, parameter), parameter)
  )
  const url = new URL(base.href)
  url.pathname = `${base.pathname.replace(/\/$/, "")}/${path.replace(/^\//, "")}`
  url.search = [base.search.replace(/^\?/, ""), ...query].filter(Boolean).join("&")
  url.hash = ""

  const headers: Record<string, string> = {}
  const accepted = acceptedMediaTypes(operation)
  if (accepted) headers.accept = accepted
  for (const parameter of inLocation("header")) {
    const value = serializeHeaderParameter(parameter.name, argument(args, parameter), parameter)
    if (value !== undefined) headers[parameter.name.toLowerCase()] = value
  }
  const cookies = inLocation("cookie").flatMap((parameter) => {
    const pair = serializeCookieParameter(parameter.name, argument(args, parameter), parameter)
    return pair === undefined ? [] : [pair]
  })
  if (cookies.length > 0) headers.cookie = cookies.join("; ")

  let body: string | undefined
  if (operation.requestBody && args.body !== undefined) {
    const encoded = encodeRequestBody(operation.requestBody, args.body)
    headers["content-type"] = encoded.contentType
    body = encoded.body
  }
  return {
    url: url.href,
    init: {
      method: operation.method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: "manual",
    },
  }
}

function headerValue(headers: Record<string, string>, name: string): string {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1] ?? ""
}

/** Read a response by its status and media type, and compare it with what the document declares. */
export function readOpenApiResponse(
  operation: CompiledOpenApiOperation,
  raw: OpenApiRawResponse
): OpenApiOperationResult {
  const { status, headers } = raw
  const result = { ok: status >= 200 && status < 300, status, headers }
  if (raw.text === "") return { ...result, data: null }

  const contentType = headerValue(headers, "content-type")
  const declared = responseForStatus(operation, status)
  if (contentType && !isJsonMediaType(contentType) && !isTextMediaType(contentType)) {
    return { ...result, data: null, omittedContentType: contentType }
  }
  let data: unknown = raw.text
  const mismatches: string[] = []
  // A body without a media type is JSON when it reads as JSON, and text otherwise.
  if (isJsonMediaType(contentType) || !contentType) {
    try {
      data = JSON.parse(raw.text)
    } catch {
      if (contentType) mismatches.push("The body is not valid JSON")
    }
  }
  const schema = declared && responseBodySchema(declared, contentType)
  if (schema && mismatches.length === 0) mismatches.push(...schemaErrors(schema, data, "data"))
  return { ...result, data, ...(mismatches.length > 0 ? { mismatches } : {}) }
}

/**
 * Validate arguments and the approved origin, send an OpenAPI operation and
 * read its answer. A response that differs from the document is
 * reported, not thrown: the request has already been carried out.
 */
export async function executeOpenApiOperation(input: {
  provider: CompiledOpenApiProvider
  operationId: string
  baseUrl: string
  approvedOrigins: readonly string[]
  args: Record<string, unknown>
  request: AuthenticatedOpenApiRequest
}): Promise<OpenApiOperationResult> {
  const operation = input.provider.operations.find(
    (candidate) => candidate.operationId === input.operationId
  )
  if (!operation) throw new OpenApiRequestError(`Unknown OpenAPI operation "${input.operationId}"`)
  const blocking = operation.limitations.find((limitation) => limitation.blocking)
  const base = new URL(input.baseUrl)
  if (
    !input.approvedOrigins.includes(base.origin) ||
    !input.provider.allowedOrigins.includes(base.origin)
  ) {
    throw new OpenApiRequestError(`OpenAPI request origin is not approved: ${base.origin}`)
  }
  const request = buildOpenApiRequest(input.provider, operation, input.baseUrl, input.args)
  if (blocking) {
    throw new OpenApiRequestError(
      `OpenAPI operation "${operation.operationId}" cannot be called here: ${blocking.code}` +
        (blocking.detail ? ` (${blocking.detail})` : "")
    )
  }
  const raw = await input.request(request.url, request.init)
  if (raw.status >= 300 && raw.status < 400 && raw.status !== 304) {
    throw new Error("OpenAPI redirects require a new origin review")
  }
  return readOpenApiResponse(operation, raw)
}

/** An operation as the external capability catalog and the grants know it. */
export function openApiCapability(
  input: {
    pluginId: string
    serviceId: string
    providerId: string
    surfaces: ExternalServiceSurface[]
  },
  operation: CompiledOpenApiOperation
): ExternalCapability {
  return {
    pluginId: input.pluginId,
    serviceId: input.serviceId,
    providerId: input.providerId,
    capabilityId: operation.operationId,
    operationId: operation.operationId,
    kind: "action",
    risk: operation.risk,
    inputSchema: operation.inputSchema,
    outputSchema: operation.outputSchema,
    surfaces: input.surfaces,
  }
}

/** Project the callable operations of a provider into the external capability catalog. */
export function projectOpenApiCapabilities(input: {
  pluginId: string
  serviceId: string
  providerId: string
  surfaces: ExternalServiceSurface[]
  provider: Pick<CompiledOpenApiProvider, "operations">
}): void {
  registerExternalCapabilities(
    input.pluginId,
    input.serviceId,
    input.providerId,
    input.provider.operations
      .filter(isCallable)
      .map((operation) => openApiCapability(input, operation))
  )
}
