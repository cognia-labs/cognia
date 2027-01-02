import type {
  OpenApiImportRow,
  ServiceConnection,
} from "@cognia/plugin-contract/types/external-service"

import { contributedToolPluginId } from "@/lib/ai/agent/execution/contributions/tool-contributions"
import { OpenApiCallError, OpenApiOutcomeError } from "@/lib/external-services/openapi/call"
import { compileOpenApiDocument } from "@/lib/external-services/openapi/compiler"
import type { OpenApiService } from "@/lib/external-services/openapi/services"
import type { ToolCallContext, ToolSurfaceContext } from "@/lib/modules/manifest-types"
import {
  __setOpenApiToolDepsForTesting,
  OPENAPI_TOOL_OWNER,
  toolFamily,
  type OpenApiToolDeps,
} from "./agent-tools"
import manifest from "./module"

const provider = compileOpenApiDocument({
  openapi: "3.1.0",
  info: { title: "Tickets", version: "1" },
  servers: [{ url: "https://api.example.test" }],
  paths: {
    "/tickets/{id}": {
      get: {
        operationId: "getTicket",
        summary: "Show one ticket",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {},
      },
    },
    "/tickets": { post: { operationId: "createTicket", responses: {} } },
  },
})

function service(id: string, status = "connected"): OpenApiService {
  return {
    row: { id, label: `API ${id}` } as OpenApiImportRow,
    connection: { id, status } as ServiceConnection,
    provider,
  }
}

const context = {
  sessionId: "chat-1",
  toolUseId: "use-1",
  executionRunId: "run-1",
} as ToolCallContext

const call = jest.fn<ReturnType<OpenApiToolDeps["call"]>, Parameters<OpenApiToolDeps["call"]>>()
let services: Awaited<ReturnType<OpenApiToolDeps["list"]>>
let risks: Awaited<ReturnType<OpenApiToolDeps["risks"]>>

beforeEach(() => {
  services = [service("one"), service("paused", "suspended")]
  risks = new Set(["read", "write"])
  call.mockReset().mockResolvedValue({ ok: true, status: 200, headers: {}, data: { id: "7" } })
  __setOpenApiToolDepsForTesting({
    risks: async () => risks,
    list: async () => services,
    call,
    isActive: ({ connection }) => connection.status === "connected",
  })
})
afterAll(() => __setOpenApiToolDepsForTesting(null))

const run = (name: string, args: Record<string, unknown>) => toolFamily.run(name, args, context)
const surface = async (ctx: object = { session: { id: "chat-1" }, host: "desktop" }) =>
  (await toolFamily.surface(ctx as ToolSurfaceContext))?.tools.map(({ name }) => name) ?? null

