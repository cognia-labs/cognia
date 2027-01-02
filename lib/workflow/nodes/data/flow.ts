import { evaluateWorkflowScript } from "../shared/script-runtime"
import { registerNodeExecutor } from "../registry"
import { assertPersonalSink } from "@/lib/execution/personal-sink"
import { respondToWebhook } from "@/lib/workflow/runtime/tauri-bridge"
import {
  evaluateConditionGroup,
  type ResolvedConditionGroup,
} from "@/lib/workflow/runtime/conditions"
import { guardWorkflowEgress } from "@/lib/workflow/runtime/egress-guard"
import { repeatsHttpEffect, stepOperationId } from "@/lib/workflow/runtime/step-repeat"
import {
  fetchWithHttpCredential,
  requireHttpCredential,
} from "@/lib/workflow/credentials/authenticated-fetch"
import {
  httpSecretForms,
  maskSecrets,
  type HttpStepAuth,
} from "@/lib/workflow/credentials/http-auth"
import { validateAgainstJsonSchema } from "../ai/schema-validate"
import {
  MAX_SUBWORKFLOW_DEPTH,
  aggregateArray,
  firstUpstream,
  stepInputs,
  isTruthy,
  nonRetryable,
  resolveAggregateInput,
} from "../shared/executor-support"
import type { AggregateParams } from "../shared/executor-support"
import { evalItemExpression } from "../shared/item-expressions"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowWaitpoint } from "@cognia/plugin-contract/types/workflow/waitpoint"

// ── flow.set ──────────────────────────────────────────────────────────────
registerNodeExecutor({
  kind: "flow.set",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { variable?: string; value?: unknown }
    const variable = typeof params.variable === "string" ? params.variable.trim() : ""
    if (!variable) {
      throw new Error("flow.set requires a non-empty 'variable' name")
    }
    return {
      output: { variable, value: params.value },
      logs: [
        {
          level: "debug",
          message: `Set ${variable}`,
          payload: { value: params.value },
        },
      ],
    }
  },
})

// ── flow.branch ───────────────────────────────────────────────────────────
// Structured condition language (types/workflow/conditions.ts). Operands are
// authored as expression strings but arrive resolved (resolveDeep runs over
// `params` before execution), so the executor hands the resolved group to the
// pure evaluator. Decisions are the FIXED handle ids "true" / "false" —
// matching `outputHandlesFor` — never user-editable labels.
registerNodeExecutor({
  kind: "flow.branch",
  typeVersion: 2,
  execute: async (ctx) => {
    const params = ctx.params as { conditions?: ResolvedConditionGroup }
    const group = params.conditions
    // No conditions configured → "false" branch: an unset condition means "no".
    const passed =
      !!group && Array.isArray(group.conditions) && group.conditions.length > 0
        ? evaluateConditionGroup(group)
        : false
    const decision = passed ? "true" : "false"
    return {
      output: { decision, conditionCount: group?.conditions?.length ?? 0 },
      decision,
    }
  },
})

// ── data.transform ────────────────────────────────────────────────────────
registerNodeExecutor({
  kind: "data.transform",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { operation?: string; expression?: string }
    const operation = params.operation ?? "map"
    // The first upstream output becomes the input. If there are multiple
    // upstreams, callers should add a flow.join first.
    const input = firstUpstream(ctx)
    if (input === undefined) {
      return { output: undefined }
    }
    const arr = Array.isArray(input) ? input : []
    if (!Array.isArray(input)) {
      // Pass through non-array inputs unchanged for any operation that's
      // a no-op on a scalar.
      return { output: input }
    }
    const expr = params.expression?.trim() ?? ""
    switch (operation) {
      case "map":
        return {
          output: arr.map((item) => evalItemExpression(expr, item, ctx) ?? item),
        }
      case "filter":
        return {
          output: arr.filter((item) => isTruthy(evalItemExpression(expr, item, ctx))),
        }
      case "sort":
        return {
          output: [...arr].sort((a, b) => {
            const ka = String(evalItemExpression(expr, a, ctx) ?? "")
            const kb = String(evalItemExpression(expr, b, ctx) ?? "")
            return ka.localeCompare(kb)
          }),
        }
      case "flatten":
        return { output: arr.flat() }
      case "reduce":
        // Back-compat sum: delegates to the shared aggregator (numeric/sum over
        // the item expression). For richer folds (collect / group-by / dedupe /
        // merge / custom reducer) use the dedicated `data.aggregate` node.
        return {
          output: await aggregateArray(
            arr,
            { operation: "numeric", numericOp: "sum", numericField: expr || undefined },
            ctx
          ),
        }
      default:
        throw new Error(`Unsupported transform operation: ${operation}`)
    }
  },
})

