/**
 * The embedded Python host, as a real process, against the real request router:
 * what a Python plugin writes with `cognia.ctx` and what comes back to it. Only
 * the native pipe is replaced, and the model is faked.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

import type { PluginContext, PluginLogger } from "@cognia/plugin-contract/types/plugin/plugin"
import type { PluginAgentRunOptions } from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  createPluginAgentRun,
  createPluginAgentSession,
  endPluginAgentSession,
  resumePluginAgentSession,
} from "@/lib/plugin/agent-sdk"
import { createPromptsAPI } from "@/lib/plugin/api/prompts-api"
import { getPluginPromptEntry } from "@/lib/prompts/plugin-prompts"
import { routePythonHostRequest } from "./host-request-router"

jest.mock("@/lib/ai/agent/execution/agent-execution-service", () => ({
  __esModule: true,
  executeAgentTurnFromRenderer: async (prompt: string) => ({
    text: `re: ${prompt}`,
    channel: "text",
    toolsAvailable: false,
  }),
}))

const REPO = path.resolve(__dirname, "../../..")
const PYTHON = process.platform === "win32" ? "python" : "python3"
const withPython = spawnSync(PYTHON, ["--version"]).status === 0 ? describe : describe.skip

const PLUGIN = `
import asyncio
from cognia import ctx

async def conversation():
    sessions = ctx.agent.sessions
    created = await sessions.create({"title": "Wiki"})
    first = await sessions.send(created["id"], "one")
    await sessions.send(created["id"], "two", {"toolsEnabled": False})
    resumed = await sessions.resume(created["id"])
    history = await sessions.history(resumed["id"])
    await sessions.end(resumed["id"])
    return {"created": created, "first": first["text"], "history": [m["content"] for m in history]}

async def first_words():
    stream = ctx.run_streamed("Tell a long story")
    seen = []
    async for event in stream:
        seen.append(event)
        if event["type"] == "text-delta":
            break
    await stream.aclose()
    return seen

async def prompts():
    registered = await ctx.prompts.register([{"id": "outline", "title": "Outline", "defaultBody": "Plan it."}])
    text = (await ctx.prompts.resolve("outline"))["text"]
    await ctx.prompts.unregister(registered["promptIds"])
    return [registered, text]

async def log_rows():
    log = ctx.logger.child("import").withContext({"job": 7})
    await log.info("row", {"n": 1})
    return [await ctx.supports("agent.sessions.send"), await ctx.supports("fs.watch")]
`

withPython("a Python plugin process", () => {
  const db = createDbTestFixture()
  const lines: unknown[] = []
  const aborted = jest.fn()
  let dir: string
  let host: ChildProcessWithoutNullStreams
  let nextId = 0
  const waiting = new Map<
    number,
    (reply: { ok: boolean; result?: unknown; error?: string }) => void
  >()

  const logger = (scope: string[]): PluginLogger => ({
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: (...line) => void lines.push([...scope, ...line]),
    child: (name) => logger([...scope, name]),
    withContext: (context) => logger([...scope, JSON.stringify(context)]),
  })
  const context = {
    logger: logger([]),
    prompts: createPromptsAPI("demo"),
    agent: {
      sessions: {
        create: createPluginAgentSession,
        resume: resumePluginAgentSession,
        send: async (id: string, prompt: string, options?: object) =>
          (await resumePluginAgentSession(id)).send(prompt, options),
        history: async (id: string) => (await resumePluginAgentSession(id)).history(),
        end: endPluginAgentSession,
      },
      runStreamed: (_prompt: string, options: PluginAgentRunOptions) => {
        const controller = createPluginAgentRun("run-7", jest.fn())
        options.abortSignal!.addEventListener("abort", () => {
          aborted()
          controller.fail(new Error("aborted"))
        })
        // It never ends by itself: whoever reads it decides.
        controller.push({ type: "text-delta", delta: "Once" })
        return controller.run
      },
    },
  } as unknown as PluginContext

  const call = async (method: string, params: unknown) => {
    const id = ++nextId
    const reply = new Promise<{ ok: boolean; result?: unknown; error?: string }>((resolve) =>
      waiting.set(id, resolve)
    )
    host.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    const { ok, result, error } = await reply
    if (!ok) throw new Error(error)
    return result
  }
  const run = (name: string) => call("call", { function_name: name, args: [] })

  beforeAll(async () => {
    await db.initialize()
    dir = mkdtempSync(path.join(tmpdir(), "cognia-python-host-"))
    // The one substitution the app makes before it starts the host.
    const bot = readFileSync(path.join(REPO, "plugin-sdk/python/src/cognia/bot.py"), "utf8")
    const source = readFileSync(
      path.join(REPO, "crates/cognia-plugin-runtime/src/python/host.py"),
      "utf8"
    )
    writeFileSync(
      path.join(dir, "host.py"),
      source.replace('"__COGNIA_BOT_MODULE_SOURCE__"', () => JSON.stringify(bot))
    )
    writeFileSync(path.join(dir, "demo_plugin.py"), PLUGIN)
    host = spawn(PYTHON, ["-u", path.join(dir, "host.py")])
    createInterface({ input: host.stdout }).on("line", (line) => {
      const frame = JSON.parse(line)
      if (frame.type === "host_request") {
        void routePythonHostRequest(
          { ...frame, pluginId: "demo", generation: "g1", requestId: frame.id },
          { getContext: () => context }
        ).then((outcome) =>
          host.stdin.write(
            `${JSON.stringify({ type: "host_response", id: frame.id, ...outcome })}\n`
          )
        )
      } else if (waiting.has(frame.id)) {
        waiting.get(frame.id)!(frame)
        waiting.delete(frame.id)
      }
    })
    await call("import_main", { plugin_path: dir, main_module: "demo_plugin.py" })
  })
  afterAll(async () => {
    const exited = new Promise((resolve) => host.once("exit", resolve))
    host.stdin.end()
    await exited
    rmSync(dir, { recursive: true, force: true })
    await db.dispose()
  })

  it("creates, continues, resumes, reads and ends an agent session (X01)", async () => {
    const result = (await run("conversation")) as { created: { id: string } }
    expect(result).toEqual({
      created: { id: expect.any(String) },
      first: "re: one",
      history: ["one", "re: one", "two", "re: two"],
    })
    await expect(getDb().sessions.get(result.created.id)).resolves.toBeUndefined()
  })

  it("reads an agent run as it goes, and stops it by not reading on (X02)", async () => {
    await expect(run("first_words")).resolves.toEqual([
      { type: "run-start", agentId: "run-7" },
      { type: "text-delta", delta: "Once" },
    ])
    expect(aborted).toHaveBeenCalledTimes(1)
  })

  it("takes back the prompts it registered (X03)", async () => {
    await expect(run("prompts")).resolves.toEqual([
      { promptIds: ["plugin:demo/outline"] },
      "Plan it.",
    ])
    expect(getPluginPromptEntry("plugin:demo/outline")).toBeUndefined()
  })

  it("logs through a child logger and asks what it can call (X03, X04)", async () => {
    await expect(run("log_rows")).resolves.toEqual([true, false])
    expect(lines).toEqual([["import", '{"job":7}', "row", { n: 1 }]])
  })
})
