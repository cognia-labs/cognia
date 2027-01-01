import { isOcrPluginTool } from "@/lib/claude/ocr-tool-gate"
import { registerNodeExecutor } from "../registry"
import { createSkill, getSkill, listSkillsByIds, updateSkill } from "@/lib/db/skills"
import { getSkill as getPluginSkill } from "@/lib/plugin/registries/skill-registry"
import { resolveSkillMarkdown } from "@/lib/skills/markdown-io"
import { countDeliveredSkills } from "@/lib/skills/usage"
import { invokeMcpTool, mcpErrorText } from "@/lib/mcp/invoke"
import { isMcpCallNotSent } from "@/lib/mcp/runtime-gateway"
import { guardWorkflowEgress } from "@/lib/workflow/runtime/egress-guard"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { failedWithOutput, isRecord, nonRetryable } from "../shared/executor-support"

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const err = new Error("Workflow run aborted")
  err.name = "AbortError"
  throw err
}

// ── action.skill.invoke ───────────────────────────────────────────────────
// Renders skills, in the order given, into one markdown body for the prompt of
// a later AI step. It runs nothing itself. A skill that cannot be read fails
// the step: the AI step would otherwise work without the guidance the author
// asked for. `onError: "continue"` still gets the skills that could be read.
registerNodeExecutor({
  kind: "action.skill.invoke",
  typeVersion: 1,
  execute: async (ctx) => {
    const raw = String((ctx.params as { skillIds?: unknown }).skillIds ?? "")
    const ids = [
      ...new Set(
        raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      ),
    ]
    if (ids.length === 0) {
      return { output: { skills: [], markdown: "" } }
    }
    const stored = new Map((await listSkillsByIds(ids)).map((skill) => [skill.id, skill]))
    // A plugin's skill comes from the same reader the chat path uses, so
    // folder, bundle and archive sources resolve too (desktop only) and
    // plugin-root tokens are bound.
    const resolved = await Promise.all(
      ids.map(async (id) => {
        const row = stored.get(id)
        if (row) return { id, name: row.name, markdown: row.content, status: "ready" as const }
        const def = getPluginSkill(id)
        if (!def) return { id, name: id, status: "missing" as const }
        const markdown = await resolveSkillMarkdown(def)
        return markdown?.trim()
          ? { id, name: def.name, markdown, status: "ready" as const }
          : { id, name: def.name, status: "unreadable" as const }
      })
    )
    const ready = resolved.filter((skill) => skill.status === "ready")
    // Best-effort: record usage so the panel can sort by lastUsedAt.
    if (ready.length > 0)
      void countDeliveredSkills(
        { sessionId: ctx.runId, turnId: ctx.stepId },
        ready.map((skill) => skill.id)
      ).catch(() => undefined)
    const output = {
      skills: resolved.map(({ id, name, status }) => ({ id, name, status })),
      markdown: ready.map((skill) => `### ${skill.name}\n\n${skill.markdown}`).join("\n\n"),
    }
    const unavailable = resolved.filter((skill) => skill.status !== "ready")
    if (unavailable.length > 0) {
      throw failedWithOutput(
        `action.skill.invoke: ${unavailable.map((skill) => `${skill.id} (${skill.status})`).join(", ")}`,
        output
      )
    }
    return { output }
  },
})

// ── action.skill.upsert ───────────────────────────────────────────────────
// "upsert" — create when no `skillId`, update otherwise. Allows workflows to
// idempotently keep a skill in sync without branching on existence.
registerNodeExecutor({
  kind: "action.skill.upsert",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      skillId?: string
      name?: string
      content?: string
      description?: string
      tags?: string[]
    }
    if (params.skillId?.trim()) {
      const id = params.skillId.trim()
      const existing = await getSkill(id)
      throwIfAborted(ctx.signal)
      if (!existing) {
        throw nonRetryable(`action.skill.upsert: skill ${id} not found`)
      }
      const patch: Parameters<typeof updateSkill>[1] = {}
      if (params.name !== undefined) patch.name = params.name.trim() || existing.name
      if (params.content !== undefined) patch.content = params.content
      if (params.description !== undefined) patch.description = params.description
      if (params.tags !== undefined) patch.tags = params.tags
      await updateSkill(id, patch)
      return { output: { skillId: id, action: "updated" } }
    }
    if (!params.name?.trim() || params.content === undefined) {
      throw nonRetryable(
        "action.skill.upsert: when 'skillId' is absent, 'name' and 'content' are required"
      )
    }
    throwIfAborted(ctx.signal)
    const skill = await createSkill({
      name: params.name.trim(),
      content: params.content,
      description: params.description,
      tags: params.tags,
    })
    return { output: { skillId: skill.id, action: "created" } }
  },
})

// ── action.memory.store ──────────────────────────────────────────────────
// Long-term memory writes (lib/memory): mirrors /remember's explicit-capture
// path through the shared consolidator with a mandatory PII gate. Not
// retryable (it writes). Recall is `retrieval.search` with the memory domain.
registerNodeExecutor({
  kind: "action.memory.store",
  typeVersion: 1,
  retryable: false,
  execute: async (ctx) => (await import("../actions/memory-store")).runMemoryStore(ctx),
})