// ── data.aggregate ─────────────────────────────────────────────────────────
// Real reduce/aggregate (D6③): collect / concat / merge-objects / group-by /
// dedupe / numeric (sum·avg·min·max·count) / custom (reducer expression with
// acc·item·index). Input is a single array upstream, a single scalar
// (wrapped), or — on a fan-in — the set of all upstream outputs. The Dify
// Variable Aggregator / n8n Aggregate+Merge analogue, but expression-driven.
registerNodeExecutor({
  kind: "data.aggregate",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as AggregateParams
    const arr = resolveAggregateInput(ctx)
    return { output: await aggregateArray(arr, params, ctx) }
  },
})

// ── flow.switch ───────────────────────────────────────────────────────────
// Ordered cases, each holding a structured condition group. The FIRST case
// whose group passes wins; otherwise the "default" handle. Decisions are
// stable case ids (not display labels) so renaming a case never re-routes.
registerNodeExecutor({
  kind: "flow.switch",
  typeVersion: 2,
  execute: async (ctx) => {
    const params = ctx.params as {
      cases?: Array<{ id?: string; label?: string; when?: ResolvedConditionGroup }>
    }
    const cases = Array.isArray(params.cases) ? params.cases : []
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]
      const group = c.when
      if (!group || !Array.isArray(group.conditions)) continue
      if (evaluateConditionGroup(group)) {
        const decision = typeof c.id === "string" && c.id.trim() ? c.id : `case-${i}`
        return {
          output: { decision, matchedLabel: c.label, matchedIndex: i },
          decision,
        }
      }
    }
    return { output: { decision: "default", matchedIndex: null }, decision: "default" }
  },
})

// ── flow.break / flow.continue ────────────────────────────────────────────
// Loop-body jump markers (schemaVersion 2). Pure sentinels: the subgraph
// runner inspects `__loopSignal` on the output and stops the INNERMOST
// loop (break) or ends the current iteration (continue). Outside a loop
// body the validator rejects them at definition time, so the sentinel
// never leaks into a top-level run.
registerNodeExecutor({
  kind: "flow.break",
  typeVersion: 1,
  execute: async () => ({ output: { __loopSignal: "break" } }),
})

registerNodeExecutor({
  kind: "flow.continue",
  typeVersion: 1,
  execute: async () => ({ output: { __loopSignal: "continue" } }),
})

// ── flow.split ────────────────────────────────────────────────────────────
// Pure passthrough — the orchestrator inspects the graph to fan out, so
// this executor just forwards its upstream so downstream branches can
// reference it. Behavior matches "default" execution.
registerNodeExecutor({
  kind: "flow.split",
  typeVersion: 1,
  execute: async (ctx) => ({ output: { fanOutAt: ctx.runId, upstream: stepInputs(ctx) } }),
})

// ── flow.join ─────────────────────────────────────────────────────────────
// Collects upstream outputs into a single payload. The runtime already gathers
// what arrived over the join's own connections; this executor just freezes it
// with the configured `joinPolicy` so downstream nodes can branch on
// "did all parents succeed?".
registerNodeExecutor({
  kind: "flow.join",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      joinPolicy?: "all" | "any" | "race"
      /** Optional gather→reduce in one step (D6③). Omit to just gather. */
      aggregate?: AggregateParams
    }
    const joinPolicy = params.joinPolicy ?? "all"
    const gathered = stepInputs(ctx)
    const upstreamCount = Object.keys(gathered).length
    const base = {
      joinPolicy,
      gathered,
      upstreamCount,
    }
    if (params.aggregate?.operation) {
      // Reduce the gathered upstream outputs (the set of branch results).
      const aggregated = await aggregateArray(Object.values(gathered), params.aggregate, ctx)
      return { output: { ...base, aggregated } }
    }
    return { output: base }
  },
})

// ── flow.wait ─────────────────────────────────────────────────────────────
/**
 * Wait on a durable row until it is decided or its deadline passes. The row is
 * created once per step (and loop item): a run that resumes finds the deadline
 * it had, so it waits for what is left instead of starting over.
 */
