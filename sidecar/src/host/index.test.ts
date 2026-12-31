import type { AddressInfo } from "node:net"
interface FixtureRequest {
  model: string
  messages: { role: string; content?: unknown }[]
}
interface FixtureFrame {
  event?: { subtype?: string; compact_outcome?: string; content?: string }
  type: string
  envelope?: { runId: string; turnId: string; attemptId: string; sequence: number }
  attemptId?: string
  error?: unknown
  requestId?: string
  name?: string
  toolUseId?: string
  ok?: boolean
  result?: { retained?: boolean; sdkSessionId?: string; active?: boolean }
  errorCode?: string
  sendRefused?: boolean
  interrupted?: boolean
  turnId?: string
  clientTurnId?: string
  transcriptInvalidationId?: string
  capability?: string
  rpcId?: string
  method?: string
}
import test from "node:test"
import assert from "node:assert/strict"

test(
  "stdio live AI SDK session applies acknowledged Plan, approval, cancellation and elicitation controls",
  { timeout: 60_000 },
  async () => {
    const { spawn } = await import("node:child_process")
    const { createServer } = await import("node:http")
    const fs = await import("node:fs/promises")
    const os = await import("node:os")
    const path = await import("node:path")
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-live-controls-"))
    const requests: FixtureRequest[] = []
    const server = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body: FixtureRequest = JSON.parse(Buffer.concat(chunks).toString())
      requests.push(body)
      const lastUser = body.messages.findLastIndex((message) => message.role === "user")
      const prompt = String(body.messages[lastUser]?.content)
      const done = body.messages.slice(lastUser + 1).some((message) => message.role === "tool")
      const tool =
        prompt === "linger"
          ? "bash"
          : prompt === "background"
            ? "start_process"
            : prompt === "question"
              ? "ask_user"
              : prompt === "read"
                ? "read"
                : "write"
      const input =
        tool === "bash"
          ? { command: `${JSON.stringify(process.execPath)} linger.cjs`, run_in_background: true }
          : tool === "start_process"
            ? { program: "node", args: ["--version"], detached: true, cwd: workspace }
            : tool === "ask_user"
              ? { question: "Which target?" }
              : tool === "read"
                ? { file_path: path.join(workspace, "allowed.txt") }
                : { file_path: path.join(workspace, prompt + ".txt"), content: prompt }
      res.writeHead(200, { "content-type": "text/event-stream" })
      const emit = (delta: unknown, finish_reason: string | null = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "scripted-control", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
        )
      if (done || prompt.startsWith("checkpoint-")) emit({ content: "CONTROL_TURN_DONE" }, "stop")
      else
        emit(
          {
            tool_calls: [
              {
                index: 0,
                id: "call-" + requests.length,
                type: "function",
                function: { name: tool, arguments: JSON.stringify(input) },
              },
            ],
          },
          "tool_calls"
        )
      res.end("data: [DONE]\n\n")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const child = spawn(
      process.execPath,
      [new URL("../../agent-host.mjs", import.meta.url).pathname],
      {
        stdio: ["pipe", "pipe", "pipe"],
      }
    )
    let buffer = ""
    let stderr = ""
    const frames: FixtureFrame[] = []
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.stdout.on("data", (chunk) => {
      buffer += chunk
      for (;;) {
        const end = buffer.indexOf("\n")
        if (end < 0) break
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        try {
          const frame = JSON.parse(line) as FixtureFrame
          frames.push(frame)
          // The fixture owns one temporary workspace and no port allocator.
          if (
            frame.type === "host_rpc" &&
            (frame.method === "workspace.portEnv" || frame.method === "workspaceTrust.check")
          ) {
            child.stdin.write(
              JSON.stringify({
                type: "host_rpc_result",
                rpcId: frame.rpcId,
                ok: true,
                result:
                  frame.method === "workspaceTrust.check"
                    ? { restricted: false, folders: [{ path: workspace, restricted: false }] }
                    : null,
              }) + "\n"
            )
          }
        } catch {
          /* ignore non-protocol SDK diagnostics */
        }
      }
    })
    const send = (message: Record<string, unknown>) =>
      child.stdin.write(JSON.stringify({ sessionId: "live-controls", ...message }) + "\n")
    const wait = async (predicate: (frame: FixtureFrame) => boolean, start = 0) => {
      const deadline = Date.now() + 12_000
      while (Date.now() < deadline) {
        const frame = frames.slice(start).find(predicate)
        if (frame) return frame
        if (child.exitCode !== null) throw new Error(`sidecar exited: ${stderr}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error(`frame timeout: ${JSON.stringify(frames.slice(start))} ${stderr}`)
    }
    const options = {
      provider: "openai",
      execution: { runtimeAdapter: "ai-sdk" },
      model: "scripted",
      cwd: workspace,
      permissionMode: "acceptEdits",
      builtinTools: { coreFiles: true, process: true },
      backgroundProcessHost: "sidecar",
      providerCredentials: {
        apiKey: "fixture",
        protocol: "openai",
        baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      },
      pluginTools: [
        {
          name: "ask_user",
          pluginId: "human",
          description: "Ask user",
          jsonSchema: {
            type: "object",
            properties: { question: { type: "string" } },
            required: ["question"],
          },
        },
      ],
    }
    const turn = async (prompt: string, respond?: (start: number) => Promise<unknown>) => {
      const start = frames.length
      send({ type: "send", prompt, options })
      if (respond) await respond(start)
      const ended = await wait((frame) => frame.type === "session_ended", start)
      assert.equal(ended.error, undefined)
      return frames.slice(start)
    }
    let controlId = 0
    const mode = async (value: string) => {
      const requestId = "mode-" + ++controlId
      send({ type: "control", requestId, method: "setPermissionMode", params: { mode: value } })
      const receipt = await wait(
        (frame) => frame.type === "control_response" && frame.requestId === requestId
      )
      // Subsequent sends exercise the acknowledged live mode. An explicit
      // permissionMode on the next send would apply a new mode of its own.
      if (receipt.ok) Reflect.deleteProperty(options, "permissionMode")
      return receipt
    }
    const status = async () => {
      const requestId = "status-" + ++controlId
      send({ type: "control", requestId, method: "runtimeStatus" })
      return wait((frame) => frame.type === "control_response" && frame.requestId === requestId)
    }
    const refusedSend = async (overrides: Record<string, unknown>) => {
      const start = frames.length
      const requestCount = requests.length
      send({
        type: "send",
        prompt: "must-not-run",
        options: {
          ...options,
          turnId: "refused-turn",
          transcriptInvalidationId: "replacement-generation",
          ...overrides,
        },
      })
      const ended = await wait((frame) => frame.type === "session_ended", start)
      assert.equal(ended.turnId, "refused-turn")
      // The Rust supervisor releases this turn's admission only on this flag.
      assert.equal(ended.sendRefused, true)
      assert.equal(ended.transcriptInvalidationId, "replacement-generation")
      assert.equal(requests.length, requestCount, "refusal occurs before provider or tool effects")
      return ended
    }
    try {
      assert.deepEqual((await status()).result, { retained: false })
      for (const type of ["interrupt", "close"]) {
        const turnId = "stop-before-admission-" + type
        const sessionId = "live-controls"
        child.stdin.write(
          JSON.stringify({
            type: "send",
            sessionId,
            options: { ...options, turnId },
            prompt: "cancelled",
          }) +
            "\n" +
            JSON.stringify({ type, sessionId }) +
            "\n"
        )
        const ended = await wait(
          (frame) => frame.type === "session_ended" && frame.turnId === turnId
        )
        assert.equal(ended.interrupted, true)
        assert.equal(ended.sendRefused, true)
        assert.equal(ended.error, undefined)
        assert.equal(requests.length, 0)
      }
      const refused = await refusedSend({
        expectedRuntimeSessionId: "missing",
        clientTurnId: "device-turn",
      })
      assert.equal(refused.errorCode, "RUNTIME_SESSION_NOT_RETAINED")
      // A refusal never reaches a loop; the device still learns it was its send.
      assert.equal(refused.clientTurnId, "device-turn")
      assert.match(
        String(
          (
            await refusedSend({
              initialConversation: [{ role: "user", content: "private@example.com" }],
            })
          ).error
        ),
        /PII gate/
      )
      await turn("allowed")
      const retained = (await status()).result
      assert.equal(retained?.retained, true)
      assert.equal(retained?.active, false)
      assert.equal(typeof retained?.sdkSessionId, "string")
      const burstStart = frames.length
      const burstRequests = requests.length
      for (const [turnId, model] of [
        ["burst-first", "scripted-burst"],
        ["burst-second", "scripted-refused"],
      ]) {
        send({
          type: "send",
          prompt: turnId,
          options: { ...options, turnId, model, expectedRuntimeSessionId: retained!.sdkSessionId },
        })
      }
      const refusedBurst = await wait(
        (frame) => frame.type === "session_ended" && frame.turnId === "burst-second",
        burstStart
      )
      assert.equal(refusedBurst.errorCode, "RUNTIME_SESSION_NOT_RETAINED")
      assert.equal(refusedBurst.sendRefused, true)
      const admittedBurst = await wait(
        (frame) => frame.type === "session_ended" && frame.turnId === "burst-first",
        burstStart
      )
      assert.equal(admittedBurst.error, undefined)
      assert.equal(admittedBurst.sendRefused, undefined)
      assert.ok(requests.length > burstRequests)
      assert.ok(
        requests.slice(burstRequests).every((request) => request.model === "scripted-burst")
      )
      assert.equal((await status()).result?.sdkSessionId, retained?.sdkSessionId)
      for (const model of ["scripted-powerful", "scripted-fast", "scripted"]) {
        const firstRequest = requests.length
        options.model = model
        await turn(`routed-${model}`)
        assert.ok(requests.length > firstRequest)
        assert.ok(
          requests.slice(firstRequest).every((request) => request.model === model),
          "every request of the retained turn uses the model chosen for that send"
        )
        assert.equal(
          (await status()).result?.sdkSessionId,
          retained?.sdkSessionId,
          "a routed model change preserves the live conversation"
        )
      }
      const unsupportedControlStart = frames.length
      send({
        type: "control",
        requestId: "unsupported-extensions",
        method: "reloadExtensions",
        params: { options: {} },
      })
      const unsupportedReload = await wait(
        (frame) =>
          frame.type === "control_response" && frame.requestId === "unsupported-extensions",
        unsupportedControlStart
      )
      assert.equal(unsupportedReload.error, "capability_error")
      assert.equal(
        frames
          .slice(unsupportedControlStart)
          .some(
            (frame) =>
              frame.type === "capability_error" && frame.capability === "extensions.dynamic"
          ),
        true
      )
      assert.equal(
        (await refusedSend({ expectedRuntimeSessionId: "obsolete" })).errorCode,
        "RUNTIME_SESSION_NOT_RETAINED"
      )
      assert.equal(
        (await status()).result?.sdkSessionId,
        retained?.sdkSessionId,
        "a refused send leaves the retained loop intact"
      )
      assert.equal(await fs.readFile(path.join(workspace, "allowed.txt"), "utf8"), "allowed")
      assert.equal((await mode("plan")).ok, true)
      await turn("blocked")
      await assert.rejects(fs.stat(path.join(workspace, "blocked.txt")), { code: "ENOENT" })
      await turn("read")
      assert.match(JSON.stringify(requests.at(-1)!.messages), /allowed/)
      assert.equal((await mode("invalid-mode")).ok, false)
      await turn("still-blocked")
      await assert.rejects(fs.stat(path.join(workspace, "still-blocked.txt")), { code: "ENOENT" })
      await turn("question", async (start) => {
        const question = await wait((frame) => frame.type === "plugin_tool_exec", start)
        assert.equal(question.name, "ask_user")
        send({ type: "plugin_tool_response", toolUseId: question.toolUseId, result: "workspace" })
      })
      assert.equal((await mode("default")).ok, true)
      for (const decision of ["allow", "deny"]) {
        await turn(decision, async (start) => {
          const approval = await wait((frame) => frame.type === "permission_request", start)
          send({ type: "permission_response", requestId: approval.requestId, decision })
        })
      }
      assert.equal(await fs.readFile(path.join(workspace, "allow.txt"), "utf8"), "allow")
      await assert.rejects(fs.stat(path.join(workspace, "deny.txt")), { code: "ENOENT" })
      let stale!: FixtureFrame
      await turn("cancel", async (start) => {
        stale = await wait((frame) => frame.type === "permission_request", start)
        send({ type: "interrupt" })
      })
      send({ type: "permission_response", requestId: stale.requestId, decision: "allow" })
      await turn("after-cancel", async (start) => {
        const approval = await wait((frame) => frame.type === "permission_request", start)
        assert.notEqual(approval.requestId, stale.requestId)
        send({ type: "permission_response", requestId: approval.requestId, decision: "deny" })
      })
      await assert.rejects(fs.stat(path.join(workspace, "cancel.txt")), { code: "ENOENT" })
      await assert.rejects(fs.stat(path.join(workspace, "after-cancel.txt")), { code: "ENOENT" })
      assert.equal((await mode("acceptEdits")).ok, true)
      await turn("restored")
      assert.equal(await fs.readFile(path.join(workspace, "restored.txt"), "utf8"), "restored")
      assert.equal((await mode("bypassPermissions")).ok, true)
      // Exercise the real stdio command decoder and session reuse. A local
      // extractive summary makes this independent of a summarizer service.
      const rangeId = "range-controls"
      const sendCheckpoint = async (turnId: string) => {
        const start = frames.length
        send({
          type: "send",
          sessionId: rangeId,
          prompt: "checkpoint-" + turnId,
          options: { ...options, turnId, compaction: { useAISummarization: false } },
        })
        const ended = await wait((frame) => frame.type === "session_ended", start)
        assert.equal(ended.error, undefined)
      }
      const compactFrom = async (fromTurnId: string) => {
        const start = frames.length
        send({ type: "compact", sessionId: rangeId, fromTurnId })
        return (
          await wait(
            (frame) =>
              frame.event?.subtype === "compact_boundary" || !!frame.event?.compact_outcome,
            start
          )
        ).event
      }
      await sendCheckpoint("first")
      await sendCheckpoint("second")
      const boundary = await compactFrom("second")
      assert.equal(boundary?.subtype, "compact_boundary", JSON.stringify(boundary))
      const expired = await compactFrom("second")
      assert.equal(expired?.compact_outcome, "failed")
      await sendCheckpoint("third")
      const inputs = requests
        .at(-1)!
        .messages.filter((m) => m.role === "user")
        .map((m) => m.content)
      assert.ok(inputs.includes("checkpoint-first"))
      assert.ok(!inputs.includes("checkpoint-second"))
      assert.match(JSON.stringify(inputs), /checkpoint-second/)
      await turn("background")
      const backgroundResult = requests
        .at(-1)!
        .messages.filter((message) => message.role === "tool")
        .at(-1)
      assert.match(JSON.stringify(backgroundResult), /jobId/)
      assert.doesNotMatch(JSON.stringify(backgroundResult), /jobs.spawn.*timed out/)
      await fs.writeFile(
        path.join(workspace, "linger.cjs"),
        [
          "const fs=require('node:fs');",
          "fs.writeFileSync('linger.pid',String(process.pid));",
          "const timer=setInterval(()=>{},100);",
          "process.once('SIGTERM',()=>{clearInterval(timer);fs.writeFileSync('linger.stopped','clean');});",
        ].join("")
      )
      await turn("linger")
      const deadline = Date.now() + 5_000
      let pid = 0
      while (!pid && Date.now() < deadline) {
        pid = await fs.readFile(path.join(workspace, "linger.pid"), "utf8").then(Number, () => 0)
        if (!pid) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.ok(pid, "real background writer must start before EOF")
      const exited = new Promise((resolve) => child.once("exit", resolve))
      child.stdin.end()
      assert.equal(await exited, 0)
      let alive = true
      while (alive && Date.now() < deadline) {
        try {
          process.kill(pid, 0)
        } catch {
          alive = false
        }
        if (alive) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.equal(alive, false, "EOF must clean the owned background process")
      assert.equal(await fs.readFile(path.join(workspace, "linger.stopped"), "utf8"), "clean")
    } finally {
      child.kill("SIGKILL")
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      await fs.rm(workspace, { recursive: true, force: true })
    }
  }
)

test("the host waits for stdout drain before writing more frames", async () => {
  const { createAgentHost } = await import("./index.ts")
  const { PassThrough } = await import("node:stream")
  const output = new PassThrough({ highWaterMark: 1 })
  const host = createAgentHost({ output })
  const write = (id: number) => host.emitForTests({ id })
  write(1)
  write(2)
  assert.equal(output.readableLength, Buffer.byteLength('{"id":1}\n'))
  assert.equal(String(output.read()), '{"id":1}\n')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(String(output.read()), '{"id":2}\n')
  output.end()
})

test("creating hosts installs no process handlers and isolates observers", async () => {
  const { createAgentHost } = await import("./index.ts")
  const beforeExit = process.listenerCount("beforeExit")
  const uncaught = process.listenerCount("uncaughtException")
  const first = createAgentHost()
  const second = createAgentHost()
  first.emitObservers.add(() => {})
  assert.equal(second.emitObservers.size, 0)
  assert.equal(process.listenerCount("beforeExit"), beforeExit)
  assert.equal(process.listenerCount("uncaughtException"), uncaught)
})

test(
  "pre-send rejection retains the replacement transcript generation",
  { timeout: 20_000 },
  async () => {
    const { spawn } = await import("node:child_process")
    const { createInterface } = await import("node:readline")
    const { once } = await import("node:events")
    const child = spawn(
      process.execPath,
      [new URL("../../agent-host.mjs", import.meta.url).pathname],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, COGNIA_SIDECAR_ENGINES: "ai-sdk" },
      }
    )
    const exited = once(child, "exit")
    const lines = createInterface({ input: child.stdout })
    child.stderr.resume()
    try {
      const ended = await new Promise<FixtureFrame>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("host rejection timed out")), 15_000)
        lines.on("line", (line) => {
          let frame: FixtureFrame
          try {
            frame = JSON.parse(line)
          } catch {
            return
          }
          if (frame.type === "ready")
            child.stdin.write(
              JSON.stringify({
                type: "send",
                sessionId: "rejected-replacement",
                prompt: "must not run",
                options: {
                  provider: "openai",
                  execution: { runtimeAdapter: "ai-sdk", capabilities: { effective: [] } },
                  turnId: "replacement-turn",
                  transcriptInvalidationId: "replacement-generation",
                  subagentRuntime: { contextMode: "fork" },
                },
              }) + "\n"
            )
          if (frame.type === "session_ended") {
            clearTimeout(timer)
            resolve(frame)
          }
        })
      })
      assert.match(String(ended.error), /unsupported capability/)
      assert.equal(ended.transcriptInvalidationId, "replacement-generation")
      assert.equal(ended.turnId, "replacement-turn")
    } finally {
      lines.close()
      child.stdin.end()
      child.kill()
      await exited
    }
  }
)

test("loadConfiguredEngines rejects an unknown engine list instead of throwing", async () => {
  const { loadConfiguredEngines } = await import("./index.ts")
  let pending: Promise<void> | undefined
  assert.doesNotThrow(() => {
    pending = loadConfiguredEngines({ COGNIA_SIDECAR_ENGINES: "ai-sdk,bogus" })
  })
  await assert.rejects(pending!, /unknown engines: bogus/)
})

test(
  "a turn sent right after a telemetry config is traced, and every later turn of the retained loop under its own trace (A05, F10)",
  { timeout: 45_000 },
  async () => {
    const { spawn } = await import("node:child_process")
    const { createServer } = await import("node:http")
    const { once } = await import("node:events")
    const model = createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain the request body
      }
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(
        `data: ${JSON.stringify({ id: "traced", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`
      )
      res.end("data: [DONE]\n\n")
    })
    const exportedTraceIds = new Set<string>()
    const collector = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString()) as {
          resourceSpans?: { scopeSpans?: { spans?: { traceId: string }[] }[] }[]
        }
        for (const resource of payload.resourceSpans ?? [])
          for (const scope of resource.scopeSpans ?? [])
            for (const span of scope.spans ?? []) exportedTraceIds.add(span.traceId)
      } catch {
        // Not OTLP JSON; nothing to record.
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}")
    })
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve))
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve))
    const env: Record<string, string | undefined> = {
      ...process.env,
      COGNIA_SIDECAR_ENGINES: "ai-sdk",
    }
    for (const key of Object.keys(env)) if (/^(OTEL_|LANGFUSE_)/.test(key)) delete env[key]
    // A slow exporter SDK load (a cold disk, an endpoint scanner): the first
    // send arrives long before the telemetry config it followed is applied.
    const { createRequire } = await import("node:module")
    const { pathToFileURL } = await import("node:url")
    const sdkNode = pathToFileURL(
      createRequire(new URL("../../package.json", import.meta.url)).resolve(
        "@opentelemetry/sdk-node"
      )
    ).href
    const slowSdk = `await new Promise((resolve) => setTimeout(resolve, 1500)); import sdk from ${JSON.stringify(sdkNode)}; export const NodeSDK = sdk.NodeSDK;`
    const hook = `import { registerHooks } from "node:module"; registerHooks({ resolve(specifier, context, next) { if (specifier === "@opentelemetry/sdk-node") return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(slowSdk)}), shortCircuit: true }; return next(specifier, context); } });`
    const child = spawn(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(hook)}`,
        new URL("../../agent-host.mjs", import.meta.url).pathname,
      ],
      { stdio: ["pipe", "pipe", "pipe"], env }
    )
    const exited = once(child, "exit")
    const frames: FixtureFrame[] = []
    let buffer = ""
    let stderr = ""
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.stdout.on("data", (chunk) => {
      buffer += chunk
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        try {
          frames.push(JSON.parse(line) as FixtureFrame)
        } catch {
          /* ignore non-protocol output */
        }
      }
    })
    const waitForEnd = async (count: number) => {
      const deadline = Date.now() + 15_000
      while (frames.filter((frame) => frame.type === "session_ended").length < count) {
        if (child.exitCode !== null) throw new Error(`sidecar exited: ${stderr}`)
        if (Date.now() > deadline)
          throw new Error(`no session_ended: ${JSON.stringify(frames)} ${stderr}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      const ended = frames.filter((frame) => frame.type === "session_ended")[count - 1]
      assert.equal(ended?.error, undefined, stderr)
    }
    const turn = (n: number) => {
      const traceId = String(n).repeat(32)
      return {
        traceId,
        options: {
          provider: "openai",
          execution: {
            runtimeAdapter: "ai-sdk",
            identity: { runId: `run-${n}`, attemptId: `attempt-${n}` },
          },
          model: "scripted",
          turnId: `turn-${n}`,
          traceId,
          traceparent: `00-${traceId}-${String(n).repeat(16)}-01`,
          providerCredentials: {
            apiKey: "fixture",
            protocol: "openai",
            baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
          },
        },
      }
    }
    try {
      const first = turn(1)
      // One write: the send is read in the same tick as the telemetry config,
      // before the exporter SDK has loaded.
      child.stdin.write(
        JSON.stringify({
          type: "telemetry",
          revision: 1,
          config: {
            otlp: {
              endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}/v1/traces`,
            },
          },
        }) +
          "\n" +
          JSON.stringify({
            type: "send",
            sessionId: "traced",
            prompt: "first",
            options: first.options,
          }) +
          "\n"
      )
      await waitForEnd(1)
      // A paired device's turn: the Host's id, and the device's beside it.
      const second = turn(2)
      Object.assign(second.options, { clientTurnId: "device-turn" })
      child.stdin.write(
        JSON.stringify({
          type: "send",
          sessionId: "traced",
          prompt: "second",
          options: second.options,
        }) + "\n"
      )
      await waitForEnd(2)
      // Closing stdin flushes telemetry before the process exits.
      child.stdin.end()
      await exited
      assert.ok(
        exportedTraceIds.has(first.traceId),
        `first turn untraced: ${[...exportedTraceIds]}`
      )
      assert.ok(
        exportedTraceIds.has(second.traceId),
        `second turn reused the first trace: ${[...exportedTraceIds]}`
      )
      // The event path carries the same per-turn identity: each turn's
      // envelopes name its own run and attempt, numbered from 0.
      const envelopes = frames
        .filter((frame) => frame.type === "agent_event")
        .map((frame) => frame.envelope!)
      for (const n of [1, 2]) {
        const own = envelopes.filter((envelope) => envelope.turnId === `turn-${n}`)
        assert.ok(own.length > 0, `no envelopes for turn-${n}`)
        assert.deepEqual(
          [...new Set(own.map((envelope) => `${envelope.runId}/${envelope.attemptId}`))],
          [`run-${n}/attempt-${n}`]
        )
        assert.equal(own[0]!.sequence, 0)
      }
      const ended = frames.filter((frame) => frame.type === "session_ended")
      assert.deepEqual(
        ended.map((frame) => frame.attemptId),
        ["attempt-1", "attempt-2"]
      )
      const clientIds = (turnId: string) => [
        ...new Set(
          frames
            .filter((frame) => (frame.turnId ?? frame.envelope?.turnId) === turnId)
            .map((frame) => frame.clientTurnId)
        ),
      ]
      assert.deepEqual(clientIds("turn-1"), [undefined])
      assert.deepEqual(clientIds("turn-2"), ["device-turn"])
    } finally {
      if (child.exitCode === null) child.kill()
      model.closeAllConnections()
      collector.closeAllConnections()
      await new Promise((resolve) => model.close(resolve))
      await new Promise((resolve) => collector.close(resolve))
    }
  }
)

