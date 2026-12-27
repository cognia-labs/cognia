/**
 * Runs the tasks of `squad-tokens-tasks.ts` on the real engine, storage and
 * Squad runtime, and records what each run used, call by call (ADR-0278).
 *
 * Four groups do the same work:
 *
 * - `single`: one agent gets the whole job.
 * - `squad`: a coordinated Squad works off the plan.
 * - `autonomous`: the same plan, and the members may claim and change tasks.
 * - `brief`: as `autonomous`, with long results given in brief.
 *
 * `squad-tokens.mjs` bundles this file and starts it once per worker. A run's
 * record is appended when it ends, so a stopped benchmark goes on where it was.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { AppSettings, ClaudeEvent } from "@cognia/agent-config-types"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"
import type { RunModelCallRow } from "@/lib/db/run-model-calls"
import type { StartSquadRunResult } from "@/lib/squads/squad/start-squad-run"
import { solves, tokenTasks, type TokenTask } from "./squad-tokens-tasks"

export const GROUPS = ["single", "squad", "autonomous", "brief"] as const
export type Group = (typeof GROUPS)[number]

export interface BenchOptions {
  runDir: string
  model: string
  baseURL: string
  worker: number
  workers: number
  groups: Group[]
  /** How many tasks of each kind. */
  perKind: number
  timeoutMs: number
  /** Shell commands run without asking; otherwise they are refused. */
  commands: boolean
}

const FAULT_RETRIES = 5
const FAULT_PAUSE_MS = 60_000

export interface BenchRecord {
  task: string
  kind: TokenTask["kind"]
  group: Group
  solved: boolean
  status: string
  reason?: string
  elapsedMs: number
  calls: number
  unmeasured: number
  input: number
  cacheRead: number
  cacheWritten: number
  output: number
  /** Tokens by what the call was for, all of them. */
  phases: Record<string, number>
  /** How often each tool was called, by name. */
  tools: Record<string, number>
  /** Tools a person was asked about. Nobody answers here, so this must stay empty. */
  asked: Record<string, number>
  /** Characters of the longest result another task of the plan builds on. */
  longest: number
  startedAt: string
  answer: string
}

/** The tool calls an engine event tells of, as `[id, name]`. Told again as the message grows. */
export function toolCallsOf(event: ClaudeEvent): [string, string][] {
  const message =
    event.type === "event" ? (event.event as { message?: unknown }).message : undefined
  const content = (message as { content?: unknown } | undefined)?.content
  return Array.isArray(content)
    ? content
        .filter((block) => block?.type === "tool_use" && block.id && block.name)
        .map((block) => [String(block.id), String(block.name)])
    : []
}

const PROVIDER_FAULT =
  /rate.?limit|upstream|overloaded|fetch failed|socket|ECONN|failed to process successful response/i

/** Whether a turn ended because the provider did not serve it: too many calls, or its own failure. */
export function providerFault(event: ClaudeEvent): boolean {
  if (event.type !== "session_ended" || !event.error) return false
  const status = event.httpStatus ?? 0
  return status === 429 || status >= 500 || PROVIDER_FAULT.test(event.error)
}

export function countOf(names: Iterable<string>): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const name of names) counts[name] = (counts[name] ?? 0) + 1
  return counts
}

/** Every token of the calls, cached or not. */
export const totalOf = (
  row: Pick<BenchRecord, "input" | "cacheRead" | "cacheWritten" | "output">
) => row.input + row.cacheRead + row.cacheWritten + row.output

export function sumCalls(calls: readonly RunModelCallRow[]) {
  const sum = (field: "inputTokens" | "cacheReadTokens" | "cacheCreationTokens" | "outputTokens") =>
    calls.reduce((total, call) => total + call[field], 0)
  const phases: Record<string, number> = {}
  for (const call of calls)
    phases[call.phase] =
      (phases[call.phase] ?? 0) +
      call.inputTokens +
      call.cacheReadTokens +
      call.cacheCreationTokens +
      call.outputTokens
  return {
    calls: calls.length,
    unmeasured: calls.filter((call) => call.unmeasured).length,
    input: sum("inputTokens"),
    cacheRead: sum("cacheReadTokens"),
    cacheWritten: sum("cacheCreationTokens"),
    output: sum("outputTokens"),
    phases,
  }
}

