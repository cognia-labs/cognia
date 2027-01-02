import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { planIntegrationWrite } from "@/lib/policy/action-review/plan-integration"
import {
  __resetAuthorizedToolCallsForTesting,
  authorizeOutboundToolCall,
  rememberPlannedOutboundToolCall,
} from "@/lib/policy/action-review/authorized-tool-calls"
import { __resetExternalServiceCatalogForTesting } from "../catalog"
import { callOpenApiOperation, type OpenApiCallDeps, type OpenApiCaller } from "./call"
import type { OpenApiCredentials } from "./credentials"
import { inspectOpenApiDocument, installReviewedOpenApi } from "./importer"
import { setOpenApiServicePaused, setOpenApiWorkflowAccess } from "./services"

jest.setTimeout(30_000)

// The runs here have no turn behind them, which the real gate refuses.
const mockGate = jest.fn()
jest.mock("@/lib/execution/personal-egress", () => ({
  ...jest.requireActual("@/lib/execution/personal-egress"),
  runPersonalEgressOperation: (...args: unknown[]) => mockGate(...args),
}))

const DOCUMENT = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Tickets", version: "1" },
  servers: [{ url: "https://api.example.test/v1" }, { url: "https://eu.example.test" }],
  security: [{ token: [] }],
  components: {
    securitySchemes: {
      token: { type: "http", scheme: "bearer" },
      session: { type: "apiKey", in: "cookie", name: "sid" },
    },
  },
  paths: {
    "/tickets/{id}": {
      get: {
        operationId: "getTicket",
        parameters: [{ name: "id", in: "path", schema: { type: "string" } }],
        responses: {
          "200": { content: { "application/json": {} } },
          "404": { content: { "application/json": {} } },
        },
      },
      delete: { operationId: "deleteTicket", responses: { "204": { description: "gone" } } },
    },
    "/tickets": {
      post: {
        operationId: "createTicket",
        requestBody: { content: { "application/json": { schema: { type: "object" } } } },
        responses: { "201": { content: { "application/json": {} } } },
      },
    },
    "/status": {
      get: { operationId: "status", security: [], responses: { "200": { description: "ok" } } },
    },
    "/me": {
      get: { operationId: "me", security: [{ session: [] }], responses: {} },
    },
  },
})

const chat: OpenApiCaller = {
  surface: "chat",
  sessionId: "chat-1",
  executionRunId: "run-1",
  toolUseId: "call-1",
  toolOwner: "cognia-openapi-services-builtin",
}
const workflow: OpenApiCaller = { surface: "workflow", workflowId: "wf-1", runId: "wf-run-1" }

const restoreDb = setupDbTestFixture({ seeded: false })

