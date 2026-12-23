import { fork } from "node:child_process"
import { createInterface } from "node:readline"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { readFile, realpath, lstat } from "node:fs/promises"
import { z } from "zod"
import type { WorkflowTarget } from "@/lib/task-workspace/workflow-channel"
import type { OutputSink } from "./output"
import { openDesktopPipe, squadSpec } from "./workflow-desktop"

export const WORKFLOW_HELP = `cognia-agent workflow-chat --trust-frontend <plugin-id> [--resume <session-id> | --squad <squad-id> | --create-squad <file>]
For the Tauri Host, use --trust-frontend <plugin-id> --desktop on a private stdio pipe.
Launch a local Host and private renderer. Only grant trust to inspected user-installed code.
Use a private COGNIA_HOME with workflow-workspaces.json and the CLI's AI SDK provider config.
Input and output are JSON lines. Send select (id), turn (text), review (action), decision
(reviewId, approved), control (runId, action), permit (id, approved), stop, or close. Read previews before deciding.
`
const id = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/)
const text = z.string().trim().min(1).max(65536)
const argsSchema = z
  .strictObject({
    plugin: id,
    resume: id.optional(),
    squad: id.optional(),
    createSquad: text.optional(),
  })
  .refine((a) => [a.resume, a.squad, a.createSquad].filter(Boolean).length <= 1)
export function parseWorkflowArgs(args: string[]) {
  const fields: Record<string, string> = {}
  const flags = new Map([
    ["--trust-frontend", "plugin"],
    ["--resume", "resume"],
    ["--squad", "squad"],
    ["--create-squad", "createSquad"],
  ])
  for (let i = 0; i < args.length; i += 2) {
    const key = flags.get(args[i])
    if (!key || key in fields || !args[i + 1] || args[i + 1].startsWith("--"))
      throw new Error("Invalid workflow-chat arguments")
    fields[key] = args[i + 1]
  }
  return argsSchema.parse(fields)
}
const inputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("select"), id }),
  z.strictObject({ kind: z.literal("turn"), text }),
  z.strictObject({ kind: z.literal("review"), action: z.enum(["apply", "rollback", "recover"]) }),
  z.strictObject({ kind: z.literal("decision"), reviewId: id, approved: z.boolean() }),
  z.strictObject({
    kind: z.literal("control"),
    runId: text,
    action: z.enum(["pause", "resume", "stop"]),
  }),
  z.strictObject({ kind: z.literal("permit"), id, approved: z.boolean() }),
  z.strictObject({ kind: z.literal("stop") }),
  z.strictObject({ kind: z.literal("close") }),
])
export function readOperatorInput(line: string) {
  if (line.length > 400000) throw new Error("Oversize workflow request")
  return inputSchema.parse(JSON.parse(line))
}
export function rendererEnvironment(target: WorkflowTarget) {
  return { COGNIA_WORKFLOW_SESSION: target.sessionId, COGNIA_WORKFLOW_SQUAD: target.squadId ?? "" }
}