async function waitDurably(
  ctx: StepExecutionContext,
  wait: Pick<WorkflowWaitpoint, "kind" | "key" | "correlationId"> & {
    timeoutMs?: number
    pollIntervalMs?: number
  }
): Promise<WorkflowWaitpoint> {
  const [{ createWorkflowWaitpoint }, { waitForWorkflowWaitpoint }, { getWorkflowRun }] =
    await Promise.all([
      import("@/lib/db/workflow-waitpoints"),
      import("@/lib/workflow/runtime/waitpoint-repository"),
      import("@/lib/db/workflows"),
    ])
  const run = await getWorkflowRun(ctx.runId)
  const createdAt = Date.now()
  const waitpoint = await createWorkflowWaitpoint({
    id: `wpe_${ctx.runId}_${ctx.stepKey ?? ctx.stepId}`,
    kind: wait.kind,
    status: "pending",
    runId: ctx.runId,
    workflowId: ctx.workflowId,
    stepId: ctx.stepId,
    key: wait.key,
    ...(wait.correlationId ? { correlationId: wait.correlationId } : {}),
    createdAt,
    notBefore: run?.startedAt ?? ctx.trigger.originAt ?? createdAt,
    ...(wait.timeoutMs !== undefined ? { expiresAt: createdAt + wait.timeoutMs } : {}),
    updatedAt: createdAt,
  })
  if (waitpoint.status !== "pending") return waitpoint
  return waitForWorkflowWaitpoint(waitpoint.id, {
    signal: ctx.signal,
    cancelOnAbort: true,
    ...(wait.pollIntervalMs !== undefined ? { pollIntervalMs: wait.pollIntervalMs } : {}),
  })
}