test("a closed output releases the backpressure queue and listeners", async () => {
  const { createAgentHost } = await import("./index.ts")
  const { PassThrough } = await import("node:stream")
  const output = new PassThrough({ highWaterMark: 1 })
  const host = createAgentHost({ output })
  host.emitForTests({ id: 1 })
  host.emitForTests({ id: 2 })
  output.destroy()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(output.listenerCount("drain"), 0)
  assert.equal(output.listenerCount("error"), 0)
})

test("queued write failure releases subsequent frames", async () => {
  const { createAgentHost } = await import("./index.ts")
  const { PassThrough } = await import("node:stream")
  const output = new PassThrough()
  let writes = 0
  output.write = () => {
    writes++
    if (writes === 2) throw Error("write failed")
    return writes !== 1
  }
  const host = createAgentHost({ output })
  for (const id of [1, 2, 3]) host.emitForTests({ id })
  output.emit("drain")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(writes, 3)
  assert.equal(output.listenerCount("close"), 0)
})

test(
  "an uncaught exception ends the process, but only after the turn that runs",
  { timeout: 45_000 },
  async () => {
    const { spawn } = await import("node:child_process")
    const { createServer } = await import("node:http")
    const { once } = await import("node:events")
    let finishReply = () => {}
    const replyStarted = Promise.withResolvers<void>()
    const model = createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain the request body
      }
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "slow", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(chunk({ content: "half" }, null))
      finishReply = () => res.end(chunk({ content: " done" }, "stop") + "data: [DONE]\n\n")
      replyStarted.resolve()
    })
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve))
    const hook = `process.on("SIGUSR2", () => { throw new Error("escaped") })`
    const child = spawn(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(hook)}`,
        new URL("../../agent-host.mjs", import.meta.url).pathname,
      ],
      {
        stdio: ["pipe", "pipe", "ignore"],
        env: { ...process.env, COGNIA_SIDECAR_ENGINES: "ai-sdk" },
      }
    )
    const exited = once(child, "exit")
    const frames: FixtureFrame[] = []
    let buffer = ""
    child.stdout.on("data", (chunk) => {
      buffer += chunk
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (!line) continue
        const frame = JSON.parse(line) as FixtureFrame
        frames.push(frame)
        if (frame.type === "host_rpc")
          child.stdin.write(
            JSON.stringify({
              type: "host_rpc_result",
              rpcId: frame.rpcId,
              ok: true,
              result: { jobs: [] },
            }) + "\n"
          )
      }
    })
    const seen = async (type: string) => {
      const deadline = Date.now() + 20_000
      while (!frames.some((frame) => frame.type === type)) {
        assert.ok(Date.now() < deadline, `no ${type} in ${JSON.stringify(frames)}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    try {
      await seen("ready")
      child.stdin.write(
        JSON.stringify({
          type: "send",
          sessionId: "slow",
          prompt: "hello",
          options: {
            turnId: "turn-1",
            provider: "scripted",
            model: "scripted",
            toolSurface: "none",
            execution: { specVersion: 2, runtimeAdapter: "ai-sdk", identity: { runId: "r1" } },
            providerCredentials: {
              apiKey: "fixture",
              protocol: "openai",
              baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
            },
          },
        }) + "\n"
      )
      await Promise.race([replyStarted.promise, seen("session_ended")])
      child.kill("SIGUSR2")
      await seen("host_retiring")
      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.equal(child.exitCode, null, "the turn was cut off")
      finishReply()
      assert.deepEqual(await exited, [1, null])
      const ended = frames.filter((frame) => frame.type === "session_ended")
      assert.equal(ended.length, 1)
      assert.equal(ended[0]?.error, undefined)
      assert.ok(frames.some((frame) => frame.type === "turn_settled"))
      assert.deepEqual(
        frames.flatMap((frame) => (frame.type === "host_rpc" ? [frame.method] : [])),
        ["jobs.return"],
        "the process left the jobs of the conversation alone"
      )
    } finally {
      child.kill("SIGKILL")
      model.closeAllConnections()
      model.close()
    }
  }
)