// ── action.twin.ingest ────────────────────────────────────────────────────
// Queue a new TwinSource into the ingest pipeline. The job worker picks it
// up asynchronously; this executor returns once the job is queued (not
// once it's finalized). Use `flow.wait` + a job-poll downstream if you need
// to block until the source is fully embedded.
registerNodeExecutor({
  kind: "action.twin.ingest",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      twinId?: string
      title?: string
      format?: "markdown" | "text" | "code" | "chat"
      content?: string
      sourceMode?: "paste" | "fetch"
      url?: string
    }
    const twinId = params.twinId?.trim()
    if (!twinId) throw nonRetryable("action.twin.ingest requires 'twinId'")
    let fetchedHtml = false
    const sourceMode = params.sourceMode ?? "paste"
    let content = params.content ?? ""
    if (sourceMode === "fetch") {
      const url = params.url?.trim()
      if (!url) throw nonRetryable("twin.ingest fetch mode requires 'url'")
      // `proxyFetch`: an author-supplied ingest URL is never on `connect-src`.
      const res = await proxyFetch(url, { signal: ctx.signal })
      if (!res.ok) {
        const err = new Error(`twin.ingest fetch ${url} → ${res.status}`) as Error & {
          retryable?: boolean
        }
        err.retryable = res.status >= 500
        throw err
      }
      fetchedHtml = (res.headers.get("content-type") ?? "").includes("text/html")
      content = await res.text()
    }
    if (!content.trim()) throw nonRetryable("twin.ingest requires non-empty content")
    throwIfAborted(ctx.signal)

    const [
      { deleteTwinSource },
      { listActiveJobsByTwin },
      { registerTwinSource },
      { enqueueIngestJob },
      { textSourceFormat },
    ] = await Promise.all([
      import("@/lib/db/twin-sources"),
      import("@/lib/db/twin-jobs"),
      import("@/lib/twin/ingest/source-registration"),
      import("@/lib/twin/ingest/enqueue"),
      import("@/lib/twin/ingest/stage"),
    ])
    throwIfAborted(ctx.signal)

    const { kind, format } = textSourceFormat(
      content,
      fetchedHtml ? "html" : (params.format ?? "markdown")
    )
    // The same text is one source of a twin, so a step that runs again finds
    // what it registered before instead of adding a copy.
    const { source, created } = await registerTwinSource({
      twinId,
      kind,
      format,
      source: content,
      title:
        params.title?.trim() ||
        (sourceMode === "fetch" && params.url?.trim()) ||
        `Workflow ingest ${ctx.stepId}`,
      bytes: new TextEncoder().encode(content).length,
      redacted: false,
      status: "pending",
    })
    if (ctx.signal.aborted) {
      // Cancellation landed while creating the source: clean it up so no
      // orphan source or queued job survives a confirmed cancel (ADV-05).
      if (created) await deleteTwinSource(source.id).catch(() => undefined)
      throwIfAborted(ctx.signal)
    }
    if (source.status === "parsed") {
      return { output: { twinId, sourceId: source.id, status: "unchanged" } }
    }
    const job =
      (await listActiveJobsByTwin(twinId)).find(
        (active) => active.kind === "ingest" && active.sourceIds.includes(source.id)
      ) ?? (await enqueueIngestJob({ twinId, sourceIds: [source.id] }))
    return { output: { twinId, sourceId: source.id, jobId: job.id, status: "queued" } }
  },
})