registerNodeExecutor({
  kind: "flow.wait",
  typeVersion: 1,
  // Waits may legitimately outlast the workflow's step timeout budget; the
  // run's own time limit and the node's `timeoutMs` bound them.
  timeoutMs: 0,
  execute: async (ctx) => {
    const params = ctx.params as {
      mode?: string
      durationMs?: number
      eventKey?: string
      correlationId?: string
      timeoutMs?: number
    }
    if ((params.mode ?? "duration") === "duration") {
      const ms = Math.max(0, Number(params.durationMs ?? 0))
      if (ms > 0) {
        const ended = await waitDurably(ctx, {
          kind: "timer",
          key: `timer:${ctx.runId}:${ctx.stepKey ?? ctx.stepId}`,
          timeoutMs: ms,
          // Only its deadline ends it, and that has a timer of its own.
          pollIntervalMs: 30_000,
        })
        if (ended.status !== "timed_out") throw new Error("Workflow run aborted")
      }
      return { output: { waitedMs: ms } }
    }

    // Event mode uses the durable waitpoint store. Event sources persist
    // first and matching consumes once, so emitter/subscriber races and
    // renderer restarts cannot lose the event.
    const key =
      typeof params.eventKey === "string" && params.eventKey.trim()
        ? params.eventKey.trim()
        : `${ctx.runId}:${ctx.stepId}`
    const timeoutMs = Math.max(0, Number(params.timeoutMs ?? 0))
    ctx.log(
      "info",
      `flow.wait: waiting for event "${key}"` + (timeoutMs > 0 ? ` (timeout ${timeoutMs}ms)` : "")
    )
    try {
      const terminal = await waitDurably(ctx, {
        kind: "event_wait",
        key,
        correlationId: params.correlationId?.trim(),
        ...(timeoutMs > 0 ? { timeoutMs } : {}),
      })
      if (terminal.status === "timed_out") throw new Error("timed out")
      if (terminal.status === "cancelled") throw new Error("aborted")
      const resolution = terminal.resolution
      if (!resolution || resolution.outcome !== "event") {
        throw new Error(`invalid event resolution for ${terminal.id}`)
      }
      return {
        output: {
          event: key,
          source: resolution.respondedBy,
          data: resolution.data,
          waitedMs: Date.now() - terminal.createdAt,
        },
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const wrapped = new Error(`flow.wait: ${message}`) as Error & { retryable?: boolean }
      wrapped.retryable = false
      throw wrapped
    }
  },
})

// ── data.template ─────────────────────────────────────────────────────────
registerNodeExecutor({
  kind: "data.template",
  typeVersion: 1,
  execute: async (ctx) => {
    // The template string is already passed through `resolveDeep` in the
    // step executor, so we receive it fully expanded. The executor's job is
    // to surface the rendered string as the node's output.
    const rendered = (ctx.params as { template?: unknown }).template ?? ""
    return { output: { rendered: typeof rendered === "string" ? rendered : String(rendered) } }
  },
})

// ── data.code ─────────────────────────────────────────────────────────────
registerNodeExecutor({
  kind: "data.code",
  typeVersion: 1,
  timeoutMs: 5000,
  execute: async (ctx) => {
    const code = String((ctx.params as { code?: unknown }).code ?? "")
    if (!code.trim()) return { output: undefined }
    try {
      const output = await evaluateWorkflowScript(
        code,
        {
          upstream: ctx.upstream,
          trigger: ctx.trigger,
          params: ctx.params,
          staticData: {},
        },
        ctx.signal
      )
      return { output }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const wrapped = new Error(`data.code failed: ${message}`) as Error & {
        retryable?: boolean
      }
      wrapped.retryable = false
      throw wrapped
    }
  },
})

// ── io.http ───────────────────────────────────────────────────────────────
registerNodeExecutor({
  kind: "io.http",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      url?: string
      method?: string
      body?: unknown
      headers?: Record<string, string>
      auth?: HttpStepAuth
      followRedirects?: boolean
      piiGate?: "block" | "redact"
    }
    const url = String(params.url ?? "").trim()
    if (!url) throw new Error("io.http requires a non-empty URL")
    const method = (params.method ?? "GET").toUpperCase()
    const guarded = guardWorkflowEgress({
      securityContext: ctx.securityContext,
      sink: "remote-tool",
      requestedMode: params.piiGate,
      value: {
        url,
        headers: params.headers ?? {},
        body: params.body,
      },
    })
    const headers: Record<string, string> = {
      Accept: "application/json,text/plain,*/*",
      ...guarded.value.headers,
    }
    let body: BodyInit | undefined
    if (method !== "GET" && method !== "HEAD" && guarded.value.body !== undefined) {
      if (typeof guarded.value.body === "string") {
        body = guarded.value.body
        if (!headers["Content-Type"]) headers["Content-Type"] = "application/json"
      } else {
        body = JSON.stringify(guarded.value.body)
        headers["Content-Type"] = "application/json"
      }
    }
    const { auth } = params
    const credential = auth && (await requireHttpCredential(auth, ctx, guarded.value.url))
    // `proxyFetch`: the URL comes from the workflow author, so it is never on
    // the packaged shell's `connect-src` allowlist, and an HTTP node is the
    // most literal case of traffic the configured proxy must carry.
    await assertPersonalSink(
      { executionRunId: `execution:workflow:${ctx.runId}` },
      { kind: "unknown", label: "workflow HTTP request" },
      { method, headers, body },
      guarded.value.url
    )
    const request = {
      method,
      headers,
      body,
      signal: ctx.signal,
      blockPrivateHosts: true,
      maxResponseBytes: 8 * 1024 * 1024,
      redirect: params.followRedirects === false ? ("manual" as const) : ("follow" as const),
    }
    const response =
      auth && credential
        ? await fetchWithHttpCredential(guarded.value.url, request, auth, credential)
        : await proxyFetch(guarded.value.url, request)
    const contentType = response.headers.get("content-type") ?? ""
    let payload: unknown
    if (contentType.includes("application/json")) {
      payload = await response.json().catch(() => null)
    } else {
      payload = await response.text()
    }
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status}`) as Error & { retryable?: boolean }
      // A 4xx will be refused again. After a 5xx the request may have been carried
      // out, also after a 503: a gateway sends that when the server behind it drops
      // the connection. One that would do its work twice says nothing.
      if (response.status < 500) err.retryable = false
      else if (!repeatsHttpEffect({ method, headers })) err.retryable = true
      throw err
    }
    const output = {
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      body: payload,
      ...(guarded.redacted ? { piiRedacted: true } : {}),
    }
    if (!auth || !credential) return { output }
    // Some APIs echo the request, and the output is stored with the run.
    return { output: maskSecrets(output, httpSecretForms(auth, credential.value)) }
  },
})

// ── flow.catch ─────────────────────────────────────────────────────────────
// Terminal-failure recovery entrypoint (run-fallback safety net). Executes
// only when the failure handler spawns a catch sub-run; the error envelope
// rides in on the trigger's `$catch` payload. Pure passthrough: surfaces the
// error as its output so downstream nodes can read `{{ $node['id'].error }}`
// and drive a notify / cleanup path.
registerNodeExecutor({
  kind: "flow.catch",
  typeVersion: 1,
  execute: async (ctx) => {
    const caught = (ctx.trigger.payload as { $catch?: unknown } | undefined)?.$catch ?? null
    return { output: { caught: caught !== null, error: caught } }
  },
})

/**
 * How many runs called one another to reach this one. The lineage says so; the
 * payload also holds the caller's inputs, which may have a `depth` of their own.
 */
async function subworkflowDepth(ctx: StepExecutionContext): Promise<number> {
  const { getWorkflowRun } = await import("@/lib/db/workflows")
  let depth = 0
  let parentRunId = ctx.lineage?.parentRunId
  while (parentRunId && depth < MAX_SUBWORKFLOW_DEPTH) {
    depth += 1
    parentRunId = (await getWorkflowRun(parentRunId))?.lineage?.parentRunId
  }
  return depth
}

registerNodeExecutor({
  kind: "flow.subworkflow",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      workflowId?: string
      input?: unknown
    }
    const workflowId = params.workflowId?.trim()
    if (!workflowId) {
      throw nonRetryable("flow.subworkflow requires 'workflowId'")
    }
    const parentDepth = await subworkflowDepth(ctx)
    if (parentDepth >= MAX_SUBWORKFLOW_DEPTH) {
      throw nonRetryable(
        `flow.subworkflow: recursion depth ${parentDepth} exceeds limit ${MAX_SUBWORKFLOW_DEPTH}. ` +
          `Check that no workflow invokes itself (or a cycle).`
      )
    }
    // Lazy-imports avoid a circular dep through the node registry.
    const [{ executeDeployedWorkflow, WorkflowAdmissionError }, { isRunSettled, waitForRunEnd }] =
      await Promise.all([
        import("@/lib/workflow/runtime/execution-authority"),
        import("@/lib/workflow/runtime/await-run"),
      ])
    let execution: Awaited<ReturnType<typeof executeDeployedWorkflow>>
    try {
      const lockedDependency = ctx.executionBinding?.dependencyLock?.workflows[ctx.stepId]
      const environment = ctx.executionBinding?.environment ?? ctx.lineage?.environment
      execution = await executeDeployedWorkflow({
        workflowId,
        entrypoint: "subworkflow",
        caller: `run:${ctx.runId}`,
        idempotencyKey: ctx.stepKey ?? ctx.stepId,
        ...(lockedDependency ? { lockedDependency } : {}),
        ...(environment ? { environment } : {}),
        triggerKind: "trigger.manual",
        payload: {
          parentRunId: ctx.runId,
          parentStepId: ctx.stepId,
          input: params.input ?? null,
          depth: parentDepth + 1,
        },
        signal: ctx.signal,
        traceId: ctx.traceId,
        lineage: {
          rootRunId: ctx.lineage?.rootRunId ?? ctx.runId,
          parentRunId: ctx.runId,
          parentStepId: ctx.stepId,
          operation: {
            scope: await stepOperationId(ctx),
            ...(ctx.lineage?.operation?.continues ? { continues: true } : {}),
          },
        },
        securityContext: ctx.securityContext,
        // The child works where its parent does, and nobody is there to answer
        // it if nobody was there for the parent. Its version is its own.
        ...(ctx.origin ? { origin: ctx.origin } : {}),
        ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      })
    } catch (error) {
      if (error instanceof WorkflowAdmissionError) {
        if (error.code === "deployment-not-found") {
          throw nonRetryable(`flow.subworkflow: workflow ${workflowId} is not deployed`)
        }
        if (error.code === "input-schema-violation") {
          throw nonRetryable(
            `flow.subworkflow: input violates the target's schema — ${error.message}`
          )
        }
      }
      throw error
    }
    // Admitted is not finished: the child may wait in its workflow's queue or
    // for a person, or run elsewhere after a restart. This step ends with it.
    const result = isRunSettled(execution.result)
      ? execution.result
      : await waitForRunEnd(execution.runId, ctx.signal)
    if (result.status !== "succeeded") {
      const message = result.error?.message ?? `subworkflow run ${result.status}`
      throw nonRetryable(`flow.subworkflow: ${message}`)
    }
    // Validate the terminal output against the declared output schema.
    const outputSchema = execution.version.interface.outputSchema
    if (outputSchema && Object.keys(outputSchema).length > 0) {
      const v = validateAgainstJsonSchema(outputSchema, result.output)
      if (!v.ok) {
        throw nonRetryable(
          `flow.subworkflow: output violates the target's schema — ${v.errors.join("; ")}`
        )
      }
    }
    return {
      output: {
        runId: result.runId,
        status: result.status,
        output: result.output,
      },
    }
  },
})

