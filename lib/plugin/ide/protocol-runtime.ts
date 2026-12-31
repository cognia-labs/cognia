import type { CodeServerProxyArtifact } from "@/lib/codeserver/client"
import { codeServerClient } from "@/lib/codeserver/client"
import { ensureEditorLspRuntime } from "@/lib/lsp/ensure-editor-lsp-runtime"
import {
  getSystemLspClient,
  invokeActiveLspHost,
  LSP_TAURI_CHANNEL_ID,
  type TauriLspClientAdapter,
  type LspDetectResultEntry,
} from "@/lib/plugin/lsp/lsp-client-adapter-tauri"
import { onLspHostCrash } from "@/lib/plugin/lsp/lsp-host-recovery"
import { registerMethod } from "@/lib/plugin/vscode-shim/rpc-dispatcher"
import { parseInvokeError } from "@/lib/tauri/command-error"
import { useSettingsStore } from "@/stores/settings"
import type {
  PluginIdeExecutableResource,
  PluginIdeProtocolServer,
} from "@cognia/plugin-contract/types/plugin/plugin-ide"

export type ManagedProtocolFamily = "lsp" | "dap" | "mcp"

export interface ManagedProtocolStart {
  root: string
  generation: number
  pluginId: string
  pluginVersion: string
  manifestHash: string
  consumerId?: string
  family: ManagedProtocolFamily
  server: PluginIdeProtocolServer
  executable: PluginIdeExecutableResource
}

export interface ManagedProtocolRequest {
  root: string
  generation: number
  pluginId: string
  family: ManagedProtocolFamily
  protocolId: string
  consumerId?: string
  method: string
  payload: unknown
  invocationId: string
}

interface LspAdapter {
  start(
    input: Parameters<TauriLspClientAdapter["start"]>[0]
  ): Promise<{ capabilities?: unknown } | void>
  stop(ownerId: string, serverId: string): Promise<void>
  request(input: Parameters<TauriLspClientAdapter["request"]>[0]): Promise<unknown>
  didOpen(input: Parameters<TauriLspClientAdapter["didOpen"]>[0]): Promise<void>
  didChange(input: Parameters<TauriLspClientAdapter["didChange"]>[0]): Promise<void>
  didClose(input: Parameters<TauriLspClientAdapter["didClose"]>[0]): Promise<void>
  serverResponse(input: Parameters<TauriLspClientAdapter["serverResponse"]>[0]): Promise<boolean>
  clientNotification(
    input: Parameters<TauriLspClientAdapter["clientNotification"]>[0]
  ): Promise<boolean>
  detect(input: Parameters<TauriLspClientAdapter["detect"]>[0]): Promise<LspDetectResultEntry[]>
}

export interface ManagedProtocolRuntimeDependencies {
  listProxies(): Promise<CodeServerProxyArtifact[]>
  ensureHost(): Promise<void>
  createLspAdapter(): LspAdapter
  notify(
    root: string,
    generation: number,
    params: {
      pluginId: string
      providerId: string
      consumerId?: string
      event: string
      payload?: unknown
    }
  ): Promise<void>
  invokeHost(method: string, payload: unknown): Promise<unknown>
  onHostMessage(listener: (method: string, params: unknown) => void): () => void
  /** The process that runs every session is gone, and so are the sessions. */
  onHostCrash(listener: () => void): () => void
  readSetting(path: string): unknown
}

interface SessionConnection {
  /** Names the process behind a DAP or MCP session; its end carries the same name. */
  processGeneration?: string
  endpoint?: string
  headers?: Record<string, string>
  capabilities?: unknown
}

interface Session {
  family: ManagedProtocolFamily
  ownerId: string
  serverId: string
  root: string
  generation: number
  pluginId: string
  consumerId?: string
  /**
   * What the start returned, handed to every later start of the same session:
   * an extension host that reconnects registers its features from the LSP
   * capabilities and dials the MCP endpoint again.
   */
  connection?: SessionConnection
  /**
   * Its end was asked for, so nothing uses it any more. It stays registered
   * until the Host has confirmed, so that a stop that failed can be repeated.
   */
  stopRequested?: boolean
  stopping?: Promise<void>
}

type StartedSession = { sessionId: string; connection?: SessionConnection }