async function renderer(out: OutputSink) {
  if (!process.connected || !process.send) throw new Error("Inherited IPC required")
  const sessionId = id.parse(process.env.COGNIA_WORKFLOW_SESSION)
  const squadId = id.optional().parse(process.env.COGNIA_WORKFLOW_SQUAD || undefined)
  const { attachWorkflowRenderer, workflowIpcPort, subscribeWorkflowRenderer } =
    await import("@/lib/task-workspace/workflow-channel")
  const client = attachWorkflowRenderer(workflowIpcPort(process), { sessionId, squadId })
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const disconnect = () => input.close()
  process.once("disconnect", disconnect)
  let view: typeof client.view | undefined, transcript: typeof client.transcript
  const squads = new Map()
  const render = () => {
    if (view !== client.view) {
      view = client.view
      const { ticket: _, ...state } = client.view
      out.json(state)
    }
    if (client.transcript && transcript !== client.transcript) {
      transcript = client.transcript
      out.json(transcript)
    }
    for (const [key, row] of Object.entries(client.squads)) {
      if (squads.get(key) !== row) {
        squads.set(key, row)
        out.json(row)
      }
    }
  }
  const off = subscribeWorkflowRenderer(render)
  out.json({ kind: "paired", sessionId, squadId, rendererPid: process.pid, hostPid: process.ppid })
  render()
  try {
    for await (const line of input) {
      let cmd
      try {
        cmd = readOperatorInput(line)
      } catch {
        out.json({ kind: "invalid" })
        continue
      }
      if (cmd.kind === "close") break
      const v = client.view
      let accepted = false
      switch (cmd.kind) {
        case "select":
          if (v.state === "available" && v.choices.some((c) => c.id === cmd.id)) {
            client.select(cmd.id)
            accepted = true
          }
          break
        case "turn":
          if (v.state === "ready") accepted = await client.turn(cmd.text)
          break
        case "review":
          if (v.next === cmd.action) {
            client.review(cmd.action)
            accepted = true
          }
          break
        case "decision":
          if (v.review?.reviewId === cmd.reviewId) {
            client.decide(cmd.reviewId, cmd.approved)
            accepted = true
          }
          break
        case "permit":
          if (v.permission?.id === cmd.id) {
            client.permit(cmd.id, cmd.approved)
            accepted = true
          }
          break
        case "control":
          accepted = await client.control(cmd.runId, cmd.action)
          break
        case "stop":
          accepted = await client.stopChat()
          break
      }
      out.json({
        kind: "ack",
        request: cmd.kind,
        accepted,
        ...(cmd.kind === "control" && !accepted ? { reason: client.controlReason } : {}),
      })
    }
    await new Promise<void>((resolve) => process.stdout.write("", () => resolve()))
    return 0
  } finally {
    off()
    input.close()
    process.off("disconnect", disconnect)
    if (process.connected) process.disconnect?.()
  }
}

export async function openTarget(
  args: z.infer<typeof argsSchema>,
  provider: string,
  model: string,
  cleanup: (() => void | Promise<unknown>)[],
  desktopSquad?: z.infer<typeof squadSpec>
) {
  const db = await import("@/lib/db/sessions")
  const existing = args.resume ? await db.getSession(args.resume) : undefined
  if (
    args.resume &&
    (!existing || existing.providerOverride !== provider || existing.model !== model)
  )
    throw new Error("Session or model mismatch")
  let squadId = existing?.squadId ?? args.squad
  const spec =
    desktopSquad ??
    (args.createSquad
      ? squadSpec.parse(JSON.parse(await readFile(args.createSquad, "utf8")))
      : undefined)
  if (squadId || spec) {
    const { runSquadBootstrap } = await import("@/lib/squads/bootstrap")
    const { flushAgentTeamDexieBridge } =
      await import("@/stores/squads/agent-team-store/dexie-bridge")
    const bootstrap = runSquadBootstrap()
    cleanup.push(async () => {
      try {
        if ((await bootstrap.done).ok) await flushAgentTeamDexieBridge()
      } finally {
        bootstrap.dispose()
      }
    })
    if (!(await bootstrap.done).ok) throw new Error("Squad runtime unavailable")
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    const team = useAgentTeamStore.getState()
    if (spec) {
      const { isBuiltInProviderId } = await import("@cognia/provider-types")
      if (provider !== "auto" && !isBuiltInProviderId(provider))
        throw new Error("Unsupported Squad provider")
      const record = team.createTeam({
        name: spec.name,
        task: spec.objective,
        leadName: "Lead",
        config: {
          defaultProvider: provider,
          defaultModel: model,
          requirePlanApproval: false,
          taskReview: { enabled: !!desktopSquad },
          workspaceIsolation: { reconcile: "manual" },
          maxConcurrentTeammates: 1,
        },
      })
      squadId = record.id
      let dependencies: string[] = []
      for (const [order, member] of spec.members.entries()) {
        const teammate = team.addTeammate({
          teamId: squadId,
          role: "teammate",
          name: member.name,
          description: member.task,
          config: { model, provider, systemPrompt: member.instructions },
        })
        if (desktopSquad) continue
        const task = team.createTask({
          teamId: squadId,
          title: member.name,
          description: member.task,
          assignedTo: teammate.id,
          metadata: { access: "read" },
          tags: ["research"],
          priority: "normal",
          order,
          dependencies,
        })
        dependencies = [task.id]
      }
    } else if (!squadId || !team.teams[squadId]) throw new Error("Unknown Squad")
  }
  const { startNewSession } = await import("@/lib/chat/start-session")
  const session =
    existing ??
    (await startNewSession({
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      providerOverride: provider,
      model,
    }))
  if (!existing && squadId) await db.updateSession(session.id, { squadId })
  return { sessionId: session.id, squadId }
}