/** The cells one worker does. Groups of one task stand together, in turning order. */
export function cellsOf(options: Pick<BenchOptions, "worker" | "workers" | "groups" | "perKind">) {
  const chosen = tokenTasks().filter((task) => Number(task.id.split("-")[1]) <= options.perKind)
  return chosen.flatMap((task, i) =>
    i % options.workers === options.worker
      ? options.groups.map((_, g) => ({
          task,
          group: options.groups[(g + Math.floor(i / options.workers) + i) % options.groups.length],
        }))
      : []
  )
}

export function readRecords(runDir: string): BenchRecord[] {
  return fs
    .readdirSync(runDir)
    .filter((name) => /^records-\d+\.jsonl$/.test(name))
    .flatMap((name) => fs.readFileSync(path.join(runDir, name), "utf8").split("\n"))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as BenchRecord)
}

const LIMIT = 1_500_000

interface RunOutcome {
  /** The run its calls are booked on; empty when it never started. */
  runId: string
  status: string
  answer: string
  reason?: string
  longest?: number
}

async function runSingle(
  task: TokenTask,
  cwd: string,
  model: string,
  signal: AbortSignal
): Promise<RunOutcome> {
  const { executeAgent } = await import("@/lib/ai/agent/agent-executor")
  const { openTurnMeter } = await import("@/lib/usage/turn-meter")
  const { toTraceparent } = await import("@/lib/agent-trace/trace-context")
  const { startSpan } = await import("@cognia/agent-trace/emitter")
  const runId = `bench:${task.id}:${crypto.randomUUID()}`
  const span = startSpan({
    surface: "chat",
    operationName: "invoke_agent",
    providerName: "openai",
    sessionId: runId,
  })
  const meter = openTurnMeter({
    runId,
    phase: "work",
    traceparent: toTraceparent({ traceId: span.traceId, rootSpanId: span.spanId }),
    draw: () => undefined,
  })
  try {
    const result = await executeAgent(task.objective, {
      toolsEnabled: true,
      provider: "openai",
      model,
      cwd,
      abortSignal: signal,
      accounting: meter,
    })
    return { runId, status: "completed", answer: result.text }
  } catch (error) {
    return { runId, status: "failed", answer: "", reason: String(error) }
  } finally {
    meter.settle()
  }
}

const PROJECT = "squad-tokens"

/**
 * The project of every Squad here, with the environment a Squad must name:
 * nothing to set up, and its work runs as processes of this Host.
 */
async function createProject() {
  const { useProjectStore } = await import("@/stores/project/project-store")
  await useProjectStore.getState().load()
  await useProjectStore.getState().createProjectDurably({ id: PROJECT, name: "Benchmark" })
  const { createProjectEnvironmentVersion, putProjectEnvironment } =
    await import("@/lib/db/project-environments")
  const now = Date.now()
  const environment: ProjectEnvironment = {
    id: "squad-tokens-environment",
    projectId: PROJECT,
    name: "Benchmark",
    isEnabled: true,
    setupScript: { default: "" },
    actions: [],
    variables: {},
    keyringReferences: [],
    runtime: { source: { kind: "auto" }, hostProcess: true, updatedAt: now },
    createdAt: now,
    updatedAt: now,
  }
  await putProjectEnvironment(environment)
  const version = await createProjectEnvironmentVersion(environment, {
    requiredRuntimeCapabilities: [],
  })
  return { environmentId: environment.id, versionId: version.id }
}

const PARKED_AFTER_MS = 10_000

