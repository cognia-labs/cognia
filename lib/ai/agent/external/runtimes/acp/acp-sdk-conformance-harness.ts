import {
  agent,
  client,
  methods,
  type AnyMessage,
  type InitializeResponse,
  type RequestPermissionRequest,
  type SessionUpdate,
} from "@agentclientprotocol/sdk"
import { AcpClientAdapter, type AcpClientDeps } from "@cognia/agent-acp/client"
import type {
  ExternalAgentConfig,
  ExternalAgentEvent,
} from "@cognia/agent-contracts/external-agent"

export interface AcpSdkHarnessTranscript {
  protocolVersion: number
  sessionId: string
  stopReason: string
  updates: SessionUpdate[]
  permissionRequests: RequestPermissionRequest[]
}

/**
 * Deterministic, in-process ACP v1 harness backed by the official SDK on both
 * sides. Its generated parsers validate every request/update before a handler
 * runs, which makes it suitable for contract fixtures without child-process or
 * socket timing.
 */
export async function runOfficialAcpSdkHarness(): Promise<AcpSdkHarnessTranscript> {
  const updates: SessionUpdate[] = []
  const permissionRequests: RequestPermissionRequest[] = []
  const sessionId = "sdk-harness-session"

  const fakeAgent = agent({ name: "cognia-conformance-agent" })
    .onRequest(methods.agent.initialize, ({ params }) => {
      const response: InitializeResponse = {
        protocolVersion: Math.min(params.protocolVersion, 1),
        agentCapabilities: {
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { close: {} },
        },
        authMethods: [],
        agentInfo: { name: "cognia-conformance-agent", version: "1" },
      }
      return response
    })
    .onRequest(methods.agent.session.new, () => ({ sessionId }))
    .onRequest(methods.agent.session.prompt, async ({ params, client: clientContext }) => {
      await clientContext.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "message-1",
          content: { type: "text", text: "conformant" },
        },
      })
      await clientContext.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "tool-1",
          title: "Read fixture",
          kind: "read",
          status: "pending",
          rawInput: { path: "/fixture" },
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      })
      return { stopReason: "end_turn" }
    })

  const fakeClient = client({ name: "cognia-conformance-client" })
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params.update)
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      permissionRequests.push(params)
      return { outcome: { outcome: "selected", optionId: "allow" } }
    })

  return fakeClient.connectWith(fakeAgent, async (context) => {
    const initialized = await context.request(methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true } },
      clientInfo: { name: "cognia-conformance-client", version: "1" },
    })
    const created = await context.request(methods.agent.session.new, {
      cwd: "/fixture",
      mcpServers: [],
    })
    const prompted = await context.request(methods.agent.session.prompt, {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "hello" }],
    })
    return {
      protocolVersion: initialized.protocolVersion,
      sessionId: created.sessionId,
      stopReason: prompted.stopReason,
      updates,
      permissionRequests,
    }
  })
}

export interface RealAcpClientConformanceTranscript {
  protocolVersion: number
  sessionId: string
  receivedSystemPromptMode?: string
  receivedTitle?: string | null
  authStatusState?: string
  terminalOutputExitStatus: unknown
  events: ExternalAgentEvent[]
}

/**
 * End-to-end wire conformance harness pairing Cognia's REAL `AcpClientAdapter`
 * against `@agentclientprotocol/sdk`'s official `agent(...)` runtime. Every
 * request, notification, and inverted client response passes through the SDK's
 * generated Zod parsers, catching real wire drift on `AcpClientAdapter`.
 */
