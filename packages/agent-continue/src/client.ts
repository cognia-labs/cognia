/**
 * Headless CLI protocol adapter for Continue (`cn -p --format json`).
 * Spawns one process per turn, passes prompts via a workspace file to avoid `argv` limits,
 * and persists conversation history under `.cognia/agent-sessions/` for replay across turns.
 */

import type { SessionCreateOptions } from "@cognia/agent-contracts/adapter"
import type {
  AgentDiagnosticRedactor,
  AgentFileHost,
  AgentLaunchEnvironmentResolver,
  AgentOutboundGate,
  AgentProcessHost,
} from "@cognia/agent-contracts/host"
import type {
  AcpPermissionResponse,
  ExternalAgentConfig,
  ExternalAgentEvent,
  ExternalAgentExecutionOptions,
  ExternalAgentMessage,
  ExternalAgentSession,
} from "@cognia/agent-contracts/external-agent"
import { BaseProtocolAdapter } from "@cognia/agent-runtime-kit/base-adapter"
import { promptInputPassesGate } from "@cognia/agent-runtime-kit/prompt-gate"
import {
  composeInstructions,
  turnInstructions,
} from "@cognia/agent-runtime-kit/session-instructions"
import { CONTINUE_EXECUTION_SEMANTICS, CONTINUE_PROTOCOL } from "./manifest"
import { parseContinueOutput } from "./output"

/** Host dependencies injected into `ContinueAdapter` for process spawning, file I/O, and PII gating. */
export interface ContinueClientDeps {
  processHost: AgentProcessHost
  fileHost: AgentFileHost
  outboundGate: AgentOutboundGate
  redactDiagnostic: AgentDiagnosticRedactor
  resolveLaunchEnvironment?: AgentLaunchEnvironmentResolver
}
interface RecordState {
  version: 1
  agentId: string
  cwd: string
  session: ExternalAgentSession
  /** The instructions the conversation runs under. */
  preamble: string
  /** Task context the session was created with, such as a handed-over conversation. */
  context?: string
  history: Array<{ role: "user" | "assistant"; text: string }>
}
interface Turn {
  id: string
  cancelled: boolean
  spawned: boolean
  exited: boolean
  wakeCancel?(): void
}
interface State {
  record: RecordState
  turn?: Turn
}
const ID = /^continue-[0-9a-f-]{36}$/
/**
 * Constant positional instruction paired with `--prompt <file>`.
 *
 * Passing the full prompt, history, and inline file contents in `argv` both
 * triggers OS `E2BIG` limits (~1 MiB on macOS, 128 KiB on Linux, 32 KiB on
 * Windows) and exposes prompt contents to local process listings. Continue CLI
 * loads `--prompt <path>` via `fs.readFileSync`, while requiring a non-empty
 * positional argument in `-p` headless mode (which also keeps `readStdinSync`
 * from blocking on an open stdin pipe).
 */
const CONTINUE_PROMPT_FILE_INSTRUCTION = "Follow the instructions in the prompt file above."

