/**
 * A conversation's tools over the imported APIs (Settings → External services).
 *
 * The names are fixed and the APIs are arguments, so an API with hundreds of
 * operations costs a run three tools: `openapi_operations` looks operations up
 * in the stored documents, `openapi_read` calls one that was reviewed as a
 * read, and `openapi_write` one that was reviewed as a change, which asks a
 * person every time. Everything that decides whether a call may go out is in
 * `callOpenApiOperation`; nothing here trusts the name a model picked.
 *
 * A failure is reported in the result, and says whether the request was sent,
 * so a change whose answer got lost is not simply made again.
 */

import { gateValueForModel, hasNoLeakingPiiDeep } from "@cognia/redact"

import type {
  ModuleToolEntry,
  ModuleToolFamily,
  ToolCallContext,
} from "@/lib/modules/manifest-types"
import type { callOpenApiOperation } from "@/lib/external-services/openapi/call"
import type {
  listOpenApiRisks,
  listOpenApiServices,
  OpenApiService,
} from "@/lib/external-services/openapi/services"

export const OPENAPI_TOOL_NAMES = {
  operations: "openapi_operations",
  read: "openapi_read",
  write: "openapi_write",
} as const

/** The id these tools run under (`contributedToolPluginId`), which the outbound policy looks up. */
export const OPENAPI_TOOL_OWNER = "cognia-openapi-services-builtin"

/** Operations one listing returns at most. */
const LIST_LIMIT = 100
/** The most text one result hands a model; past it the answer is cut and says so. */
const RESULT_MAX_CHARS = 200_000
const DESCRIPTION_MAX_CHARS = 2_000

const service = {
  type: "string",
  minLength: 1,
  description: `The service id from ${OPENAPI_TOOL_NAMES.operations}.`,
}
const operation = {
  type: "string",
  minLength: 1,
  description: "The operation id, exactly as listed.",
}

const callSchema = {
  type: "object",
  additionalProperties: false,
  required: ["service", "operation"],
  properties: {
    service,
    operation,
    arguments: {
      type: "object",
      description:
        "The operation's input, grouped as its inputSchema says: path, query, header, cookie, body.",
      properties: {
        path: { type: "object" },
        query: { type: "object" },
        header: { type: "object" },
        cookie: { type: "object" },
        body: {},
      },
    },
  },
}

const ENTRIES: Record<keyof typeof OPENAPI_TOOL_NAMES, ModuleToolEntry> = {
  operations: {
    name: OPENAPI_TOOL_NAMES.operations,
    description:
      "Look up the operations of the APIs the user imported. With no arguments, lists the services and their operations; query filters them. With service and operation, returns that operation's input schema, which a call needs. Nothing is sent to the API.",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        service: { ...service, description: "Only this service, by the id a listing returned." },
        operation: { ...operation, description: "Describe this operation. Needs service." },
        query: { type: "string", description: "Words to look for in an id, path or summary." },
      },
    },
  },
  read: {
    name: OPENAPI_TOOL_NAMES.read,
    description: `Call an operation of an imported API that only reads (risk "read" in ${OPENAPI_TOOL_NAMES.operations}).`,
    jsonSchema: callSchema,
  },
  write: {
    name: OPENAPI_TOOL_NAMES.write,
    description: `Call an operation of an imported API that changes something (risk "write" or "destructive"). The user is asked every time. If a result says the request was sent, do not repeat it to get another answer.`,
    jsonSchema: callSchema,
  },
}

export interface OpenApiToolDeps {
  risks: typeof listOpenApiRisks
  list: typeof listOpenApiServices
  call: typeof callOpenApiOperation
  isActive: (service: Pick<OpenApiService, "row" | "connection">) => boolean
}

let depsOverride: OpenApiToolDeps | null = null

/** Inject the tools' host deps (tests). Pass `null` to restore the default. */
export function __setOpenApiToolDepsForTesting(deps: OpenApiToolDeps | null): void {
  depsOverride = deps
}

async function resolveDeps(): Promise<OpenApiToolDeps> {
  if (depsOverride) return depsOverride
  const services = await import("@/lib/external-services/openapi/services")
  return {
    risks: services.listOpenApiRisks,
    list: services.listOpenApiServices,
    call: async (...args) =>
      (await import("@/lib/external-services/openapi/call")).callOpenApiOperation(...args),
    isActive: (entry) => services.isOpenApiServiceActive(entry, "chat"),
  }
}

const fail = (code: string, error: string, extra: Record<string, unknown> = {}) => ({
  ok: false,
  code,
  error,
  ...extra,
})

const clip = (value: string | undefined) =>
  value && value.length > DESCRIPTION_MAX_CHARS
    ? `${value.slice(0, DESCRIPTION_MAX_CHARS)}…`
    : value

async function activeServices(deps: OpenApiToolDeps): Promise<OpenApiService[]> {
  return (await deps.list()).filter(
    (entry): entry is OpenApiService => entry.provider !== null && deps.isActive(entry)
  )
}