export class ManagedProtocolRuntime {
  private readonly sessions = new Map<string, Session>()
  private readonly starts = new Map<string, Promise<StartedSession>>()
  /**
   * Processes that ended while the Host's answer to their start was still on
   * its way: the answer and the notification take different paths.
   */
  private readonly endedWhileStarting = new Map<string, Set<string>>()
  private readonly lsp: LspAdapter
  private removeHostListeners: Array<() => void>

  constructor(
    private readonly dependencies: ManagedProtocolRuntimeDependencies = defaultDependencies()
  ) {
    this.lsp = dependencies.createLspAdapter()
    this.removeHostListeners = [
      dependencies.onHostMessage((method, params) => this.onHostMessage(method, params)),
      dependencies.onHostCrash(() => this.onHostCrash()),
    ]
  }

  start(input: ManagedProtocolStart): Promise<StartedSession> {
    const sessionId = sessionKey(input)
    const running = this.starts.get(sessionId)
    if (running) return running
    const start = this.startSession(sessionId, input).finally(() => this.starts.delete(sessionId))
    this.starts.set(sessionId, start)
    return start
  }

  private async startSession(
    sessionId: string,
    input: ManagedProtocolStart
  ): Promise<StartedSession> {
    await this.dependencies.ensureHost()
    const command = await this.resolveExecutable(input)
    const ownerId = `managed-pro:${input.pluginId}:${input.root}${input.consumerId ? `:${input.consumerId}` : ""}`
    await this.stopOlderGenerations(input.root, input.pluginId, input.generation)
    const running = this.sessions.get(sessionId)
    if (running && !running.stopRequested) {
      return { sessionId, ...(running.connection ? { connection: running.connection } : {}) }
    }
    let connection: SessionConnection | undefined
    if (input.family === "lsp") {
      const lspStart = await this.lsp.start({
        ownerId,
        serverId: input.server.id,
        config: {
          id: input.server.id,
          name: input.server.id,
          languages: [...(input.server.languages ?? [])],
          command,
          args: [...(input.executable.args ?? [])],
          env: {},
          transport: input.server.transport as "stdio" | "socket",
          endpoint: input.server.endpoint,
          initializationOptions: input.server.initializationOptions as
            Record<string, unknown> | undefined,
          startupTimeout: input.executable.timeoutMs,
          memoryLimitMb: input.executable.memoryLimitMb,
        },
        workspaceFolders: [{ uri: pathToFileUri(input.root), name: workspaceName(input.root) }],
        onDiagnostics: (uri, markers) => {
          void this.dependencies.notify(input.root, input.generation, {
            pluginId: input.pluginId,
            providerId: input.server.id,
            consumerId: input.consumerId,
            event: "diagnostics",
            payload: { uri, diagnostics: markers },
          })
        },
        onServerRequest: (event) => {
          void this.dependencies.notify(input.root, input.generation, {
            pluginId: input.pluginId,
            providerId: input.server.id,
            consumerId: input.consumerId,
            event: "serverRequest",
            payload: event,
          })
        },
        onServerNotification: (event) => {
          void this.dependencies.notify(input.root, input.generation, {
            pluginId: input.pluginId,
            providerId: input.server.id,
            consumerId: input.consumerId,
            event: "serverNotification",
            payload: event,
          })
        },
      })
      if (lspStart && lspStart.capabilities !== undefined) {
        connection = { capabilities: lspStart.capabilities }
      }
    } else {
      connection = await this.startProcess({
        ownerId,
        serverId: input.server.id,
        family: input.family,
        command,
        args: [...(input.executable.args ?? [])],
        cwd: input.root,
        env: {},
        allowedEnvironment: [...(input.executable.allowedEnvironment ?? [])],
        transport: input.server.transport,
        endpoint: input.server.endpoint,
        startupTimeoutMs: input.executable.timeoutMs,
        memoryLimitMb: input.executable.memoryLimitMb,
      })
    }
    const sessionConnection: SessionConnection | undefined = connection
      ? {
          ...(connection.processGeneration
            ? { processGeneration: connection.processGeneration }
            : {}),
          endpoint: connection.endpoint,
          headers: connection.headers,
          capabilities: connection.capabilities,
        }
      : undefined
    this.sessions.set(sessionId, {
      family: input.family,
      ownerId,
      serverId: input.server.id,
      root: input.root,
      generation: input.generation,
      pluginId: input.pluginId,
      consumerId: input.consumerId,
      connection: sessionConnection,
    })
    return { sessionId, ...(sessionConnection ? { connection: sessionConnection } : {}) }
  }