/** Protocol adapter driving Continue CLI in headless JSON mode with Cognia-managed history replay. */
export class ContinueAdapter extends BaseProtocolAdapter {
  readonly protocol = CONTINUE_PROTOCOL
  readonly semantics = CONTINUE_EXECUTION_SEMANTICS
  private states = new Map<string, State>()
  constructor(private readonly deps: ContinueClientDeps) {
    super()
  }
  async connect(config: ExternalAgentConfig): Promise<void> {
    await this.disconnect()
    this._connectionStatus = "connecting"
    try {
      if (
        !this.deps.processHost.available ||
        !this.deps.fileHost.available ||
        config.transport !== "stdio" ||
        !config.process?.command
      )
        throw new Error("Continue requires process and workspace-file host ports")
      validateArgs(config.process.args ?? [])
      if (
        !(await this.deps.processHost.commandExists(config.process.command.split(/[\\/]/).pop()!))
      )
        throw new Error("Continue CLI is not installed")
      this._config = config
      this._capabilities = { streaming: false, mcpTools: false }
      this._connectionStatus = "connected"
    } catch (error) {
      this._connectionStatus = "error"
      throw error
    }
  }
  async disconnect(): Promise<void> {
    await Promise.all([...this.states.keys()].map((id) => this.closeSession(id)))
    this._sessions.clear()
    this._connectionStatus = "disconnected"
  }
  async createSession(options: SessionCreateOptions = {}): Promise<ExternalAgentSession> {
    if (!this.isConnected() || !this._config) throw new Error("Continue is not connected")
    validateOptions(options)
    const cwd = options.cwd ?? this._config.process?.cwd
    if (!cwd || !/^(?:\/|[A-Za-z]:[\\/])/.test(cwd) || cwd.includes("\0"))
      throw new Error("Continue requires an absolute workspace")
    const preamble = composeInstructions(options)
    const context = taskContext(options.context)
    if (!this.deps.outboundGate([preamble, context]))
      throw new Error("Continue instructions blocked by the PII gate")
    const now = new Date(),
      id = `continue-${crypto.randomUUID()}`
    const session: ExternalAgentSession = {
      id,
      agentId: this._config.id,
      status: "active",
      permissionMode: mode(options.permissionMode ?? this._config.defaultPermissionMode),
      createdAt: now,
      lastActivityAt: now,
      metadata: { cwd, historyOwner: "cognia", resume: "history-replay" },
    }
    const record: RecordState = {
      version: 1,
      agentId: session.agentId,
      cwd,
      session,
      preamble,
      ...(context ? { context } : {}),
      history: [],
    }
    await this.persist(record)
    this.states.set(id, { record })
    this._sessions.set(id, session)
    return session
  }
  async resumeSession(
    id: string,
    options: SessionCreateOptions = {}
  ): Promise<ExternalAgentSession> {
    if (!this.isConnected() || !this._config) throw new Error("Continue is not connected")
    validateOptions(options)
    const cwd = options.cwd ?? this._config.process?.cwd
    if (!cwd || !ID.test(id)) throw new Error("Invalid Continue history identity")
    const existing = this.states.get(id)
    if (existing?.turn) throw new Error("Continue session already has a turn in flight")
    const raw: unknown =
      existing?.record ?? JSON.parse(await this.deps.fileHost.readText(statePath(cwd, id), [cwd]))
    if (!isRecord(raw, this._config.id, cwd, id))
      throw new Error("Continue history belongs to another configuration or workspace")
    if (!this.deps.outboundGate([raw.preamble, raw.context, raw.history]))
      throw new Error("Continue history blocked by the PII gate")
    raw.session.createdAt = new Date(raw.session.createdAt)
    raw.session.lastActivityAt = new Date()
    raw.session.status = "active"
    if (options.permissionMode) raw.session.permissionMode = mode(options.permissionMode)
    this.states.set(id, { record: raw })
    this._sessions.set(id, raw.session)
    return raw.session
  }
  async closeSession(id: string): Promise<void> {
    const state = this.states.get(id)
    if (!state) return
    await this.cancel(id)
    state.record.session.status = "closed"
    await this.persist(state.record)
    this.states.delete(id)
    this._sessions.delete(id)
  }
  async respondToPermission(_id: string, _response: AcpPermissionResponse): Promise<void> {
    throw new Error("Continue headless mode has fixed permissions and no per-call approval channel")
  }
  async cancel(id: string): Promise<void> {
    const turn = this.states.get(id)?.turn
    if (!turn) return
    turn.cancelled = true
    turn.wakeCancel?.()
    if (turn.spawned && !turn.exited) await this.deps.processHost.kill(turn.id)
  }
  async *prompt(
    id: string,
    message: ExternalAgentMessage,
    options: ExternalAgentExecutionOptions = {}
  ): AsyncIterable<ExternalAgentEvent> {
    const state = this.states.get(id)
    if (!state || !this._config?.process) throw new Error("Unknown Continue session")
    if (state.turn) throw new Error("Continue session already has a turn in flight")
    validateOptions(options)
    const record = state.record
    // Honor per-turn `options.workingDirectory` for file containment and CLI process
    // cwd without mutating `record.cwd`, which remains the stable session persistence root.
    const effectiveCwd = options.workingDirectory?.trim() || record.cwd
    const permissionMode = mode(options.permissionMode ?? record.session.permissionMode)
    if (this._config.requireApprovalFor?.length || this._config.autoApprovePatterns?.length)
      throw new Error("Continue headless mode cannot enforce per-tool approval rules")
    if (options.context?.files?.length)
      throw new Error("Continue path-only execution context must be supplied as file content")
    // The turn owns the session, and can be cancelled, from its first file read on.
    const turn: Turn = {
      id: `${this._config.id}:${id}:${crypto.randomUUID()}`,
      cancelled: options.signal?.aborted ?? false,
      spawned: false,
      exited: false,
    }
    state.turn = turn
    const abort = () => {
      void this.cancel(id).catch(() => {})
    }
    options.signal?.addEventListener("abort", abort, { once: true })
    const preamble = turnInstructions(record.preamble, options)
    const context = taskContext(options.context)
    let userText: string, prompt: string
    try {
      userText = await this.readUserText(message, options, effectiveCwd)
      prompt = [
        preamble,
        record.context,
        context === record.context ? undefined : context,
        record.history.length
          ? `Prior conversation (context only):\n${JSON.stringify(record.history)}`
          : "",
        `Current request:\n${userText}`,
      ]
        .filter(Boolean)
        .join("\n\n")
      if (prompt.length > 8 * 1024 * 1024)
        throw new Error("Continue conversation exceeded the 8 MiB limit")
      if (
        !promptInputPassesGate(message, this.deps.outboundGate, { options }) ||
        !this.deps.outboundGate(prompt)
      )
        throw new Error("Continue prompt or history blocked by the PII gate")
    } catch (error) {
      options.signal?.removeEventListener("abort", abort)
      state.turn = undefined
      throw error
    }
    const base = () => ({ sessionId: id, timestamp: new Date() }),
      messageId = this.generateMessageId()
    const unlisten: Array<() => void> = []
    let timer: ReturnType<typeof setTimeout> | undefined
    let expired: Error | undefined
    const assertWanted = () => {
      if (turn.cancelled) throw new Error("Continue turn was cancelled")
      if (expired) throw expired
    }
    let resolve!: (code: number) => void, reject!: (error: Error) => void
    const exited = new Promise<number>((yes, no) => {
      resolve = yes
      reject = no
    })
    void exited.catch(() => {})
    turn.wakeCancel = () => resolve(-1)
    let stdout = "",
      stderr = "",
      bytes = 0
    const decoder = new TextDecoder()
    const promptFile = promptFilePath(effectiveCwd, id)
    let promptFileWritten = false
    try {
      assertWanted()
      await this.deps.fileHost.writeText(promptFile, prompt, [effectiveCwd])
      promptFileWritten = true
      unlisten.push(
        await this.deps.processHost.onStdoutRaw((e) => {
          if (e.processId !== turn.id) return
          try {
            const chunk = Uint8Array.from(atob(e.data), (c) => c.charCodeAt(0))
            bytes += chunk.length
            if (bytes > 8 * 1024 * 1024) throw new Error("Continue output exceeded the 8 MiB limit")
            stdout += decoder.decode(chunk, { stream: true })
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        })
      )
      unlisten.push(
        await this.deps.processHost.onStderr((e) => {
          if (e.processId === turn.id)
            stderr = this.deps.redactDiagnostic(stderr + e.data).slice(-4096)
        })
      )
      unlisten.push(
        await this.deps.processHost.onExit((e) => {
          if (e.processId === turn.id) {
            turn.exited = true
            resolve(e.code)
          }
        })
      )
      timer = setTimeout(
        () => {
          expired = new Error("Continue execution timed out")
          reject(expired)
        },
        options.timeout ?? this._config.timeout ?? 300_000
      )
      const launchEnv = this.deps.resolveLaunchEnvironment
        ? await this.deps.resolveLaunchEnvironment(this._config, this._config.process.env ?? {})
        : this._config.process.env
      // Nothing between here and the spawn may wait: a cancel that has returned
      // must not be followed by a process.
      assertWanted()
      const registered = await this.deps.processHost.spawn({
        id: turn.id,
        command: this._config.process.command,
        args: [
          ...(this._config.process.args ?? []),
          "-p",
          "--format",
          "json",
          ...(permissionMode === "plan" ? ["--readonly"] : ["--auto"]),
          ...(options.model ? ["--model", options.model] : []),
          "--prompt",
          promptFile,
          CONTINUE_PROMPT_FILE_INSTRUCTION,
        ],
        env: launchEnv,
        cwd: effectiveCwd,
        framing: "raw",
        sandboxPolicy: this._config.sandboxPolicy,
      })
      if (registered !== turn.id) {
        await this.deps.processHost.kill(registered)
        throw new Error("Continue process identity mismatch")
      }
      turn.spawned = true
      if (turn.cancelled && !turn.exited) await this.deps.processHost.kill(turn.id)
      record.session.status = "executing"
      yield { ...base(), type: "message_start", messageId, role: "assistant" }
      const code = await exited
      stdout += decoder.decode()
      if (turn.cancelled) {
        yield { ...base(), type: "done", success: false, stopReason: "cancelled" }
        return
      }
      if (code !== 0)
        throw new Error(`Continue CLI exited with code ${code}${stderr ? `: ${stderr}` : ""}`)
      const result = parseContinueOutput(stdout)
      record.preamble = preamble
      record.history.push(
        { role: "user", text: userText },
        { role: "assistant", text: result.text }
      )
      await this.persist(record)
      yield {
        ...base(),
        type: "message_delta",
        messageId,
        delta: { type: "text", text: result.text },
      }
      yield { ...base(), type: "message_end", messageId }
      yield { ...base(), type: "done", success: true, stopReason: "end_turn" }
    } catch (error) {
      if (!turn.cancelled)
        yield {
          ...base(),
          type: "error",
          error: this.deps.redactDiagnostic(error instanceof Error ? error.message : String(error)),
        }
      yield {
        ...base(),
        type: "done",
        success: false,
        stopReason: turn.cancelled ? "cancelled" : "refusal",
      }
    } finally {
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener("abort", abort)
      if (turn.spawned && !turn.exited) await this.deps.processHost.kill(turn.id)
      for (const off of unlisten) off()
      if (promptFileWritten) {
        if (typeof this.deps.fileHost.delete === "function") {
          await this.deps.fileHost.delete(promptFile, [effectiveCwd]).catch(() => {})
        } else {
          await this.deps.fileHost.writeText(promptFile, "", [effectiveCwd]).catch(() => {})
        }
      }
      state.turn = undefined
      record.session.status = this.states.has(id) ? "active" : "closed"
      record.session.lastActivityAt = new Date()
    }
  }
  private async readUserText(
    message: ExternalAgentMessage,
    options: ExternalAgentExecutionOptions,
    cwd: string
  ): Promise<string> {
    const read = (absolute: string, content?: string) => {
      if (!this.deps.fileHost.isWithinRoot(absolute, cwd))
        throw new Error("Continue file is outside its workspace")
      return content !== undefined
        ? Promise.resolve(content)
        : this.deps.fileHost.readText(absolute, [cwd])
    }
    const parts: string[] = []
    for (const part of message.content) {
      if (part.type === "text") parts.push(part.text)
      else if (part.type === "file" && part.encoding !== "base64") {
        const absolute =
          part.path.startsWith("/") || /^[A-Za-z]:/.test(part.path)
            ? part.path
            : `${cwd}/${part.path}`
        parts.push(`File context (${part.path}):\n${await read(absolute, part.content)}`)
      } else throw new Error(`Continue headless adapter does not support ${part.type} content`)
    }
    for (const file of options.files ?? []) {
      const absolute = file.path.startsWith("/") ? file.path : `${cwd}/${file.path}`
      parts.push(`File context (${file.path}):\n${await read(absolute, file.content)}`)
    }
    return parts.join("\n\n")
  }
  private persist(record: RecordState): Promise<void> {
    return this.deps.fileHost.writeText(
      statePath(record.cwd, record.session.id),
      JSON.stringify(record),
      [record.cwd]
    )
  }
}
function statePath(cwd: string, id: string): string {
  if (!ID.test(id)) throw new Error("Invalid Continue history identity")
  return `${cwd.replace(/[\\/]$/, "")}/.cognia/agent-sessions/${id}.json`
}
function promptFilePath(cwd: string, id: string): string {
  if (!ID.test(id)) throw new Error("Invalid Continue history identity")
  return `${cwd.replace(/[\\/]$/, "")}/.cognia/agent-sessions/${id}.prompt.md`
}
function mode(value?: string): "plan" | "bypassPermissions" {
  if (!value || value === "default" || value === "plan") return "plan"
  if (value === "bypassPermissions") return value
  throw new Error(`Continue headless adapter cannot enforce permission mode ${value}`)
}
function validateOptions(value: SessionCreateOptions | ExternalAgentExecutionOptions): void {
  const o = value as SessionCreateOptions & ExternalAgentExecutionOptions
  const servers = o.context?.custom?.mcpServers
  if (o.mcpServers?.length || (Array.isArray(servers) && servers.length))
    throw new Error("Continue headless adapter does not support host MCP injection")
  if (o.additionalDirectories?.length || o.allowedTools !== undefined)
    throw new Error(
      "Continue headless adapter cannot enforce extra workspaces or per-tool allowlists"
    )
  if (o.reasoningEffort) throw new Error("Continue CLI reasoning controls are not supported")
  if (o.permissionMode) mode(o.permissionMode)
}
function validateArgs(args: string[]): void {
  const allowed = new Set(["--config", "--org", "--rule", "--model", "--agent"])
  for (let i = 0; i < args.length; i += 2)
    if (!allowed.has(args[i]) || !args[i + 1] || args[i + 1].startsWith("-"))
      throw new Error(`Unsupported Continue launch argument: ${args[i]}`)
}
/** Host routing data: paths, servers and trace ids that mean nothing to the model. */
const ROUTING_KEYS = new Set([
  "cwd",
  "workingDirectory",
  "additionalDirectories",
  "mcpServers",
  "chatSessionId",
  "sessionId",
  "turnId",
  "traceId",
  "spanId",
  "parentSpanId",
])
function taskContext(context: object | undefined): string | undefined {
  if (!context) return undefined
  const semantic = (value: object) =>
    Object.fromEntries(
      Object.entries(value).filter(([key, entry]) => !ROUTING_KEYS.has(key) && entry !== undefined)
    )
  const { custom, ...rest } = semantic(context)
  const kept = custom && typeof custom === "object" ? semantic(custom) : {}
  const payload = { ...rest, ...(Object.keys(kept).length ? { custom: kept } : {}) }
  return Object.keys(payload).length ? JSON.stringify(payload) : undefined
}
function isRecord(value: unknown, agentId: string, cwd: string, id: string): value is RecordState {
  if (!value || typeof value !== "object") return false
  const r = value as RecordState
  return (
    r.version === 1 &&
    r.agentId === agentId &&
    r.cwd === cwd &&
    r.session?.id === id &&
    r.session.agentId === agentId &&
    typeof r.preamble === "string" &&
    Array.isArray(r.history) &&
    r.history.every(
      (h) => h && ["user", "assistant"].includes(h.role) && typeof h.text === "string"
    )
  )
}