function lookUp(args: Record<string, unknown>, services: readonly OpenApiService[]): unknown {
  const wanted = typeof args.service === "string" ? args.service : undefined
  const selected = wanted ? services.filter(({ connection }) => connection.id === wanted) : services
  if (wanted && selected.length === 0) {
    return fail("unknown_service", `There is no imported API "${wanted}"`)
  }
  if (typeof args.operation === "string") {
    if (!wanted) return fail("invalid_arguments", "Name the service of the operation")
    const found = selected[0].provider.operations.find(
      ({ operationId }) => operationId === args.operation
    )
    if (!found) return fail("unknown_operation", `There is no operation "${args.operation}"`)
    return {
      ok: true,
      service: wanted,
      operation: found.operationId,
      method: found.method,
      path: found.path,
      summary: found.summary,
      description: clip(found.description),
      risk: found.risk,
      ...(found.limitations.length > 0 ? { limitations: found.limitations } : {}),
      inputSchema: found.inputSchema,
      outputSchema: found.outputSchema,
    }
  }
  const words = typeof args.query === "string" ? args.query.toLowerCase().split(/\s+/) : []
  const matches = selected.flatMap(({ connection, provider }) =>
    provider.operations
      .filter((entry) => {
        const text =
          `${entry.operationId} ${entry.method} ${entry.path} ${entry.summary ?? ""}`.toLowerCase()
        return words.every((word) => text.includes(word))
      })
      .map((entry) => ({
        service: connection.id,
        operation: entry.operationId,
        method: entry.method,
        path: entry.path,
        ...(entry.summary ? { summary: clip(entry.summary) } : {}),
        risk: entry.risk,
      }))
  )
  return {
    ok: true,
    services: selected.map(({ connection, row }) => ({ service: connection.id, name: row.label })),
    operations: matches.slice(0, LIST_LIMIT),
    ...(matches.length > LIST_LIMIT
      ? { truncated: true, total: matches.length, hint: "Narrow it down with query or service." }
      : {}),
  }
}

/** Keep an answer within what a model can take, and say when it was cut. */
function bounded(data: unknown): Record<string, unknown> {
  const text = typeof data === "string" ? data : JSON.stringify(data)
  return text !== undefined && text.length > RESULT_MAX_CHARS
    ? { truncated: true, totalChars: text.length, data: text.slice(0, RESULT_MAX_CHARS) }
    : { data }
}

async function call(
  name: string,
  args: Record<string, unknown>,
  context: ToolCallContext,
  services: readonly OpenApiService[],
  deps: OpenApiToolDeps
): Promise<unknown> {
  const target = services.find(({ connection }) => connection.id === args.service)
  if (!target) return fail("unknown_service", `There is no imported API "${String(args.service)}"`)
  const found = target.provider.operations.find(({ operationId }) => operationId === args.operation)
  if (!found) return fail("unknown_operation", `There is no operation "${String(args.operation)}"`)
  const tool = found.risk === "read" ? OPENAPI_TOOL_NAMES.read : OPENAPI_TOOL_NAMES.write
  if (name !== tool) {
    return fail("wrong_tool", `"${found.operationId}" is a ${found.risk} operation; use ${tool}`)
  }
  const given = args.arguments ?? {}
  if (typeof given !== "object" || Array.isArray(given)) {
    return fail("invalid_arguments", "arguments must be an object")
  }
  const answer = await deps.call({
    connectionId: target.connection.id,
    operationId: found.operationId,
    args: given as Record<string, unknown>,
    caller: {
      surface: "chat",
      sessionId: context.sessionId,
      executionRunId: context.executionRunId,
      toolUseId: context.toolUseId,
      toolOwner: OPENAPI_TOOL_OWNER,
    },
    signal: context.signal,
  })
  const result = {
    ok: answer.ok,
    status: answer.status,
    ...bounded(answer.data),
    ...(answer.omittedContentType
      ? { note: `The body is ${answer.omittedContentType} and is not shown.` }
      : {}),
    ...(answer.mismatches
      ? { mismatches: answer.mismatches.slice(0, 20).map((entry) => clip(entry)) }
      : {}),
  }
  // The dispatcher refuses a result with personal data as an error, which would
  // read as if the call had failed. Hide the data and say so instead.
  const gated = gateValueForModel(result)
  if (gated.ok && hasNoLeakingPiiDeep(gated.value)) {
    return gated.redacted
      ? { ...gated.value, redacted: "Personal data in this answer was replaced by placeholders." }
      : result
  }
  return {
    ok: answer.ok,
    status: answer.status,
    sent: true,
    note: "The service answered, and its body is withheld because it holds personal data.",
  }
}

/** Execute one tool call. Exported for its tests; runs reach it through {@link toolFamily}. */
export async function runOpenApiTool(
  name: string,
  args: Record<string, unknown>,
  context: ToolCallContext,
  deps: OpenApiToolDeps
): Promise<unknown> {
  try {
    const services = await activeServices(deps)
    return name === OPENAPI_TOOL_NAMES.operations
      ? lookUp(args, services)
      : await call(name, args, context, services, deps)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const { code } = (error ?? {}) as { code?: unknown }
    const sent = error instanceof Error && error.name === "OpenApiOutcomeError"
    return fail(typeof code === "string" ? code : sent ? "outcome_unknown" : "failed", message, {
      sent,
    })
  }
}

export const toolFamily: ModuleToolFamily = {
  async surface(ctx) {
    if (!ctx.session?.id || ctx.host === "cli") return null
    const risks = await (await resolveDeps()).risks("chat")
    if (risks.size === 0) return null
    return {
      tools: [
        ENTRIES.operations,
        ...(risks.has("read") ? [ENTRIES.read] : []),
        ...(risks.has("write") || risks.has("destructive") ? [ENTRIES.write] : []),
      ],
    }
  },
  async run(name, args, context) {
    return runOpenApiTool(name, args, context, await resolveDeps())
  },
}
