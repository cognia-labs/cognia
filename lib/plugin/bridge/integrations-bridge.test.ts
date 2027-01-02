/** @jest-environment jsdom */

import {
  __resetIntegrationRegistryForTesting,
  getIntegrationAccountStatusProvider,
  getIntegrationResourceProvider,
  listRegisteredIntegrations,
} from "@/lib/integrations/registry"
import { getExecutor, __resetRegistryForTesting } from "@/lib/workflow/nodes/registry"
import {
  __resetPluginCatalogForTesting,
  getPluginCatalogSnapshot,
} from "@/lib/workflow/nodes/catalog"
import {
  registerIntegrationsForPlugin,
  unregisterIntegrationsForPlugin,
} from "./integrations-bridge"
import type { PluginManifest, PluginTool } from "@cognia/plugin-contract/types/plugin/index"
import {
  approveIntegrationActionJob,
  cancelIntegrationActionJob,
  executeIntegrationAction,
  finishedIntegrationActionJob,
} from "@/lib/integrations/action-runner"
import { listServiceConnections } from "@/lib/db/external-services"
import {
  findIntegrationActionJobByIdempotencyKey,
  getIntegrationAccount,
} from "@/lib/db/integrations"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import { authorizeExternalCapability } from "@/lib/external-services/grants"
import { readOnWebsite } from "@/lib/external-services/website-read"

jest.mock("@/lib/db/integrations", () => ({
  findIntegrationActionJobByIdempotencyKey: jest.fn(),
  getIntegrationAccount: jest.fn(async () => undefined),
  isIntegrationActionJobTerminal:
    jest.requireActual("@/lib/db/integrations").isIntegrationActionJobTerminal,
}))
jest.mock("@/lib/plugin/auth/connection-manager", () => ({ getConnectionManager: jest.fn() }))

jest.mock("@/lib/integrations/action-runner", () => ({
  executeIntegrationAction: jest.fn(),
  approveIntegrationActionJob: jest.fn(),
  cancelIntegrationActionJob: jest.fn(),
  finishedIntegrationActionJob: jest.fn(),
}))
jest.mock("@/lib/external-services/website-read", () => ({
  WEBSITE_READ_TOOL_TIMEOUT_MS: 420_000,
  readOnWebsite: jest.fn(async () => ({ status: "not-read" })),
}))
jest.mock("@/lib/db/external-services", () => ({
  listServiceConnections: jest.fn(),
  listCapabilityGrants: jest.fn(async () => []),
}))
jest.mock("@/lib/external-services/catalog", () => ({
  listExternalServices: () =>
    ["svc", "other-svc"].map((id) => ({
      definition: {
        id,
        providers: ["example", "second"].map((contributionId) => ({
          id: contributionId === "example" ? "prov" : "second-prov",
          kind: "integration",
          contributionId,
        })),
      },
    })),
  getExternalCapability: () => undefined,
}))
jest.mock("@/lib/external-services/grants", () => ({
  authorizeExternalCapability: jest.fn(),
  extractCapabilityResourceScopes: () => ({ ok: true, scopes: [] }),
}))