// ── action.mcp.invokeTool ─────────────────────────────────────────────────
// Spin up a one-shot MCP client connected to the server identified by
// `serverId`, call the tool, and return its content. Stdio transport uses
// the configured command + args; HTTP / SSE servers use the configured URL.
// `isError` is the tool saying its work failed (MCP tools spec), so the step
// fails with it; the node's `onError` still hands the answer downstream. A
// call that may have reached the server is repeated only when the step has a
// retry of its own (`runtime/step-repeat.ts`).
registerNodeExecutor({
  kind: "action.mcp.invokeTool",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      serverId?: string
      toolName?: string
      args?: Record<string, unknown>
      piiGate?: "block" | "redact"
    }
    const serverId = params.serverId?.trim()
    const toolName = params.toolName?.trim()
    if (!serverId) throw nonRetryable("action.mcp.invokeTool requires 'serverId'")
    if (!toolName) throw nonRetryable("action.mcp.invokeTool requires 'toolName'")
    const args = (params.args && typeof params.args === "object" ? params.args : {}) as Record<
      string,
      unknown
    >

    // Presets are installation templates only. Runtime execution requires a
    // stored Registry row that has crossed the common trust policy.
    const { getMcpServer } = await import("@/lib/db/mcp-servers")
    const server = await getMcpServer(serverId)
    if (!server) throw nonRetryable(`MCP server ${serverId} not found`)
    const guarded = guardWorkflowEgress({
      securityContext: ctx.securityContext,
      sink: server.transport === "stdio" ? "local-tool" : "remote-tool",
      requestedMode: params.piiGate,
      value: args,
    })
    const safeArgs = guarded.value

    const { getPluginEventHooks } = await import("@/lib/plugin")
    const hooks = getPluginEventHooks()

    try {
      hooks.dispatchMCPServerConnect(serverId, server.name)
      hooks.dispatchMCPToolCall(serverId, toolName, safeArgs)
      // Shared invoke seam: correct stdio/sse/http split + static headers +
      // (future) OAuth authProvider. Inject the already-resolved server so we
      // don't re-hit Dexie / the preset registry.
      const result = await invokeMcpTool(
        {
          serverId,
          toolName,
          args: safeArgs,
          signal: ctx.signal,
          scopeId: `run:${ctx.runId}`,
          credentialContext: { executionRunId: `execution:workflow:${ctx.runId}` },
          surface: "workflow",
          clientInfo: { name: "cognia-workflow", version: "1.0.0" },
        },
        { getServer: async () => server }
      )
      hooks.dispatchMCPToolResult(serverId, toolName, {
        isError: result.isError,
        content: result.content,
        structuredContent: result.structuredContent,
      })
      const output = {
        serverId,
        toolName,
        isError: result.isError,
        content: result.content,
        structuredContent: result.structuredContent,
        ...(guarded.redacted ? { piiRedacted: true } : {}),
      }
      if (result.isError) {
        throw Object.assign(
          new Error(`MCP tool ${toolName} failed: ${mcpErrorText(result.content)}`),
          { stepOutput: output }
        )
      }
      return { output }
    } catch (err) {
      // Nothing reached the server, so asking again is safe unless it was refused here.
      if (isMcpCallNotSent(err) && !("retryable" in err)) Object.assign(err, { retryable: true })
      throw err
    } finally {
      hooks.dispatchMCPServerDisconnect(serverId)
    }
  },
})

// ── action.plugin.invoke ──────────────────────────────────────────────────
// Invokes a plugin's agent tool (`ctx.agent.registerTool()` / manifest
// `tools[]`) through the unified `invokePluginTool` seam, the path the chat
// agent uses, so lazy `onTool:` activation and the permission consent gate
// behave identically. A plugin that wants a step of its own registers a node
// (`ctx.workflow.registerNode`). The step's retry policy is the only one that
// repeats the call, and only for a tool whose author declared it `retryable`.
registerNodeExecutor({
  kind: "action.plugin.invoke",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      pluginId?: string
      toolName?: string
      args?: unknown
      piiGate?: "block" | "redact"
    }
    const pluginId = params.pluginId?.trim()
    const toolName = params.toolName?.trim()
    if (!pluginId) throw nonRetryable("action.plugin.invoke requires 'pluginId'")
    if (!toolName) throw nonRetryable("action.plugin.invoke requires 'toolName'")
    if (ctx.securityContext?.piiEgressRequired && isOcrPluginTool({ pluginId, name: toolName })) {
      throw nonRetryable("Protected workflow runs must use the on-device OCR node.")
    }
    const args = Object.hasOwn(params, "args") ? params.args : {}
    if (!isRecord(args)) throw nonRetryable("action.plugin.invoke requires 'args' to be an object")

    const { getPlugin } = await import("@/lib/db/plugins")
    const plugin = await getPlugin(pluginId)
    if (!plugin) throw nonRetryable(`plugin ${pluginId} not found`)
    const { assertWorkflowPluginDependencyLock } =
      await import("@/lib/workflow/runtime/plugin-dependency-lock")
    assertWorkflowPluginDependencyLock(ctx.executionBinding, plugin)
    const permissions = Array.isArray(plugin.manifest.permissions)
      ? plugin.manifest.permissions.filter(
          (permission): permission is string => typeof permission === "string"
        )
      : []
    const hasNetworkEgress =
      permissions.includes("network:fetch") || plugin.manifest.networkAccess !== undefined
    const guarded = guardWorkflowEgress({
      securityContext: ctx.securityContext,
      sink: hasNetworkEgress ? "remote-tool" : "local-tool",
      requestedMode: params.piiGate,
      value: args,
    })

    const { invokePluginTool } = await import("@/lib/plugin/core/invoke-plugin-tool")
    const { findWorkspace } = await import("../files/root")
    const { result } = await invokePluginTool(pluginId, toolName, guarded.value, {
      signal: ctx.signal,
      reason: "workflow:action.plugin.invoke",
      callerRetries: true,
      executionRunId: `execution:workflow:${ctx.runId}`,
      // The run's directory and conversation, not what is on screen when
      // this step runs. No turn of that conversation needs to be running.
      ...(ctx.origin?.sessionId ? { surfaceSessionId: ctx.origin.sessionId } : {}),
      ...(ctx.origin
        ? { workspaceRoot: ctx.origin.workspaceRoot ?? null }
        : ctx.projectId
          ? { workspaceRoot: (await findWorkspace(ctx.projectId))?.folder ?? null }
          : {}),
    })
    return {
      output: {
        pluginId,
        toolName,
        ok: true,
        data: result,
        ...(guarded.redacted ? { piiRedacted: true } : {}),
      },
    }
  },
})