  private async startProcess(input: {
    ownerId: string
    serverId: string
    [option: string]: unknown
  }): Promise<SessionConnection | undefined> {
    const key = processKey(input)
    const ended = new Set<string>()
    this.endedWhileStarting.set(key, ended)
    try {
      const connection = (await this.dependencies.invokeHost("protocol:start", input)) as
        SessionConnection | undefined
      if (connection?.processGeneration && ended.has(connection.processGeneration)) {
        throw protocolError("IDE_PROTOCOL_PROCESS_EXITED", input.serverId)
      }
      return connection
    } finally {
      if (this.endedWhileStarting.get(key) === ended) this.endedWhileStarting.delete(key)
    }
  }

  /** The session that can be used now. */
  private runningSession(input: {
    root: string
    generation: number
    pluginId: string
    protocolId: string
    consumerId?: string
  }): Session | undefined {
    const session = this.sessions.get(sessionKey({ ...input, server: { id: input.protocolId } }))
    return session?.stopRequested ? undefined : session
  }

  async request(input: ManagedProtocolRequest): Promise<unknown> {
    const session = this.runningSession(input)
    if (!session || session.family !== input.family) {
      throw protocolError("IDE_PROTOCOL_SESSION_NOT_RUNNING", input.protocolId)
    }
    if (
      input.family === "lsp" &&
      (input.method === "$/cognia/authorizeServerRequest" ||
        input.method === "$/cognia/serverResponse" ||
        input.method === "$/cognia/clientNotification")
    ) {
      const payload = input.payload as {
        requestId?: unknown
        result?: unknown
        error?: { code: number; message: string; data?: unknown }
      }
      if (input.method !== "$/cognia/clientNotification" && typeof payload.requestId !== "string") {
        throw protocolError("IDE_LSP_SERVER_REQUEST_ID_REQUIRED", input.protocolId)
      }
      if (input.method === "$/cognia/authorizeServerRequest") {
        return { authorized: true }
      }
      if (input.method === "$/cognia/clientNotification") {
        const notification = input.payload as {
          requestId?: unknown
          method?: unknown
          payload?: unknown
        }
        if (typeof notification.method !== "string") {
          throw protocolError("IDE_LSP_CLIENT_NOTIFICATION_METHOD_REQUIRED", input.protocolId)
        }
        return {
          accepted: await this.lsp.clientNotification({
            ownerId: session.ownerId,
            serverId: session.serverId,
            method: notification.method,
            payload: notification.payload,
          }),
        }
      }
      if (typeof payload.requestId !== "string") {
        throw protocolError("IDE_LSP_SERVER_REQUEST_ID_REQUIRED", input.protocolId)
      }
      return {
        accepted: await this.lsp.serverResponse({
          ownerId: session.ownerId,
          serverId: session.serverId,
          requestId: payload.requestId,
          result: payload.result,
          error: payload.error,
        }),
      }
    }
    if (input.family !== "lsp") {
      return this.dependencies.invokeHost("protocol:request", {
        ownerId: session.ownerId,
        serverId: session.serverId,
        message: input.payload,
        requestId: input.invocationId,
      })
    }
    return this.lsp.request({
      ownerId: session.ownerId,
      serverId: session.serverId,
      method: input.method,
      payload: input.payload,
      requestId: input.invocationId,
    })
  }

  async cancel(input: {
    root: string
    generation: number
    pluginId: string
    protocolId: string
    consumerId?: string
    invocationId: string
  }): Promise<boolean> {
    const session = this.runningSession(input)
    if (!session) return false
    const result = (await this.dependencies.invokeHost(
      session.family === "lsp" ? "lsp:cancel" : "protocol:cancel",
      {
        ownerId: session.ownerId,
        serverId: session.serverId,
        requestId: input.invocationId,
      }
    )) as { cancelled?: unknown }
    return result.cancelled === true
  }

