// Same read, approval and worker fence on each AI SDK entry. Keep the real
// broker and child process, substituting only the Host replies and RSS sampler.
import assert from "node:assert/strict"
import { test } from "node:test"
import { fakeSandboxRss } from "../../../test-support/sandbox-rss.ts"
import { createWorkerToolAdmission } from "../../policy/fence/admission.ts"
import { callToolResultToText } from "./ai-sdk-output.ts"
import { createAiSdkToolSearchController } from "./ai-sdk-tool-search.ts"
import { buildAiSdkTools } from "./ai-sdk.ts"

const children = fakeSandboxRss()
const target = "mcp__cognia-tools__file_info"
const broker = "mcp__cognia-tools__run_code"
const input = { path: process.cwd() }
const entries = ["direct", "call_deferred_tool", "run_code"] as const
const cases = ["allow", "rule-deny", "worker-deny", "stop"] as const

for (const entry of entries) {
  for (const scenario of cases) {
    test(`tool entry matrix / ${entry} / ${scenario}`, { timeout: 12_000 }, async (t) => {
      const nested = entry === "run_code"
      const spawned = children.size
      if (nested) {
        const before = process.env.COGNIA_CODE_SANDBOX_LAUNCHER
        process.env.COGNIA_CODE_SANDBOX_LAUNCHER = JSON.stringify(["/usr/bin/env"])
        t.after(() => {
          if (before === undefined) delete process.env.COGNIA_CODE_SANDBOX_LAUNCHER
          else process.env.COGNIA_CODE_SANDBOX_LAUNCHER = before
        })
      }
      const sessionId = `matrix-${entry}-${scenario}`
      const stop = new AbortController()
      const pendingApprovals = new Map()
      const frames: Record<string, unknown>[] = []
      const admitted: unknown[] = []
      const reviewed: string[] = []
      let denied = 0
      const workerToolAdmission = createWorkerToolAdmission({
        sessionId,
        onDenied() {
          denied++
        },
        hostRpc: {
          async call(method, params) {
            const { toolName, sessionId: id } = params as Record<string, unknown>
            assert.equal(id, sessionId)
            assert.equal(method, "worker.admitTool")
            admitted.push(toolName)
            return {
              allowed: !(toolName === target && scenario === "worker-deny"),
              leaseTtlMs: 60_000,
            }
          },
        },
      })
      const tools = buildAiSdkTools({
        sessionId,
        pendingApprovals,
        workerToolAdmission,
        sendOptions: {
          permissionMode: "bypassPermissions",
          builtinTools: { fileExtras: true },
          execution: { composition: { toolPresentation: "both" } },
          toolPermissionRules: [
            { tool: target, decision: scenario === "rule-deny" ? "deny" : "ask" },
          ],
        },
        emit(frame) {
          frames.push(frame)
          if (frame.type === "permission_request") {
            queueMicrotask(() => {
              assert.ok(pendingApprovals.has(frame.requestId))
              if (scenario === "stop") stop.abort()
              else pendingApprovals.get(frame.requestId).resolve({ behavior: "allow" })
            })
          }
        },
        reviewToolOutput(name, _id, output, isError, effective) {
          reviewed.push(name)
          if (name !== target) return
          assert.equal(isError, false)
          assert.deepEqual(effective, input)
          assert.equal(JSON.parse(callToolResultToText(output)).isDirectory, true)
          return { reviewed: true }
        },
      })
      const options = {
        toolCallId: "matrix-call",
        messages: [],
        context: {},
        abortSignal: stop.signal,
      }
      async function invoke() {
        if (entry === "direct") return tools.file_info!.execute!(input, options)
        if (entry === "call_deferred_tool") {
          const search = createAiSdkToolSearchController({ tools, force: true, maxActiveTools: 2 })!
          assert.ok(search.activeToolNames().includes(entry))
          assert.ok(!search.activeToolNames().includes("file_info"))
          const result = await search.tools[entry]!.execute!(
            { tool_name: "file_info", arguments: input },
            options
          )
          assert.equal((result as { targetToolName: string }).targetToolName, "file_info")
          return (result as { output: unknown }).output
        }
        const source = `return await cognia.file_info(${JSON.stringify(input)})`
        const result = await tools.run_code!.execute!({ source }, options)
        return JSON.parse(String(result)).result
      }

      if (scenario === "allow") assert.deepEqual(await invoke(), { reviewed: true })
      else
        await assert.rejects(
          invoke(),
          scenario === "rule-deny"
            ? /denied/
            : scenario === "worker-deny"
              ? /admission is closed/
              : nested
                ? /"phase":"cancelled"/
                : /interrupted|aborted/
        )
      assert.equal(pendingApprovals.size, 0)
      const prompts = frames.filter((frame) => frame.type === "permission_request")
      assert.deepEqual(
        prompts.map((frame) => frame.toolName),
        scenario === "rule-deny" ? [] : [target]
      )
      assert.deepEqual(
        frames
          .filter((frame) => frame.type === "permission_interrupted")
          .map((frame) => [frame.requestId, frame.reason]),
        scenario === "stop" ? [[prompts[0]!.requestId, "aborted"]] : []
      )
      assert.equal(denied, scenario === "worker-deny" ? 1 : 0)
      assert.deepEqual(admitted, [
        ...(nested ? [broker] : []),
        ...(scenario === "allow" || scenario === "worker-deny" ? [target] : []),
      ])
      assert.deepEqual(reviewed, [
        ...(scenario === "allow" ? [target] : []),
        ...(nested ? [broker] : []),
      ])
      if (nested) {
        assert.equal(children.size, spawned + 1)
        const child = [...children].at(-1)!
        assert.throws(() => process.kill(child, 0), { code: "ESRCH" })
      }
    })
  }
}