describe("imported API tools", () => {
  it("runs under the id the outbound policy finds its approvals by", () => {
    expect(OPENAPI_TOOL_OWNER).toBe(contributedToolPluginId(manifest.id))
  })

  it("offers only the tools the imports can answer", async () => {
    expect(await surface()).toEqual(["openapi_operations", "openapi_read", "openapi_write"])
    risks = new Set(["destructive"])
    expect(await surface()).toEqual(["openapi_operations", "openapi_write"])
    risks = new Set()
    expect(await surface()).toBeNull()
  })

  it("offers nothing outside a conversation", async () => {
    expect(await surface({ host: "desktop" })).toBeNull()
  })

  it("lists, filters and describes operations of the services in use", async () => {
    await expect(run("openapi_operations", {})).resolves.toMatchObject({
      services: [{ service: "one", name: "API one" }],
      operations: [
        { service: "one", operation: "getTicket", risk: "read", summary: "Show one ticket" },
        { service: "one", operation: "createTicket", risk: "write" },
      ],
    })
    await expect(run("openapi_operations", { query: "show TICKET" })).resolves.toMatchObject({
      operations: [{ operation: "getTicket" }],
    })
    await expect(
      run("openapi_operations", { service: "one", operation: "getTicket" })
    ).resolves.toMatchObject({
      method: "GET",
      inputSchema: { properties: { path: { required: ["id"] } } },
    })
    await expect(run("openapi_operations", { service: "paused" })).resolves.toMatchObject({
      ok: false,
      code: "unknown_service",
    })
    await expect(run("openapi_operations", { operation: "getTicket" })).resolves.toMatchObject({
      code: "invalid_arguments",
    })
    expect(call).not.toHaveBeenCalled()
  })

  it("says when a listing was cut", async () => {
    const many = Array.from({ length: 101 }, (_, index) => ({
      ...provider.operations[0],
      operationId: `op${index}`,
    }))
    services = [{ ...service("one"), provider: { ...provider, operations: many } }]
    await expect(run("openapi_operations", {})).resolves.toMatchObject({
      truncated: true,
      total: 101,
    })
  })

  it("calls for the conversation that asked", async () => {
    const args = { path: { id: "7" } }
    await expect(
      run("openapi_read", { service: "one", operation: "getTicket", arguments: args })
    ).resolves.toEqual({ ok: true, status: 200, data: { id: "7" } })
    expect(call).toHaveBeenCalledWith({
      connectionId: "one",
      operationId: "getTicket",
      args,
      caller: {
        surface: "chat",
        sessionId: "chat-1",
        executionRunId: "run-1",
        toolUseId: "use-1",
        toolOwner: OPENAPI_TOOL_OWNER,
      },
      signal: undefined,
    })
  })

  it("does not change anything through the tool that only reads", async () => {
    await expect(
      run("openapi_read", { service: "one", operation: "createTicket" })
    ).resolves.toMatchObject({ code: "wrong_tool" })
    await expect(
      run("openapi_write", { service: "one", operation: "getTicket" })
    ).resolves.toMatchObject({ code: "wrong_tool" })
    await expect(run("openapi_read", { service: "one", operation: "nope" })).resolves.toMatchObject(
      { code: "unknown_operation" }
    )
    await expect(
      run("openapi_read", { service: "one", operation: "getTicket", arguments: [] })
    ).resolves.toMatchObject({ code: "invalid_arguments" })
    expect(call).not.toHaveBeenCalled()
  })

  it("says whether a failed call went out", async () => {
    const write = () => run("openapi_write", { service: "one", operation: "createTicket" })
    call.mockRejectedValueOnce(new OpenApiCallError("needs-auth", "sign in"))
    await expect(write()).resolves.toEqual({
      ok: false,
      code: "needs-auth",
      error: "sign in",
      sent: false,
    })
    call.mockRejectedValueOnce(new OpenApiOutcomeError("lost"))
    await expect(write()).resolves.toMatchObject({ code: "outcome_unknown", sent: true })
  })

  it("reports an error answer, an unreadable body and a shape the document does not promise", async () => {
    call.mockResolvedValueOnce({
      ok: false,
      status: 404,
      headers: {},
      data: null,
      omittedContentType: "image/png",
      mismatches: ["body: expected object"],
    })
    await expect(run("openapi_read", { service: "one", operation: "getTicket" })).resolves.toEqual({
      ok: false,
      status: 404,
      data: null,
      note: "The body is image/png and is not shown.",
      mismatches: ["body: expected object"],
    })
  })

  it("cuts a long answer and says so", async () => {
    call.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, data: "x".repeat(200_001) })
    await expect(
      run("openapi_read", { service: "one", operation: "getTicket" })
    ).resolves.toMatchObject({ truncated: true, totalChars: 200_001 })
  })

  it("keeps personal data from the model without calling the answer a failure", async () => {
    const write = () => run("openapi_write", { service: "one", operation: "createTicket" })
    call.mockResolvedValueOnce({
      ok: true,
      status: 201,
      headers: {},
      data: { id: "7", owner: "jane.doe@example.com" },
    })
    const answer = await write()
    expect(answer).toMatchObject({
      ok: true,
      status: 201,
      data: { id: "7" },
      redacted: expect.any(String),
    })
    expect(JSON.stringify(answer)).not.toContain("jane.doe")

    // A name of a field cannot be replaced without changing what it says.
    call.mockResolvedValueOnce({
      ok: true,
      status: 201,
      headers: {},
      data: { "jane.doe@example.com": 1 },
    })
    await expect(write()).resolves.toEqual({
      ok: true,
      status: 201,
      sent: true,
      note: expect.stringContaining("withheld"),
    })
  })
})