  async document(
    input: Omit<ManagedProtocolRequest, "method" | "payload" | "invocationId"> & {
      operation: "open" | "change" | "close"
      uri: string
      languageId?: string
      text?: string
    }
  ): Promise<void> {
    const session = this.runningSession(input)
    if (!session || session.family !== "lsp") {
      throw protocolError("IDE_PROTOCOL_SESSION_NOT_RUNNING", input.protocolId)
    }
    const base = {
      ownerId: session.ownerId,
      serverId: session.serverId,
      uri: input.uri,
    }
    if (input.operation === "close") {
      await this.lsp.didClose(base)
    } else if (input.operation === "open") {
      if (typeof input.text !== "string" || typeof input.languageId !== "string") {
        throw protocolError("IDE_LSP_DOCUMENT_INVALID", input.uri)
      }
      await this.lsp.didOpen({ ...base, languageId: input.languageId, text: input.text })
    } else {
      if (typeof input.text !== "string") {
        throw protocolError("IDE_LSP_DOCUMENT_INVALID", input.uri)
      }
      await this.lsp.didChange({ ...base, text: input.text })
    }
  }

  async stop(input: {
    root: string
    generation: number
    pluginId: string
    protocolId: string
    consumerId?: string
  }): Promise<void> {
    const key = sessionKey({
      root: input.root,
      generation: input.generation,
      pluginId: input.pluginId,
      server: { id: input.protocolId },
      consumerId: input.consumerId,
    })
    const session = this.sessions.get(key)
    if (session) await this.stopSession(key, session)
  }

  private stopSession(key: string, session: Session): Promise<void> {
    session.stopRequested = true
    session.stopping ??= this.stopOnHost(session).then(
      () => {
        if (this.sessions.get(key) === session) this.sessions.delete(key)
      },
      (error: unknown) => {
        session.stopping = undefined
        throw error
      }
    )
    return session.stopping
  }

  private async stopOnHost(session: Session): Promise<void> {
    // The Host knows a process by its owner and server only. When it answered a
    // newer session with the process that still ran, that session owns it now.
    const takenOver = [...this.sessions.values()].some(
      (entry) =>
        entry !== session && !entry.stopRequested && processKey(entry) === processKey(session)
    )
    if (takenOver) return
    // The one that is starting may be answered with this very process.
    if (this.endedWhileStarting.has(processKey(session))) {
      throw protocolError("IDE_PROTOCOL_START_IN_PROGRESS", session.serverId)
    }
    if (session.family === "lsp") {
      await this.lsp.stop(session.ownerId, session.serverId)
      return
    }
    try {
      await this.dependencies.invokeHost("protocol:stop", {
        ownerId: session.ownerId,
        serverId: session.serverId,
      })
    } catch (error) {
      // Its host is not running, so neither is the process.
      if (parseInvokeError(error).code !== "not_loaded") throw error
    }
  }

  async dispose(): Promise<void> {
    await Promise.allSettled(
      [...this.sessions].map(([key, session]) => this.stopSession(key, session))
    )
    for (const remove of this.removeHostListeners) remove()
    this.removeHostListeners = []
  }

  private async resolveExecutable(input: ManagedProtocolStart): Promise<string> {
    const source = input.executable.source
    if (source.kind === "plugin-resource") {
      const artifacts = await this.dependencies.listProxies()
      const artifact = artifacts.find(
        (entry) =>
          entry.pluginId === input.pluginId &&
          entry.pluginVersion === input.pluginVersion &&
          entry.manifestHash === input.manifestHash &&
          entry.platformVersion === "1.0.0"
      )
      const executable = artifact?.executables.find(
        (entry) => entry.id === input.executable.id && entry.sha256 === source.sha256
      )
      if (!executable) {
        throw protocolError("IDE_EXECUTABLE_ARTIFACT_NOT_VERIFIED", input.executable.id)
      }
      return executable.path
    }
    if (source.kind === "registered-tool") {
      const [detected] = await this.lsp.detect({
        servers: [{ serverId: input.server.id, command: source.tool }],
        projectRoot: input.root,
      })
      if (!detected?.resolvedPath) {
        throw protocolError("IDE_REGISTERED_TOOL_NOT_FOUND", source.tool)
      }
      return detected.resolvedPath
    }
    const selected = this.dependencies.readSetting(source.setting)
    if (typeof selected !== "string" || !selected.startsWith("/")) {
      throw protocolError("IDE_USER_EXECUTABLE_NOT_SELECTED", source.setting)
    }
    return selected
  }