describe("Integration manifest bridge", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    __resetIntegrationRegistryForTesting()
    __resetRegistryForTesting()
    __resetPluginCatalogForTesting()
    jest.mocked(getIntegrationAccount).mockResolvedValue(undefined)
    jest.mocked(authorizeExternalCapability).mockReturnValue({
      decision: "allow",
      reason: "read-default",
    })
    jest.mocked(listServiceConnections).mockResolvedValue([
      {
        id: "conn-1",
        serviceId: "svc",
        providerId: "prov",
        providerRef: { kind: "integration", accountId: "acct-1" },
      },
    ] as never)
  })

  it("passes consumer identity and current connection revision to bridge authorization", async () => {
    const tool = await chatAction("read", "supported")
    jest.mocked(getIntegrationAccount).mockResolvedValue({ connectionId: "auth-ref" } as never)
    const getConnection = jest.fn(async () => ({ revision: 3, ownerPluginId: "provider-owner" }))
    jest.mocked(getConnectionManager).mockReturnValue({ getConnection } as never)
    await tool.execute({ accountId: "acct-1" }, { sessionId: "session" } as never)
    expect(getConnection).toHaveBeenCalledWith("auth-ref")
    expect(authorizeExternalCapability).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          consumerPluginId: "example-delivery",
          connectionRevision: 3,
        }),
      })
    )
    getConnection.mockResolvedValue({ revision: 3, ownerPluginId: "example-delivery" })
    jest.mocked(authorizeExternalCapability).mockClear()
    await tool.execute({ accountId: "acct-1" }, { sessionId: "session" } as never)
    // The provider owner skips the consumer grant, never the write confirmation.
    const ownerCall = jest.mocked(authorizeExternalCapability).mock.calls.at(-1)?.[0]
    expect(ownerCall?.context).not.toHaveProperty("consumerPluginId")
    expect(ownerCall?.context).not.toHaveProperty("connectionRevision")
    await unregisterIntegrationsForPlugin("example-delivery")
  })

  it("resolves handlers and auto-materializes typed Workflow action nodes", async () => {
    const manifest = {
      id: "example-delivery",
      name: "Example",
      version: "1.0.0",
      description: "Example",
      type: "frontend",
      capabilities: ["integrations"],
      integrations: [
        {
          id: "example",
          label: "Example",
          authStrategies: [],
          resourceKinds: ["issue"],
          eventTypes: [],
          resourceProvider: { handler: "listResources", kinds: ["issue"] },
          healthProvider: { handler: "checkHealth" },
          actions: [
            {
              id: "issue.comment",
              label: "Comment on issue",
              handler: "commentIssue",
              inputSchema: {
                type: "object",
                properties: { issueId: { type: "string" } },
                required: ["issueId"],
              },
              risk: "write",
              idempotency: "required",
            },
          ],
        },
      ],
    } as PluginManifest
    const commentIssue = jest.fn()
    const listResources = jest.fn()
    const checkHealth = jest.fn()
    const registeredTools: Array<{ name: string; definition: { parametersSchema: unknown } }> = []

    await registerIntegrationsForPlugin(
      "example-delivery",
      manifest,
      {
        commentIssue,
        listResources,
        checkHealth,
      },
      (tool) => {
        registeredTools.push(tool)
        return () => undefined
      }
    )

    expect(listRegisteredIntegrations("example-delivery")).toHaveLength(1)
    expect(getIntegrationResourceProvider("example-delivery", "example")).toBe(listResources)
    expect(getIntegrationAccountStatusProvider("example-delivery", "example")).toBe(checkHealth)
    expect(getExecutor("example-delivery.action.issue.comment" as never, 1)).toBeDefined()
    expect(registeredTools).toEqual([
      expect.objectContaining({
        name: "integration__example-delivery__example__issue_comment",
        definition: expect.objectContaining({
          parametersSchema: expect.objectContaining({
            required: ["accountId", "issueId"],
          }),
        }),
      }),
    ])
    expect(
      getPluginCatalogSnapshot().find(
        (entry) => entry.kind === ("example-delivery.action.issue.comment" as never)
      )?.paramsSchema
    ).toMatchObject({
      properties: {
        accountId: { type: "string" },
        issueId: { type: "string" },
      },
      required: ["accountId", "issueId"],
    })

    await unregisterIntegrationsForPlugin("example-delivery")
    expect(listRegisteredIntegrations("example-delivery")).toHaveLength(0)
  })

  it("tells the broker which chat session or workflow run asks (ADR-0239 phase 2)", async () => {
    const manifest = {
      id: "example-delivery",
      name: "Example",
      version: "1.0.0",
      description: "Example",
      type: "frontend",
      capabilities: ["integrations"],
      integrations: [
        {
          id: "example",
          label: "Example",
          authStrategies: [],
          resourceKinds: ["issue"],
          eventTypes: [],
          actions: [
            {
              id: "issue.comment",
              label: "Comment on issue",
              handler: "commentIssue",
              inputSchema: { type: "object" },
              risk: "write",
              idempotency: "required",
            },
          ],
        },
      ],
    } as PluginManifest
    const job = { id: "job-1", status: "awaiting_approval" }
    jest.mocked(executeIntegrationAction).mockResolvedValue(job as never)
    jest
      .mocked(approveIntegrationActionJob)
      .mockResolvedValue({ ...job, status: "succeeded" } as never)
    const tools: Array<{ execute: (args: unknown, context: unknown) => Promise<unknown> }> = []
    await registerIntegrationsForPlugin(
      "example-delivery",
      manifest,
      { commentIssue: jest.fn() },
      (tool) => {
        tools.push(tool as never)
        return () => undefined
      }
    )

    const { signal } = new AbortController()
    await tools[0].execute(
      { accountId: "acct-1", issueId: "1" },
      { sessionId: "s1", invocationId: "invocation-1", executionRunId: "exact-run", signal }
    )
    expect(executeIntegrationAction).toHaveBeenLastCalledWith(
      "example-delivery",
      expect.objectContaining({ source: "chat", idempotencyKey: "invocation-1:issue.comment" }),
      { kind: "tool-call", sessionId: "s1", executionRunId: "exact-run", signal }
    )
    // The bridge's own automatic approval; a held job ignores it.
    expect(approveIntegrationActionJob).toHaveBeenLastCalledWith("job-1", { signal })

    await getExecutor("example-delivery.action.issue.comment" as never, 1)!.execute({
      params: { accountId: "acct-1", issueId: "1" },
      workflowId: "wf-1",
      runId: "wr-1",
      stepId: "step-1",
      signal,
    } as never)
    expect(executeIntegrationAction).toHaveBeenLastCalledWith(
      "example-delivery",
      expect.objectContaining({ source: "workflow", idempotencyKey: "wr-1:step-1" }),
      { kind: "workflow", workflowId: "wf-1", runId: "wr-1", signal }
    )
    expect(approveIntegrationActionJob).toHaveBeenLastCalledWith("job-1", { signal })
    await unregisterIntegrationsForPlugin("example-delivery")
  })

  describe("as a workflow step", () => {
    const action = (id: string, inputSchema: Record<string, unknown> = { type: "object" }) => ({
      id,
      label: id,
      handler: "act",
      inputSchema,
      risk: "write" as const,
      idempotency: "none" as const,
    })
    const integration = (id: string, actions: ReturnType<typeof action>[]) => ({
      id,
      label: id,
      authStrategies: [],
      resourceKinds: [],
      eventTypes: [],
      actions,
    })
    const tools: PluginTool[] = []
    const register = (integrations: PluginManifest["integrations"]) => {
      tools.length = 0
      return registerIntegrationsForPlugin(
        "example-delivery",
        { id: "example-delivery", integrations } as unknown as PluginManifest,
        { act: jest.fn() },
        (tool) => {
          tools.push(tool)
          return () => undefined
        }
      )
    }
    const log = jest.fn()
    const run = (
      kind: string,
      params: Record<string, unknown>,
      step: Record<string, unknown> = {}
    ) =>
      getExecutor(`example-delivery.${kind}` as never, 1)!.execute({
        params,
        workflowId: "wf-1",
        runId: "wr-1",
        stepId: "send",
        signal: new AbortController().signal,
        log,
        ...step,
      } as never)
    const answer = (job: Record<string, unknown>) =>
      jest.mocked(executeIntegrationAction).mockResolvedValue({ id: "job-1", ...job } as never)
    const sent = () => jest.mocked(executeIntegrationAction).mock.calls.map(([, input]) => input)

    beforeEach(() => answer({ status: "succeeded", output: { ok: true } }))
    afterEach(() => unregisterIntegrationsForPlugin("example-delivery"))

    it("has a result only when its job succeeded", async () => {
      await register([integration("example", [action("send")])])
      const send = () => run("action.send", { accountId: "acct-1" })
      await expect(send()).resolves.toMatchObject({ output: { output: { ok: true } } })

      answer({ status: "failed", error: "No such channel" })
      await expect(send()).rejects.toMatchObject({
        message: "example: send: it failed (No such channel)",
        retryable: false,
      })
      answer({ status: "cancelled", error: "Cancelled by user" })
      await expect(send()).rejects.toThrow("it was cancelled")
      answer({ status: "deadlettered", remoteOutcome: "unknown", error: "Connection lost" })
      await expect(send()).rejects.toMatchObject({
        message: expect.stringContaining("not known whether the service applied it"),
        retryable: false,
      })
      expect(finishedIntegrationActionJob).not.toHaveBeenCalled()
    })

    it.each(["awaiting_approval", "retry_wait", "queued", "running"])(
      "waits for a job that is %s",
      async (status) => {
        await register([integration("example", [action("send")])])
        answer({ status })
        jest
          .mocked(approveIntegrationActionJob)
          .mockResolvedValue({ id: "job-1", status: "awaiting_approval" } as never)
        jest
          .mocked(finishedIntegrationActionJob)
          .mockResolvedValueOnce({ id: "job-1", status: "succeeded" } as never)
          .mockResolvedValueOnce({ id: "job-1", status: "cancelled" } as never)
        const { signal } = new AbortController()
        const send = () => run("action.send", { accountId: "acct-1" }, { signal })
        await expect(send()).resolves.toMatchObject({ output: { status: "succeeded" } })
        expect(finishedIntegrationActionJob).toHaveBeenLastCalledWith("job-1", signal)
        expect(log).toHaveBeenLastCalledWith("info", expect.any(String), { jobId: "job-1" })
        await expect(send()).rejects.toThrow("it was cancelled")
      }
    )

    it("does each round of a loop once, and finds the same job when a round runs again", async () => {
      await register([integration("example", [action("send")])])
      for (const stepKey of ["outer[0]/inner[0]/send", "outer[0]/inner[1]/send", undefined])
        await run("action.send", { accountId: "acct-1" }, { stepKey })
      await run("action.send", { accountId: "acct-1" }, { stepKey: "outer[0]/inner[1]/send" })
      expect(sent().map(({ idempotencyKey }) => idempotencyKey)).toEqual([
        "wr-1:outer[0]/inner[0]/send",
        "wr-1:outer[0]/inner[1]/send",
        "wr-1:send",
        "wr-1:outer[0]/inner[1]/send",
      ])
      // Nothing is sent twice by running the step again, and a job that waits
      // for a person is not cut short by the step's own deadline.
      expect(getExecutor("example-delivery.action.send" as never, 1)).toMatchObject({
        retryable: true,
        timeoutMs: 0,
      })
    })

    it("tells the workflow what its job did when the step has no result", async () => {
      await register([integration("example", [action("send")])])
      const find = (job?: Record<string, unknown>, params = { accountId: "acct-1" } as object) => {
        jest
          .mocked(findIntegrationActionJobByIdempotencyKey)
          .mockResolvedValue(job && ({ id: "job-1", ...job } as never))
        return getExecutor("example-delivery.action.send" as never, 1)!.findOutcome!({
          params,
          runId: "wr-1",
          stepId: "send",
          stepKey: "outer[1]/send",
        } as never)
      }
      await expect(find({ status: "succeeded" })).resolves.toMatchObject({
        state: "done",
        result: { output: { id: "job-1" } },
      })
      expect(findIntegrationActionJobByIdempotencyKey).toHaveBeenLastCalledWith(
        "acct-1",
        "wr-1:outer[1]/send"
      )
      for (const [job, state] of [
        [{ status: "deadlettered", remoteOutcome: "unknown" }, "unknown"],
        [{ status: "cancelled", remoteOutcome: "unknown" }, "unknown"],
        [{ status: "failed" }, "not-done"],
        // After a restart the step joins these again instead of ending the run.
        [{ status: "awaiting_approval" }, "not-done"],
        [{ status: "retry_wait", remoteOutcome: "unknown" }, "not-done"],
        [undefined, "not-done"],
      ] as const)
        await expect(find(job)).resolves.toEqual({ state })
      await expect(find({ status: "succeeded" }, {})).resolves.toEqual({ state: "not-done" })
    })

    it("gives two integrations of one plugin their own node for the same action", async () => {
      await register([
        integration("example", [action("list")]),
        integration("second", [action("list"), action("close")]),
      ])
      jest.mocked(listServiceConnections).mockResolvedValue(
        ["acct-1", "acct-2"].map((accountId, index) => ({
          id: accountId,
          serviceId: "svc",
          providerId: index ? "second-prov" : "prov",
          providerRef: { kind: "integration", accountId },
        })) as never
      )
      await run("action.list", { accountId: "acct-1" })
      await run("action.second.list", { accountId: "acct-2" })
      await run("action.close", { accountId: "acct-2" })
      expect(sent().map(({ integrationId, actionId }) => `${integrationId}.${actionId}`)).toEqual([
        "example.list",
        "second.list",
        "second.close",
      ])
      expect(
        getPluginCatalogSnapshot()
          .filter(({ pluginId }) => pluginId === "example-delivery")
          .map(({ kind }) => kind)
          .sort()
      ).toEqual([
        "example-delivery.action.close",
        "example-delivery.action.list",
        "example-delivery.action.second.list",
      ])
      await expect(
        register([
          integration("example", [action("list"), action("second.list")]),
          integration("second", [action("list")]),
        ])
      ).rejects.toThrow("has the workflow node name of another action")
    })

    it("passes on input fields that have the name of a Host field", async () => {
      const inputSchema = {
        type: "object",
        properties: { accountId: { type: "number" }, idempotencyKey: { type: "string" } },
        required: ["accountId"],
      }
      await register([integration("example", [action("invoice", inputSchema)])])
      const args = {
        integrationAccountId: "acct-1",
        integrationIdempotencyKey: "mine",
        accountId: 42,
        idempotencyKey: "theirs",
      }
      await tools[0].execute(args, { config: {} })
      await run("action.invoice", args)
      expect(sent()).toEqual(
        Array(2).fill(
          expect.objectContaining({
            accountId: "acct-1",
            idempotencyKey: "mine",
            input: { accountId: 42, idempotencyKey: "theirs" },
          })
        )
      )
      expect(tools[0].definition.parametersSchema).toMatchObject({
        properties: {
          ...inputSchema.properties,
          integrationAccountId: { type: "string" },
          integrationIdempotencyKey: { type: "string" },
        },
        required: ["integrationAccountId", "accountId"],
      })
      await expect(run("action.invoice", { accountId: 42 })).rejects.toThrow(
        "requires integrationAccountId"
      )
    })

    it("is covered by any service that offers the integration, whichever comes first", async () => {
      await register([integration("example", [action("send")])])
      const connection = (serviceId: string, status: string) => ({
        id: serviceId,
        serviceId,
        providerId: "prov",
        status,
        providerRef: { kind: "integration", accountId: "acct-1" },
      })
      const rows = [connection("svc", "suspended"), connection("other-svc", "connected")]
      jest
        .mocked(authorizeExternalCapability)
        .mockImplementation(({ connection: { status } }) =>
          status === "connected"
            ? { decision: "allow", reason: "read-default" }
            : { decision: "deny", reason: "connection-unavailable" }
        )
      const send = () => run("action.send", { accountId: "acct-1" })
      jest.mocked(listServiceConnections).mockResolvedValue(rows as never)
      await expect(send()).resolves.toBeDefined()
      jest.mocked(listServiceConnections).mockResolvedValue([...rows].reverse() as never)
      await expect(send()).resolves.toBeDefined()
      jest.mocked(listServiceConnections).mockResolvedValue([rows[0]] as never)
      await expect(send()).rejects.toThrow("connection-unavailable")
    })
  })

  async function chatAction(
    risk: "read" | "write",
    idempotency: "required" | "supported"
  ): Promise<PluginTool> {
    const manifest = {
      id: "example-delivery",
      name: "Example",
      version: "1.0.0",
      description: "Example",
      type: "frontend",
      capabilities: ["integrations"],
      integrations: [
        {
          id: "example",
          label: "Example",
          authStrategies: [],
          resourceKinds: ["calendar"],
          eventTypes: [],
          actions: [
            {
              id: "calendar.action",
              label: "Calendar action",
              handler: "calendarAction",
              inputSchema: { type: "object" },
              risk,
              idempotency,
            },
          ],
        },
      ],
    } as PluginManifest
    const tools: PluginTool[] = []
    const jobs = new Map<string, { id: string; status: string }>()
    let sequence = 0
    jest.mocked(executeIntegrationAction).mockImplementation(async (_pluginId, input) => {
      const key = input.idempotencyKey ?? `uncached-${++sequence}`
      if (!jobs.has(key)) jobs.set(key, { id: `job-${++sequence}`, status: "succeeded" })
      return jobs.get(key)! as never
    })
    await registerIntegrationsForPlugin(
      "example-delivery",
      manifest,
      { calendarAction: jest.fn() },
      (tool) => {
        tools.push(tool)
        return () => undefined
      }
    )
    return tools[0]
  }

  it("does not permanently cache read results for repeated calls in the same chat", async () => {
    const tool = await chatAction("read", "supported")
    const first = await tool.execute(
      { accountId: "acct-1", calendarId: "a" },
      { sessionId: "s1", config: {} }
    )
    const second = await tool.execute(
      { accountId: "acct-1", calendarId: "b" },
      { sessionId: "s1", config: {} }
    )
    expect(first).not.toEqual(second)
    expect(
      jest.mocked(executeIntegrationAction).mock.calls.map(([, input]) => input.idempotencyKey)
    ).toEqual([undefined, undefined])
    await unregisterIntegrationsForPlugin("example-delivery")
  })

  it.each(["required", "supported"] as const)(
    "scopes %s write keys to logical invocations, preserving retry identity",
    async (idempotency) => {
      const tool = await chatAction("write", idempotency)
      const first = await tool.execute(
        { accountId: "acct-1", title: "First" },
        {
          sessionId: "s1",
          invocationId: "call-1",
          config: {},
        }
      )
      const retry = await tool.execute(
        { accountId: "acct-1", title: "First" },
        {
          sessionId: "s1",
          invocationId: "call-1",
          config: {},
        }
      )
      const next = await tool.execute(
        { accountId: "acct-1", title: "Next" },
        {
          sessionId: "s1",
          invocationId: "call-2",
          config: {},
        }
      )
      expect(retry).toEqual(first)
      expect(next).not.toEqual(first)
      expect(
        jest.mocked(executeIntegrationAction).mock.calls.map(([, input]) => input.idempotencyKey)
      ).toEqual(["call-1:calendar.action", "call-1:calendar.action", "call-2:calendar.action"])
      await unregisterIntegrationsForPlugin("example-delivery")
    }
  )

  it("does not collapse independent writes from older callers without invocation ids", async () => {
    const tool = await chatAction("write", "required")
    const first = await tool.execute(
      { accountId: "acct-1", title: "First" },
      { sessionId: "s1", config: {} }
    )
    const second = await tool.execute(
      { accountId: "acct-1", title: "Next" },
      { sessionId: "s1", config: {} }
    )
    expect(first).not.toEqual(second)
    const keys = jest
      .mocked(executeIntegrationAction)
      .mock.calls.map(([, input]) => input.idempotencyKey)
    expect(keys[0]).toEqual(expect.any(String))
    expect(keys[1]).not.toBe(keys[0])
    await unregisterIntegrationsForPlugin("example-delivery")
  })

  it.each(["read", "write"] as const)(
    "honors explicit caller keys for %s actions",
    async (risk) => {
      const tool = await chatAction(risk, "supported")
      await tool.execute(
        { accountId: "acct-1", idempotencyKey: "caller-key" },
        { sessionId: "s1", config: {} }
      )
      expect(executeIntegrationAction).toHaveBeenLastCalledWith(
        "example-delivery",
        expect.objectContaining({ idempotencyKey: "caller-key" }),
        expect.anything()
      )
      await unregisterIntegrationsForPlugin("example-delivery")
    }
  )

  describe("when the API cannot answer", () => {
    const read = { status: "read", result: { source: "website", text: "page" } } as never
    const settles = (status: string) =>
      jest.mocked(executeIntegrationAction).mockResolvedValue({ id: "job-1", status } as never)
    const args = { accountId: "acct-1", issueNumber: 7 }
    const turn = { sessionId: "s1", config: {} }

    afterEach(() => unregisterIntegrationsForPlugin("example-delivery"))

    it("answers a read from the website the person picked, and stops asking the API", async () => {
      const tool = await chatAction("read", "supported")
      settles("retry_wait")
      jest.mocked(readOnWebsite).mockResolvedValueOnce(read)
      const { signal } = new AbortController()

      expect(await tool.execute(args, { ...turn, signal })).toEqual({
        source: "website",
        text: "page",
      })
      expect(readOnWebsite).toHaveBeenCalledWith({
        pluginId: "example-delivery",
        integrationId: "example",
        actionId: "calendar.action",
        accountId: "acct-1",
        args: { issueNumber: 7 },
        failure: { id: "job-1", status: "retry_wait" },
        sessionId: "s1",
        signal,
      })
      expect(cancelIntegrationActionJob).toHaveBeenCalledWith("job-1")
      // The person has minutes to answer, which the ordinary tool budget is not.
      expect(tool.definition.timeoutMs).toBe(420_000)
    })

    it("returns the job, with the reason, when the website was not read", async () => {
      const tool = await chatAction("read", "supported")
      settles("failed")
      jest.mocked(readOnWebsite).mockResolvedValueOnce({ status: "not-read", reason: "Declined." })

      expect(await tool.execute(args, turn)).toEqual({
        id: "job-1",
        status: "failed",
        website: "Declined.",
      })
      expect(cancelIntegrationActionJob).not.toHaveBeenCalled()
    })

    it("offers the website when no connection is usable, and for no other refusal", async () => {
      const tool = await chatAction("read", "supported")
      const deny = (reason: "connection-unavailable" | "surface-disabled") =>
        jest.mocked(authorizeExternalCapability).mockReturnValue({ decision: "deny", reason })

      deny("connection-unavailable")
      jest.mocked(readOnWebsite).mockResolvedValueOnce(read)
      expect(await tool.execute(args, turn)).toMatchObject({ source: "website" })

      deny("surface-disabled")
      jest.mocked(readOnWebsite).mockClear()
      await expect(tool.execute(args, turn)).rejects.toThrow(
        "Integration action denied: surface-disabled"
      )
      expect(readOnWebsite).not.toHaveBeenCalled()
      expect(executeIntegrationAction).not.toHaveBeenCalled()
    })

    it("never takes a change to a website", async () => {
      const tool = await chatAction("write", "supported")
      settles("failed")

      expect(await tool.execute(args, turn)).toEqual({ id: "job-1", status: "failed" })
      expect(readOnWebsite).not.toHaveBeenCalled()
      expect(tool.definition.timeoutMs).toBeUndefined()
    })
  })
})