describe("calling an imported operation", () => {
  let secrets: Map<string, OpenApiCredentials>
  let credentials: OpenApiCallDeps["credentials"]
  let answer: () => Response | Promise<Response>
  let sent: Array<{ url: string; init: RequestInit & Record<string, unknown> }>
  let admit: jest.Mock
  let connectionId: string
  let mode: "shadow" | "enforce"

  const deps = (): Partial<OpenApiCallDeps> => ({
    credentials,
    admit: admit as unknown as OpenApiCallDeps["admit"],
    plan: (input) =>
      planIntegrationWrite(input, {
        personalSink: async () => {},
        settings: () => ({
          agentPermissions: { outboundAuthorizationByCategory: { integration: mode } },
        }),
        resolveSessionOrigin: async () => ({}),
        workflowRunTrigger: async () => undefined,
        listAuthKeys: async () => [],
      }),
    fetch: (async (url: string, init: RequestInit & Record<string, unknown>) => {
      sent.push({ url, init })
      return answer()
    }) as unknown as OpenApiCallDeps["fetch"],
  })
  const call = (
    operationId: string,
    args: Record<string, unknown> = {},
    caller: OpenApiCaller = chat
  ) => callOpenApiOperation({ connectionId, operationId, args, caller }, deps())

  beforeEach(async () => {
    mockGate.mockImplementation((context: object, task: (bound: object) => unknown) =>
      task(context)
    )
    await restoreDb()
    __resetExternalServiceCatalogForTesting()
    __resetAuthorizedToolCallsForTesting()
    secrets = new Map()
    sent = []
    mode = "enforce"
    answer = () => Response.json({ id: "1" })
    admit = jest.fn(async () => ({ ok: true }))
    credentials = {
      load: async (id) => secrets.get(id) ?? {},
      save: async (id, value) => void secrets.set(id, value),
      delete: async (id) => void secrets.delete(id),
    }
    const inspection = await inspectOpenApiDocument({ document: DOCUMENT, sourceKind: "file" })
    const installed = await installReviewedOpenApi(
      {
        inspection,
        label: "Tickets",
        runtimeTargetId: "local",
        approvedOrigins: ["https://api.example.test"],
        operations: {
          getTicket: { risk: "read" },
          createTicket: { risk: "write" },
          deleteTicket: { risk: "destructive" },
          status: { risk: "read" },
          me: { risk: "read" },
        },
        credentials: { token: { secret: "s3cret-token" } },
      },
      {
        fetch: jest.fn(),
        hash: async (value) => `h${value.length}`,
        persist: (await import("@/lib/db/external-services")).putOpenApiImportConnection,
        credentials,
        randomUUID: () => "one",
      }
    )
    connectionId = installed.connection.id
  })

  it("sends a read with the sign-in, and never to another origin or through a redirect", async () => {
    await expect(call("getTicket", { path: { id: "7" } })).resolves.toMatchObject({
      ok: true,
      status: 200,
      data: { id: "1" },
    })
    expect(sent).toEqual([
      {
        url: "https://api.example.test/v1/tickets/7",
        init: expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({ authorization: "Bearer s3cret-token" }),
          redirect: "manual",
          credentials: "omit",
          blockPrivateHosts: true,
          maxResponseBytes: 8 * 1024 * 1024,
        }),
      },
    ])
    expect(admit).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chat-1", executionRunId: "run-1" }),
      expect.objectContaining({ source: "integration-user" })
    )
    expect(await getDb().integrationAudit.toArray()).toEqual([
      expect.objectContaining({ kind: "openapi.getTicket", outcome: "succeeded" }),
    ])
  })

  it("hands back an error status with its body", async () => {
    answer = () => Response.json({ message: "no such ticket" }, { status: 404 })
    await expect(call("getTicket", { path: { id: "7" } })).resolves.toMatchObject({
      ok: false,
      status: 404,
      data: { message: "no such ticket" },
    })
  })

  it("masks the secret wherever the service repeats it", async () => {
    answer = () =>
      Response.json({ echo: "Bearer s3cret-token" }, { headers: { "x-echo": "s3cret-token" } })
    const result = await call("getTicket", { path: { id: "7" } })
    expect(JSON.stringify(result)).not.toContain("s3cret-token")
    answer = () => Promise.reject(new Error("failed: s3cret-token"))
    await expect(call("getTicket", { path: { id: "7" } })).rejects.toThrow("[REDACTED]")
  })

  it("uses nobody's sign-in for an operation that needs none", async () => {
    await call("status")
    expect(sent[0].init.headers).not.toHaveProperty("authorization")
    expect(admit).not.toHaveBeenCalled()
  })

  it("does not use the person's sign-in in a conversation that is not theirs", async () => {
    admit.mockResolvedValue({
      ok: false,
      source: "integration-user",
      reason: "trigger-not-personal",
    })
    await expect(call("getTicket", { path: { id: "7" } })).rejects.toThrow("refused")
    expect(sent).toEqual([])
  })

  it("holds a change back until a person approved this very call", async () => {
    const create = () => call("createTicket", { body: { title: "x" } })
    await expect(create()).rejects.toMatchObject({ code: "approval-required" })
    expect(sent).toEqual([])

    const planned = {
      sessionId: "chat-1",
      requestId: "r1",
      toolUseId: "call-1",
      toolName: "openapi_write",
      fingerprints: [],
    }
    rememberPlannedOutboundToolCall(planned)
    authorizeOutboundToolCall("chat-1", "r1", { authority: "policy-default" })
    await expect(create()).rejects.toMatchObject({ code: "approval-required" })

    rememberPlannedOutboundToolCall(planned)
    authorizeOutboundToolCall("chat-1", "r1", { authority: "human" })
    answer = () => Response.json({ id: "9" }, { status: 201 })
    await expect(create()).resolves.toMatchObject({ status: 201 })
    expect(sent).toHaveLength(1)
  })

  it("records what enforcement would have held while the person only observes", async () => {
    mode = "shadow"
    answer = () => Response.json({ id: "9" }, { status: 201 })
    await expect(call("createTicket", { body: { title: "x" } })).resolves.toMatchObject({
      status: 201,
    })
    expect(await getDb().actionReviewReceipts.toArray()).toEqual([
      expect.objectContaining({
        request: expect.objectContaining({ plan: { outcome: "park", enforced: false } }),
      }),
    ])
  })

  it("lets a workflow change only what was allowed in Settings", async () => {
    const service = (await (await import("./services")).getOpenApiService(connectionId))!
    await expect(call("createTicket", { body: {} }, workflow)).rejects.toMatchObject({
      code: "grant-required",
    })
    await setOpenApiWorkflowAccess(service, ["createTicket"])
    answer = () => Response.json({}, { status: 201 })
    await expect(call("createTicket", { body: {} }, workflow)).resolves.toMatchObject({ ok: true })
    await expect(call("deleteTicket", { path: { id: "7" } }, workflow)).rejects.toMatchObject({
      code: "grant-required",
    })

    await setOpenApiWorkflowAccess(service, ["createTicket", "deleteTicket"])
    answer = () => new Response(null, { status: 204 })
    await expect(call("deleteTicket", { path: { id: "7" } }, workflow)).resolves.toMatchObject({
      status: 204,
      data: null,
    })

    await setOpenApiWorkflowAccess(service, [])
    await expect(call("createTicket", { body: {} }, workflow)).rejects.toMatchObject({
      code: "grant-required",
    })
    expect(sent).toHaveLength(2)
  })

  it("reads in a workflow without a grant, with the sign-in, whoever started the run", async () => {
    // What the real gate says about any workflow run, also one a person started.
    admit.mockResolvedValue({
      ok: false,
      source: "integration-user",
      reason: "trigger-not-personal",
    })
    await expect(call("getTicket", { path: { id: "7" } }, workflow)).resolves.toMatchObject({
      ok: true,
    })
    expect(sent[0].init.headers).toMatchObject({ authorization: "Bearer s3cret-token" })
    expect(mockGate).toHaveBeenCalledWith(
      { executionRunId: "execution:workflow:wf-run-1" },
      expect.any(Function)
    )
  })

  it("stops at the PII gate before anything is signed or sent", async () => {
    await expect(call("getTicket", { path: { id: "jane.doe@example.com" } })).rejects.toMatchObject(
      { code: "blocked-pii" }
    )
    expect(sent).toEqual([])
    expect(admit).not.toHaveBeenCalled()
  })

  it("says that a change went out when its answer is lost", async () => {
    await setOpenApiWorkflowAccess(
      (await (await import("./services")).getOpenApiService(connectionId))!,
      ["createTicket"]
    )
    answer = () => Promise.reject(new TypeError("network down"))
    await expect(call("createTicket", { body: {} }, workflow)).rejects.toMatchObject({
      name: "OpenApiOutcomeError",
    })
    expect(await getDb().integrationAudit.toArray()).toEqual([
      expect.objectContaining({ kind: "openapi.createTicket", outcome: "failed" }),
    ])
  })

  it("does not follow a redirect", async () => {
    answer = () => new Response(null, { status: 302, headers: { location: "https://evil.test" } })
    await expect(call("getTicket", { path: { id: "7" } })).rejects.toThrow("new origin review")
    expect(sent).toHaveLength(1)
  })

  it("sends nothing for a run the personal egress gate refuses", async () => {
    mockGate.mockImplementation(
      jest.requireActual("@/lib/execution/personal-egress").runPersonalEgressOperation
    )
    await expect(call("status")).rejects.toMatchObject({ name: "PersonalEgressDeniedError" })
    expect(sent).toEqual([])
  })

  it("stops while paused and goes on afterwards", async () => {
    await setOpenApiServicePaused(connectionId, true)
    await expect(call("status")).rejects.toMatchObject({ code: "unavailable" })
    await setOpenApiServicePaused(connectionId, false)
    await expect(call("status")).resolves.toMatchObject({ ok: true })
  })

  it("asks for the sign-in again when the secret is gone", async () => {
    secrets.clear()
    await expect(call("getTicket", { path: { id: "7" } })).rejects.toMatchObject({
      code: "needs-auth",
    })
    // `status` needs none, so the service stays usable.
    await expect(call("status")).resolves.toMatchObject({ ok: true })
  })

  it("does not send a cookie a browser would drop", async () => {
    secrets.set("openapi-import:one", { session: { secret: "sid-1" } })
    await expect(call("me")).rejects.toMatchObject({ code: "unsupported-host" })
    expect(sent).toEqual([])
  })
})