// ── io.webhook.respond ────────────────────────────────────────────────────
// Delivers a dynamic HTTP response back to a held-open webhook request. When
// the run started from a `trigger.webhook` whose workflow contains this node,
// the Rust receiver holds the inbound request open and surfaces a
// `correlationId` in the trigger payload; we route the body back through the
// `workflow_webhook_respond` command. Without a correlation id (manual run, or
// web mode where there's no receiver) it degrades to a passthrough that
// records what the response WOULD have been.
registerNodeExecutor({
  kind: "io.webhook.respond",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      status?: number
      body?: unknown
      headers?: Record<string, string>
    }
    const status = typeof params.status === "number" ? params.status : 200
    const body = params.body ?? null
    const headers = params.headers ?? {}

    // Only a held request answers here; a manual start's payload is its inputs.
    const correlationId =
      ctx.trigger.kind === "trigger.manual"
        ? undefined
        : (ctx.trigger.payload as { correlationId?: unknown } | undefined)?.correlationId
    if (typeof correlationId === "string" && correlationId.length > 0) {
      // Serialize non-string bodies to JSON so the HTTP response carries a
      // real payload (the Rust side delivers the string verbatim).
      const wireBody = typeof body === "string" ? body : JSON.stringify(body ?? null)
      await assertPersonalSink(
        { executionRunId: `execution:workflow:${ctx.runId}` },
        { kind: "unknown", label: "workflow webhook response" },
        { status, body: wireBody, headers },
        correlationId
      )
      const delivered = await respondToWebhook(correlationId, { status, body: wireBody, headers })
      return { output: { status, body, headers, delivered } }
    }

    return {
      output: {
        status,
        body,
        headers,
        // No held-open request to answer (manual run / web mode): record the
        // intended response without delivering it.
        deliveryDeferred: true,
      },
    }
  },
})