/** Aborts `parked` once the run has waited for a person for a while: nobody is there to answer. */
export function watchParked(
  statusOf: () => Promise<string | undefined>,
  parked: AbortController,
  every = 1_000,
  after = PARKED_AFTER_MS
): () => void {
  let since = 0
  const timer = setInterval(async () => {
    if ((await statusOf().catch(() => undefined)) !== "waiting") since = 0
    else if (!since) since = Date.now()
    else if (Date.now() - since >= after)
      parked.abort(new Error("The run stopped and waits for a person."))
  }, every)
  return () => clearInterval(timer)
}

async function runSquad(
  task: TokenTask,
  cwd: string,
  group: Exclude<Group, "single">,
  model: string,
  environmentRef: Awaited<ReturnType<typeof createProject>>,
  signal: AbortSignal
): Promise<RunOutcome> {
  const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
  const { runSquadToEnd } = await import("@/lib/squads/squad/run-squad-to-end")
  const { startSquadRun } = await import("@/lib/squads/squad/start-squad-run")
  const { awaitSquadRunSettlement } = await import("@/lib/squads/squad/watch-squad-run")
  const { DEFAULT_TEAM_CONFIG } = await import("@cognia/plugin-contract/types/agent/agent-team")
  const store = useAgentTeamStore.getState()
  const team = store.createTeam({
    name: task.id,
    task: task.plan.at(-1)!.description,
    config: {
      ...DEFAULT_TEAM_CONFIG,
      executionMode: group === "squad" ? "coordinated" : "autonomous",
      tokenBudget: LIMIT,
      workingDir: cwd,
      repositories: [{ id: "primary", role: "primary", path: cwd, writable: true }],
      environmentRef,
      defaultProvider: "openai",
      defaultModel: model,
      ...(group === "brief" ? { longResults: "brief" as const } : {}),
    },
  })
  store.updateTeam(team.id, { projectId: PROJECT })
  for (const name of ["Ada", "Ben", "Cleo"])
    store.addTeammate({
      teamId: team.id,
      name,
      role: "teammate",
      description: "Reads files, compares and reports exactly.",
      config: { provider: "openai", model, permissionMode: UNATTENDED },
    })
  const ids = new Map<string, string>()
  for (const [order, step] of task.plan.entries()) {
    const row = store.createTask({
      teamId: team.id,
      title: step.title,
      description: step.description,
      dependencies: step.dependsOn.map((id) => ids.get(id)!),
      metadata: { access: "read" },
      order,
    })
    ids.set(step.id, row.id)
  }
  let started: StartSquadRunResult | undefined
  const { getExecutionRun } = await import("@/lib/db/execution-runs")
  const parked = new AbortController()
  const unwatch = watchParked(
    async () =>
      started?.executionRunId ? (await getExecutionRun(started.executionRunId))?.status : undefined,
    parked
  )
  try {
    const end = await runSquadToEnd(
      {
        squadId: team.id,
        goal: "",
        origin: "scheduler",
        triggeredFrom: { source: "scheduler" } as never,
      },
      { signal: AbortSignal.any([signal, parked.signal]) },
      { start: async (input, deps) => (started = await startSquadRun(input, deps)) }
    )
    const rows = [...ids.values()].map((id) => useAgentTeamStore.getState().tasks[id])
    return {
      runId: end.start.executionRunId,
      status: end.outcome as string,
      answer: rows.at(-1)?.result ?? "",
      longest: Math.max(...rows.slice(0, -1).map((row) => row?.result?.length ?? 0)),
      ...(end.reason ? { reason: end.reason } : {}),
    }
  } catch (error) {
    const steps = [...ids].map(
      ([id, row]) => `${id} ${useAgentTeamStore.getState().tasks[row]?.status}`
    )
    if (started?.executionRunId)
      // The run is being stopped; what it used until then still counts.
      await awaitSquadRunSettlement(started.executionRunId, {
        signal: AbortSignal.timeout(30_000),
      }).catch(() => undefined)
    return {
      runId: started?.executionRunId ?? "",
      status: started?.started ? "failed" : "refused",
      answer: "",
      reason: `${String(error)} (${steps.join(", ")})`,
    }
  } finally {
    unwatch()
  }
}