export async function installedDesktopPlugin(
  dir: string,
  plugin: string,
  expected: string | undefined
) {
  const { parseManifest } = await import("../plugin/discover-plugins")
  const read = async (name: string, limit: number) => {
    const file = path.join(dir, name)
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > limit || (await realpath(file)) !== file)
      throw new Error("Invalid installed workflow package")
    return readFile(file)
  }
  const raw = await read("plugin.json", 1024 * 1024)
  const code = await read("index.mjs", 32 * 1024 * 1024)
  const digest = createHash("sha256").update(raw).update("\0").update(code).digest("hex")
  const info = parseManifest(raw.toString("utf8"), dir)
  const manifest =
    info?.rawManifest as unknown as import("../plugin/host").DiskPluginEntry["manifest"]
  const headless = manifest?.runtimeCompatibility?.headless
  if (
    expected !== digest ||
    !info?.supported ||
    info.id !== plugin ||
    manifest.main !== "index.mjs" ||
    headless?.availability !== "supported" ||
    headless.entrypoint !== "index.mjs"
  )
    throw new Error("Desktop plugin does not match the authorized workspace")
  return [{ id: plugin, manifest, dir, supported: true }]
}

async function host(args: z.infer<typeof argsSchema>, desktopOut?: OutputSink) {
  const globals = globalThis as Record<string, unknown>
  const previous = globals.__COGNIA_HEADLESS__
  globals.__COGNIA_HEADLESS__ = true
  const cleanup: (() => void | Promise<unknown>)[] = []
  try {
    const { resolveHome, loadConfig } = await import("../config/load")
    const { toBuildContext } = await import("../config/to-build-context")
    const { ensureNodeWindowShim } = await import("@/lib/headless/node-indexeddb")
    const home = await realpath(resolveHome(process.env, os.homedir()))
    const { defaultDiscoverDiskPlugins } = await import("../plugin/host")
    const resolvePlugin = async () => {
      if (desktopOut && process.env.COGNIA_WORKFLOW_PLUGIN_DIR)
        return installedDesktopPlugin(
          process.env.COGNIA_WORKFLOW_PLUGIN_DIR,
          args.plugin,
          process.env.COGNIA_WORKFLOW_PACKAGE_SHA256
        )
      const entries = (await defaultDiscoverDiskPlugins([home])).filter((e) => e.id === args.plugin)
      const dir = path.join(home, ".cognia", "plugins", args.plugin)
      if (
        entries.length !== 1 ||
        entries[0].manifest.id !== args.plugin ||
        entries[0].manifest.type !== "frontend" ||
        (await realpath(entries[0].dir)) !== dir
      )
        throw new Error("Install the selected frontend plugin in this user's private profile")
      return entries
    }
    await resolvePlugin()
    const desktop = desktopOut ? await openDesktopPipe(home, args.plugin, desktopOut) : undefined
    if (desktop) cleanup.push(desktop.close)
    ensureNodeWindowShim()
    const { startDurability } = await import("../serve/durability")
    const durability = await startDurability({
      home: desktop?.directory ?? path.join(home, "workflow-chat"),
      accountId: "local",
    })
    cleanup.push(() => durability.dispose())
    const config = loadConfig({ cwd: home })
    const { appSettings } = toBuildContext({ sessionId: "workflow-chat", config })
    const { DEFAULTS, bindCliSessionSettings } = await import("@/lib/db/settings")
    const { useSettingsStore } = await import("@/stores/settings")
    const settings = {
      ...DEFAULTS,
      ...appSettings,
      permissionMode: "default" as const,
      routingFallbackEnabled: false,
    }
    const { defaultProvider: provider, defaultModel: model } = settings
    if (!provider || !model) throw new Error("Configure a provider and model first")
    cleanup.push(bindCliSessionSettings(settings))
    const prior = useSettingsStore.getState()
    cleanup.push(() =>
      useSettingsStore.setState({ settings: prior.settings, loaded: prior.loaded })
    )
    useSettingsStore.setState({ settings, loaded: true })
    const { acquireCliSidecar } = await import("../runtime/shared-sidecar")
    const sidecar = await acquireCliSidecar(process.cwd())
    cleanup.push(() => sidecar.shutdown())
    const { ensurePluginRuntime, disabledDiskPlugins } = await import("../plugin/plugin-runtime")
    if (disabledDiskPlugins().has(args.plugin)) throw new Error("This plugin is disabled")
    const boot = await ensurePluginRuntime({ hostTransport: "stdio", externalOnly: true })
    if (!boot.ok || boot.workflowCatalogError)
      throw new Error(boot.error || "Cannot load workflow profiles")
    const { createNodePluginRuntimeAdapter } = await import("../serve/plugin-runtime-adapter")
    const adapter = createNodePluginRuntimeAdapter({ discover: resolvePlugin })
    cleanup.push(() => adapter.stop?.())
    await adapter.start()
    const { getPluginManager } = await import("@/lib/plugin/core/manager")
    const manager = getPluginManager()
    if (manager.getPlugin(args.plugin)?.source !== "local")
      throw new Error("Not an installed user plugin")
    await manager.setFrontendTrust(args.plugin, true)
    await manager.enablePlugin(args.plugin, "user")
    if (manager.getPlugin(args.plugin)?.status !== "enabled") throw new Error("Plugin unavailable")
    const { installExecutionControlPlane } =
      await import("@/lib/execution/install-execution-control")
    cleanup.push(installExecutionControlPlane())
    const target = await openTarget(
      desktop?.prior ? { ...args, resume: desktop.prior.sessionId } : args,
      provider,
      model,
      cleanup,
      desktop?.prior ? undefined : desktop?.spec
    )
    const { createWorkflowChat } = await import("../plugin/workflow-chat")
    const { chat, tools, stopChat, dispose } = await createWorkflowChat(target.sessionId)
    cleanup.push(dispose)
    const authority = await import("@/lib/execution/acting-authority")
    if (desktop) {
      const port = await desktop.connect(target)
      const binding = await ensurePluginRuntime({
        workflowChannel: {
          ...target,
          port,
          chat,
          tools,
          stopChat,
          localAuthorization: authority.LOCAL_PERSON_RUN,
        },
      })
      if (binding.detachWorkflowChannel) cleanup.push(binding.detachWorkflowChannel)
      if (!binding.ok) throw new Error(binding.error)
      await desktop.done
      return 0
    }
    // The only peer is our own Node entry. Neither profile data nor a command
    // argument may choose a renderer executable, IPC address or loader.
    const peer = fork(process.argv[1], ["workflow-chat", "--renderer"], {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      execArgv: [],
      env: { ...rendererEnvironment(target), NODE_ENV: "production" },
    })
    cleanup.push(() => {
      if (peer.connected) peer.disconnect()
    })
    const finished = new Promise<number>((resolve, reject) => {
      peer.once("error", reject)
      peer.once("exit", (code) => resolve(code ?? 1))
    })
    const binding = await ensurePluginRuntime({
      workflowRenderer: {
        ...target,
        peer,
        chat,
        tools,
        stopChat,
        localAuthorization: authority.LOCAL_PERSON_RUN,
      },
    })
    if (!binding.ok && !binding.error?.startsWith("Remote recovery "))
      throw new Error(binding.error)
    if (binding.detachWorkflowChannel) cleanup.push(binding.detachWorkflowChannel)
    const result = await finished
    return binding.ok ? result : 1
  } finally {
    const failures: unknown[] = []
    for (const close of cleanup.reverse()) {
      try {
        await close()
      } catch (error) {
        failures.push(error)
      }
    }
    if (previous === undefined) delete globals.__COGNIA_HEADLESS__
    else globals.__COGNIA_HEADLESS__ = previous
    if (failures.length) throw new AggregateError(failures, "Could not close workflow resources")
  }
}

export async function workflowChatCommand(argv: string[], out: OutputSink) {
  if (argv.length === 1 && argv[0] === "--renderer") return renderer(out)
  let args
  try {
    args = parseWorkflowArgs(argv.length === 3 && argv[2] === "--desktop" ? argv.slice(0, 2) : argv)
  } catch {
    out.error(WORKFLOW_HELP)
    return 2
  }
  return host(args, argv[2] === "--desktop" ? out : undefined)
}