export async function runRealAcpClientSdkConformance(): Promise<RealAcpClientConformanceTranscript> {
  let toAgentController!: ReadableStreamDefaultController<AnyMessage>
  const stdoutListeners = new Set<(payload: { processId: string; data: string }) => void>()
  const sessionId = "conformance-1"
  let receivedSystemPromptMode: string | undefined
  let receivedTitle: string | null | undefined
  let terminalOutputExitStatus: unknown = "unset"

  const agentStream = {
    readable: new ReadableStream<AnyMessage>({
      start(controller) {
        toAgentController = controller
      },
    }),
    writable: new WritableStream<AnyMessage>({
      write(message) {
        const line = JSON.stringify(message)
        for (const listener of stdoutListeners) {
          listener({ processId: "sdk-agent-proc", data: line })
        }
      },
    }),
  }

  const sdkAgent = agent({ name: "sdk-strict-v138-agent" })
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: Math.min(params.protocolVersion, 1),
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: {
          close: {},
          title: {},
          systemPrompt: { mode: {} },
        },
        auth: { status: {} },
      },
      authMethods: [],
      agentInfo: { name: "sdk-strict-v138-agent", version: "1.38.0" },
    }))
    .onRequest(methods.agent.auth.status, () => ({
      state: "authenticated",
      accounts: [{ label: "SDK Account", active: true }],
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      receivedSystemPromptMode = params.systemPrompt?.mode
      return { sessionId }
    })
    .onRequest(methods.agent.session.setTitle, ({ params }) => {
      receivedTitle = params.title.trim()
      return { title: receivedTitle }
    })
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, async ({ params, client: clientContext }) => {
      await clientContext.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "m-1",
          content: { type: "text", text: "validated" },
        },
      })
      await clientContext.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          name: "read_file",
          title: "Read README",
          kind: "read",
          status: "in_progress",
        },
      })
      await clientContext.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: "plan-1", content: "# Step 1", path: "/repo/PLAN.md" },
        },
      })
      const createdTerm = await clientContext.request(methods.client.terminal.create, {
        sessionId: params.sessionId,
        command: "/bin/echo",
        args: ["hi"],
      })
      const termOut = await clientContext.request(methods.client.terminal.output, {
        sessionId: params.sessionId,
        terminalId: createdTerm.terminalId,
      })
      terminalOutputExitStatus = termOut.exitStatus ?? null
      await clientContext.request(methods.client.terminal.release, {
        sessionId: params.sessionId,
        terminalId: createdTerm.terminalId,
      })
      await clientContext.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "tc-1", title: "Read README", kind: "read" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      })
      return { stopReason: "end_turn" }
    })

  const connection = sdkAgent.connect(agentStream)

  const deps: AcpClientDeps = {
    processHost: {
      available: true,
      spawn: async () => "sdk-agent-proc",
      send: async (_id, data) => {
        for (const line of data.split("\n")) {
          const trimmed = line.trim()
          if (!trimmed) continue
          toAgentController.enqueue(JSON.parse(trimmed) as AnyMessage)
        }
      },
      kill: async () => {},
      commandExists: async () => true,
      onStdoutLine: async (listener) => {
        stdoutListeners.add(listener)
        return () => stdoutListeners.delete(listener)
      },
      onStdoutRaw: async () => () => {},
      onStderr: async () => () => {},
      onExit: async () => () => {},
    },
    files: {
      available: true,
      isWithinRoot: () => true,
      readText: async () => "content",
      writeText: async () => {},
      delete: async () => {},
      readBinary: async () => "",
      writeBinary: async () => {},
      listFiles: async () => [],
    },
    terminals: {
      available: true,
      create: async () => "term-1",
      output: async () => ({
        output: "live",
        truncated: false,
        exitStatus: { exitCode: null, signal: null },
      }),
      write: async () => {},
      kill: async () => {},
      isRunning: async () => false,
      release: async () => {},
      waitForExit: async () => ({ exitStatus: { exitCode: 0, signal: null } }),
      closeSession: async () => {},
    },
    requestFetch: fetch,
    streamFetch: fetch,
    openWebSocket: async () => {
      throw new Error("unused")
    },
    hostCapabilities: () => ({
      kind: "desktop",
      fs: { read: true, write: true },
      terminal: true,
      terminalAuth: true,
      elicitation: { form: true, url: true, durableInteraction: true },
      preview: {
        compaction: true,
        notices: true,
        providers: false,
        dynamicMcp: false,
        nes: false,
        identifiedPlans: true,
        previewToolNames: true,
        sessionFork: false,
      },
    }),
    runsInSandbox: () => false,
    resolveLaunchEnvironment: async (_cfg, base) => ({ ...base }),
    approvalPolicy: () => "approve",
    toolPreApproval: () => false,
    outboundGate: () => true,
    dynamicMcpHost: () => undefined,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  }

  const config: ExternalAgentConfig = {
    id: "sdk-conformance-agent",
    name: "SDK Conformance",
    protocol: "acp",
    transport: "stdio",
    enabled: true,
    process: { command: "stub-agent", args: [], cwd: "/repo" },
    defaultPermissionMode: "bypassPermissions",
    createdAt: new Date(),
    updatedAt: new Date(),
  }

  const adapter = new AcpClientAdapter(deps)
  try {
    await adapter.connect(config)
    const authStatus = await adapter.getAuthStatus()
    const created = await adapter.createSession({
      cwd: "/repo",
      permissionMode: "bypassPermissions",
      systemPrompt: "Conformant system instructions.",
    })
    await adapter.setSessionTitle(created.id, "Conformance Run")
    const events: ExternalAgentEvent[] = []
    for await (const event of adapter.prompt(created.id, {
      id: "u-1",
      role: "user",
      content: [{ type: "text", text: "hello" }],
      timestamp: new Date(),
    })) {
      events.push(event)
    }
    await adapter.closeSession(created.id)
    return {
      protocolVersion: 1,
      sessionId: created.id,
      receivedSystemPromptMode,
      receivedTitle,
      authStatusState: authStatus?.state,
      terminalOutputExitStatus,
      events,
    }
  } finally {
    await adapter.disconnect()
    connection.close()
  }
}