const COMMAND_TOOLS = ["bash", "kill_shell", "Monitor"]
/** Refuses what is not allowed beforehand, where the default mode would wait for an answer. */
const UNATTENDED = "dontAsk"
const contributed = (name: string) => `mcp__cognia-plugin-tools__${name}`

/** Tools of the app that a run may use besides the Squad's: its own notes. */
const NOTE_TOOLS = ["working_set"]

/**
 * What a person would have set for work like this: reading files, notes, the
 * Squad's own tools and, with `commands`, the shell go without asking. Nobody
 * is there to answer, so everything else is refused, and the same holds for
 * every group.
 */
async function toolSettings(commands: boolean) {
  const { listBuiltinTools, namespaced, readOnlyBuiltinToolNames } =
    await import("@/lib/settings/builtin-tools")
  const { default: squads } = await import("@/lib/squads/module")
  const offered = [...Object.keys(squads.tools?.declare ?? {}), ...NOTE_TOOLS]
  const shell = commands ? COMMAND_TOOLS : []
  return {
    permissionMode: UNATTENDED,
    builtinTools: { coreFiles: true },
    webTools: { enabled: false },
    alwaysAllowTools: [
      ...readOnlyBuiltinToolNames(),
      ...shell.map(namespaced),
      ...offered.map(contributed),
    ],
    agentPermissions: {
      toolRules: Object.fromEntries(
        [
          // The one tool that waits for a person in every mode.
          contributed("ask_user"),
          ...listBuiltinTools()
            .filter((tool) => tool.requiresApproval && !shell.includes(tool.name))
            .map((tool) => namespaced(tool.name)),
        ].map((name) => [name, "deny"])
      ),
    },
  }
}

async function openHost(home: string, options: BenchOptions, apiKey: string) {
  // As `cognia-agent` does it, and before anything asks what this process is.
  const { markCliHostProcess } = await import("@/cli/src/runtime/cli-host-marker")
  markCliHostProcess()
  ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
  const { ensureNodeWindowShim } = await import("@/lib/headless/node-indexeddb")
  ensureNodeWindowShim()
  const { startDurability } = await import("@/cli/src/serve/durability")
  const durability = await startDurability({ home, accountId: "local" })
  const { DEFAULTS, bindCliSessionSettings } = await import("@/lib/db/settings")
  const { useSettingsStore } = await import("@/stores/settings")
  const settings = {
    ...DEFAULTS,
    defaultProvider: "openai",
    defaultModel: options.model,
    activeProjectId: PROJECT,
    routingFallbackEnabled: false,
    ...(await toolSettings(options.commands)),
    providerSettings: {
      openai: {
        enabled: true,
        apiKey,
        baseURL: options.baseURL,
        defaultModel: options.model,
        apiFlavor: "chat",
      },
    },
  } as unknown as AppSettings
  const unbind = bindCliSessionSettings(settings)
  useSettingsStore.setState({ settings, loaded: true })
  const { acquireCliSidecar } = await import("@/cli/src/runtime/shared-sidecar")
  const sidecar = await acquireCliSidecar(home)
  const { setTransport, transport } = await import("@/lib/tauri")
  const { withReadOnlyWorkspaces } = await import("./squad-tokens-workspace")
  setTransport(withReadOnlyWorkspaces(transport))
  // The Squad's own tools run in this process: the engine asks for each call.
  const { subscribePluginToolDispatch } = await import("@/cli/src/plugin/plugin-tool-dispatch")
  const stopTools = await subscribePluginToolDispatch()
  const { runSquadBootstrap } = await import("@/lib/squads/bootstrap")
  const squads = runSquadBootstrap()
  const outcome = await squads.done
  if (!outcome.ok) throw new Error(`The Squad runtime did not start: ${outcome.failedStage}`)
  return async () => {
    squads.dispose()
    stopTools()
    await sidecar.shutdown()
    unbind()
    await durability.dispose()
  }
}