// ── io.output ──────────────────────────────────────────────────────────────
// Declares a workflow's terminal output. The resolved `value` (or the
// first upstream when omitted) is validated against the node's `outputSchema`
// — the published interface's output contract — then returned as the run's
// terminal output. `onSchemaViolation: "fail"` (default) rejects a contract
// breach; "soft" passes the value through with a warning.
registerNodeExecutor({
  kind: "io.output",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      value?: unknown
      outputSchema?: Record<string, unknown>
      onSchemaViolation?: "fail" | "soft"
    }
    // `value` rides resolveDeep ({{ }} already resolved); fall back to upstream.
    const value =
      "value" in params && params.value !== undefined ? params.value : firstUpstream(ctx)
    const schema = params.outputSchema
    if (schema && Object.keys(schema).length > 0) {
      const result = validateAgainstJsonSchema(schema, value)
      if (!result.ok) {
        if ((params.onSchemaViolation ?? "fail") === "soft") {
          ctx.log(
            "warn",
            `io.output: value violates the output schema — ${result.errors.join("; ")}`
          )
          return { output: { value, schemaValid: false, schemaErrors: result.errors } }
        }
        throw nonRetryable(
          `io.output: value violates the output schema — ${result.errors.join("; ")}`
        )
      }
      return { output: { value, schemaValid: true } }
    }
    return { output: { value } }
  },
})

// ── io.answer ──────────────────────────────────────────────────────────────
// Chatflow terminal output. The payload stays structured so Portal, API, and
// conversation persistence can render and audit it without parsing markdown
// or trusting arbitrary HTML.
registerNodeExecutor({
  kind: "io.answer",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      text?: unknown
      content?: unknown
      citations?: unknown
      files?: unknown
      suggestions?: unknown
    }
    const text = params.text
    if (text !== undefined && typeof text !== "string") {
      throw nonRetryable("io.answer: text must be a string")
    }
    if (text === undefined && params.content === undefined) {
      throw nonRetryable("io.answer: text or content is required")
    }
    const citations = Array.isArray(params.citations) ? params.citations : []
    const files = Array.isArray(params.files) ? params.files : []
    const suggestions = Array.isArray(params.suggestions) ? params.suggestions : []
    return {
      output: {
        answer: {
          ...(text !== undefined ? { text } : {}),
          ...(params.content !== undefined ? { content: params.content } : {}),
          citations,
          files,
          suggestions,
        } satisfies import("@/types/workflow/answer").WorkflowAnswer,
      },
    }
  },
})