  private async stopOlderGenerations(
    root: string,
    pluginId: string,
    generation: number
  ): Promise<void> {
    const prefix = `${root}\0${pluginId}\0`
    // One that cannot be stopped does not hold up the new generation: whoever
    // asked for its stop asks again.
    await Promise.allSettled(
      [...this.sessions]
        .filter(([key]) => key.startsWith(prefix) && !key.startsWith(`${prefix}${generation}\0`))
        .map(([key, session]) => this.stopSession(key, session))
    )
  }

  private onHostMessage(method: string, params: unknown): void {
    if (!["protocol:message", "protocol:state"].includes(method)) return
    const value = params as {
      ownerId?: unknown
      serverId?: unknown
      state?: unknown
      processGeneration?: string
    }
    if (typeof value.ownerId !== "string" || typeof value.serverId !== "string") return
    const process = processKey({ ownerId: value.ownerId, serverId: value.serverId })
    const ended = method === "protocol:state" && value.state === "stopped"
    if (ended && value.processGeneration) {
      this.endedWhileStarting.get(process)?.add(value.processGeneration)
    }
    const entry = [...this.sessions].find(
      ([, session]) => !session.stopRequested && processKey(session) === process
    )
    if (!entry) return
    const [key, session] = entry
    if (ended) {
      // The late end of an earlier process says nothing about this one.
      if (value.processGeneration !== session.connection?.processGeneration) return
      this.sessions.delete(key)
    }
    this.forward(session, method === "protocol:message" ? "message" : "state", params)
  }

  private onHostCrash(): void {
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    for (const session of sessions) {
      if (session.stopRequested) continue
      this.forward(session, "state", {
        ownerId: session.ownerId,
        serverId: session.serverId,
        family: session.family,
        processGeneration: session.connection?.processGeneration,
        state: "stopped",
        error: "IDE_PROTOCOL_HOST_EXITED",
      })
    }
  }

  private forward(session: Session, event: "message" | "state", payload: unknown): void {
    void this.dependencies.notify(session.root, session.generation, {
      pluginId: session.pluginId,
      providerId: session.serverId,
      consumerId: session.consumerId,
      event,
      payload,
    })
  }
}

function defaultDependencies(): ManagedProtocolRuntimeDependencies {
  return {
    listProxies: () => codeServerClient.listProxies(),
    ensureHost: () => ensureEditorLspRuntime(),
    createLspAdapter: getSystemLspClient,
    notify: (root, generation, params) => codeServerClient.notifyBroker(root, generation, params),
    invokeHost: invokeManagedProtocolHost,
    onHostMessage: (listener) => {
      const removeMessage = registerMethod("protocol:message", (params) =>
        listener("protocol:message", params)
      )
      const removeState = registerMethod("protocol:state", (params) =>
        listener("protocol:state", params)
      )
      return () => {
        removeState()
        removeMessage()
      }
    },
    onHostCrash: onLspHostCrash,
    readSetting: (path) => readDotted(useSettingsStore.getState().settings, path),
  }
}

async function invokeManagedProtocolHost(method: string, payload: unknown): Promise<unknown> {
  return invokeActiveLspHost(LSP_TAURI_CHANNEL_ID, method, payload)
}

function sessionKey(input: {
  root: string
  generation: number
  pluginId: string
  server: Pick<PluginIdeProtocolServer, "id">
  consumerId?: string
}): string {
  return `${input.root}\0${input.pluginId}\0${input.generation}\0${input.server.id}\0${input.consumerId ?? "shared"}`
}

function processKey(process: { ownerId: string; serverId: string }): string {
  return `${process.ownerId}\0${process.serverId}`
}

function readDotted(value: unknown, path: string): unknown {
  let cursor = value
  for (const segment of path.split(".")) {
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

function pathToFileUri(path: string): string {
  return `file://${path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`
}

function workspaceName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? "workspace"
}

function protocolError(code: string, detail?: string): Error {
  const error = new Error(detail ? `${code}: ${detail}` : code) as Error & { code: string }
  error.code = code
  return error
}