export async function runWorker(options: BenchOptions, apiKey: string): Promise<void> {
  const done = new Set(readRecords(options.runDir).map((row) => `${row.task}/${row.group}`))
  const cells = cellsOf(options).filter(({ task, group }) => !done.has(`${task.id}/${group}`))
  // Outside the repository, so that no project's instructions reach an agent.
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "squad-tokens-"))
  process.env.COGNIA_HOME = home
  // As a person who starts a Squad on a folder has: an untrusted one is refused
  // every tool but the reading ones, the Squad's own included.
  const { trustFolder } = await import("@/cli/src/config/trusted-folders")
  trustFolder(home, home)
  const close = await openHost(path.join(home, "host"), options, apiKey)
  const environmentRef = await createProject()
  // One run at a time in this process, so every event belongs to it.
  const calls = new Map<string, string>()
  const asked: string[] = []
  let unserved = false
  const { listRunModelCalls } = await import("@/lib/db/run-model-calls")
  const { onClaudeMessage } = await import("@/lib/ai/agent/execution/sidecar-client")
  const unlisten = await onClaudeMessage((event) => {
    for (const [id, name] of toolCallsOf(event)) calls.set(id, name)
    if (event.type === "permission_request") asked.push(event.toolName)
    unserved ||= providerFault(event)
  })
  const save = (file: string, record: BenchRecord) =>
    fs.appendFileSync(
      path.join(options.runDir, `${file}-${options.worker}.jsonl`),
      `${JSON.stringify(record)}\n`
    )
  const runCell = async (task: TokenTask, group: Group): Promise<BenchRecord> => {
    const cwd = path.join(home, `${task.id}-${group}`)
    fs.mkdirSync(cwd, { recursive: true })
    for (const [name, text] of Object.entries(task.files))
      fs.writeFileSync(path.join(cwd, name), text)
    calls.clear()
    asked.length = 0
    unserved = false
    const startedAt = new Date()
    const signal = AbortSignal.timeout(options.timeoutMs)
    const run =
      group === "single"
        ? await runSingle(task, cwd, options.model, signal)
        : await runSquad(task, cwd, group, options.model, environmentRef, signal)
    const elapsedMs = Date.now() - startedAt.getTime()
    // So that no later run finds this one's files.
    fs.rmSync(cwd, { recursive: true, force: true })
    return {
      task: task.id,
      kind: task.kind,
      group,
      solved: solves(task, run.answer),
      status: run.status,
      ...(run.reason ? { reason: run.reason.slice(0, 400) } : {}),
      elapsedMs,
      ...sumCalls(run.runId ? await listRunModelCalls(run.runId) : []),
      tools: countOf(calls.values()),
      asked: countOf(asked),
      longest: run.longest ?? 0,
      startedAt: startedAt.toISOString(),
      answer: run.answer.slice(-600),
    }
  }
  try {
    for (const { task, group } of cells) {
      let record = await runCell(task, group)
      // A call the provider did not serve says nothing about the group, whether the
      // run got over it or not: the cell is set aside and run again.
      for (let again = 0; unserved && again < FAULT_RETRIES; again++) {
        save("unserved", record)
        console.log(`${task.id} ${group}: the provider did not serve a call, running it again`)
        await new Promise((resolve) => setTimeout(resolve, FAULT_PAUSE_MS))
        record = await runCell(task, group)
      }
      if (unserved) throw new Error("The provider keeps failing to serve the calls.")
      save("records", record)
      console.log(
        `${record.task} ${group}: ${record.solved ? "solved" : "NOT SOLVED"} ${record.status}, ${record.calls} calls, ${totalOf(record)} tokens, ${Math.round(record.elapsedMs / 1000)} s${record.reason ? ` (${record.reason.slice(0, 160)})` : ""}`
      )
    }
  } finally {
    unlisten()
    await close()
    fs.rmSync(home, { recursive: true, force: true })
  }
}
