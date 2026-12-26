// The sandbox is the security boundary for Code mode, so these tests assert
// what generated code CANNOT reach at least as hard as what it can.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"

import { parseSandboxLauncher } from "../../../platform/process/env.ts"
import {
  CallBudget,
  NestedToolError,
  SandboxUnavailableError,
  assertSandboxable,
  probeSandbox,
  RSS_SAMPLE_INTERVAL_MS,
  RSS_SAMPLE_NEAR_LIMIT_INTERVAL_MS,
  readProcessGroupRssBytes,
  resolveSandboxSpawn,
  rssSampleDelay,
  runCodeProgram,
  sandboxChildPath,
  sandboxEnv,
} from "./supervisor.ts"
import type { CodeModeLimits, SandboxProbe } from "./supervisor.ts"
import type { CodeRunCall } from "./trace.ts"
import {
  disposeForegroundGroups,
  hasSessionForegroundGroups,
  retireForegroundGroups,
} from "../../state/foreground-groups.ts"

// `/usr/bin/env` is a real exec wrapper that passes fds through, so it
// exercises the launcher path end to end without needing bwrap installed.
const TEST_LAUNCHER = ["/usr/bin/env"]
const SANDBOXED = { canSpawnProcess: true, strictSandbox: true, launcher: TEST_LAUNCHER }

test(
  "source Bun executes code, brokers IPC and enforces time and RSS budgets",
  {
    skip: !process.env.COGNIA_TEST_BUN,
  },
  () => {
    const moduleUrl = new URL("./supervisor.ts", import.meta.url).href
    const source = `
    import assert from "node:assert/strict";
    const {runCodeProgram,CODE_MODE_LIMITS}=await import(${JSON.stringify(moduleUrl)});
    const probe={canSpawnProcess:true,strictSandbox:true,launcher:["/usr/bin/env"]};
    const callTool=async(name,input)=>({name,input});
    const value=await runCodeProgram({source:"return 6 * 7",probe,callTool});
    assert.equal(value.result,42);
    const ipc=await runCodeProgram({source:'return await cognia.read({path:"sample.ts"})',probe,callTool});
    assert.deepEqual(ipc.result,{name:"read",input:{path:"sample.ts"}});
    assert.equal(ipc.callsUsed,1);
    const timed=await runCodeProgram({source:"while(true){}",probe,callTool,config:{...CODE_MODE_LIMITS,wallTimeMs:100}});
    assert.equal(timed.limit?.kind,"wall-time");
    const memory=await runCodeProgram({source:"while(true){}",probe,callTool,config:{...CODE_MODE_LIMITS,wallTimeMs:3000,maxMemoryBytes:1}});
    assert.equal(memory.limit?.kind,"memory");
    console.log("source-bun-code-ok");`
    const output = execFileSync(process.env.COGNIA_TEST_BUN!, ["--eval", source], {
      encoding: "utf8",
      timeout: 10_000,
    })
    assert.match(output, /source-bun-code-ok/)
  }
)

/** Run a program with a recording tool broker. */
async function run(
  source: string,
  options: {
    config?: CodeModeLimits
    toolImpl?: (name: string, input: unknown, signal: AbortSignal) => unknown
    signal?: AbortSignal
    sessionId?: string
    onCall?: (call: CodeRunCall) => void
  } = {}
) {
  const calls: { name: string; input: unknown; ordinal: number }[] = []
  const trace: CodeRunCall[] = []
  const result = await runCodeProgram({
    source,
    probe: SANDBOXED,
    config: options.config,
    signal: options.signal,
    sessionId: options.sessionId,
    callTool: async (name, input, signal, ordinal) => {
      calls.push({ name, input, ordinal })
      if (options.toolImpl) return options.toolImpl(name, input, signal)
      return { ok: true, name }
    },
    onCall:
      options.onCall ??
      ((call) => {
        trace.push(call)
      }),
  })
  return {
    ...result,
    calls: calls.map(({ name, input }) => ({ name, input })),
    trace,
    ordinals: calls.map((c) => c.ordinal),
  }
}

test("fails closed when no strict sandbox is available", () => {
  assert.throws(
    () => assertSandboxable({ canSpawnProcess: true, strictSandbox: false, launcher: null }),
    (error) => error instanceof SandboxUnavailableError && error.reason === "no-strict-sandbox"
  )
  assert.throws(
    () => assertSandboxable({ canSpawnProcess: false, strictSandbox: true }),
    (error) => error instanceof SandboxUnavailableError && error.reason === "no-fork"
  )
  assert.throws(
    () => assertSandboxable({ canSpawnProcess: true, strictSandbox: true, launcher: null }),
    (error) => error instanceof SandboxUnavailableError && error.reason === "no-strict-sandbox"
  )
})

test("an unprobed host is treated as unsandboxed", () => {
  assert.throws(() => assertSandboxable(undefined), SandboxUnavailableError)
  // Deliberately malformed: a probe with no fields at all.
  assert.throws(() => assertSandboxable({} as SandboxProbe), SandboxUnavailableError)
})

test("probeSandbox reports strictSandbox only when a launcher is configured", () => {
  assert.equal(probeSandbox({ launcher: null }).strictSandbox, false)
  assert.equal(probeSandbox({ launcher: TEST_LAUNCHER }).strictSandbox, true)
})

test("the launcher must be a non-empty array of non-empty strings", () => {
  assert.equal(parseSandboxLauncher(undefined), null)
  assert.equal(parseSandboxLauncher(""), null)
  assert.equal(parseSandboxLauncher("not json"), null)
  assert.equal(parseSandboxLauncher("[]"), null)
  assert.equal(parseSandboxLauncher('["ok", ""]'), null)
  assert.equal(parseSandboxLauncher('["ok", 1]'), null)
  assert.deepEqual(parseSandboxLauncher('["/usr/bin/env"]'), ["/usr/bin/env"])
})

// A malformed launcher must read as "absent" — which fails closed — rather
// than throwing, so a misconfigured host degrades instead of crashing.
test("a malformed launcher fails closed rather than throwing", () => {
  assert.equal(probeSandbox({ launcher: parseSandboxLauncher("{oops") }).strictSandbox, false)
})

test("the child environment is built by construction, not by deletion", () => {
  const env = sandboxEnv()
  // The sidecar's own env carries ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN;
  // an allow-list is the only thing that keeps future secrets out too.
  assert.deepEqual(Object.keys(env).sort(), ["COGNIA_CODE_SANDBOX_CHILD", "NODE_ENV"])
})

test("compiled executables self-exec the run-code role through the strict launcher", () => {
  assert.deepEqual(
    resolveSandboxSpawn({
      standalone: true,
      launcher: ["/sandbox", "--profile", "strict"],
      execPath: "/dist/cognia-agent",
      childPath: "/$bunfs/root/sandbox-child.mjs",
      maxMemoryBytes: 64 * 1024 * 1024,
    }),
    {
      command: "/sandbox",
      args: ["--profile", "strict", "/dist/cognia-agent"],
      env: {
        BUN_OPTIONS: "--smol",
        COGNIA_CODE_SANDBOX_CHILD: "1",
        COGNIA_ROLE: "run-code",
        NODE_ENV: "development",
      },
    }
  )
})

test("a packaged sidecar runs the compiled child, a checkout the TypeScript one", () => {
  // Node refuses to strip types below node_modules, where the npm CLI is installed.
  const packaged = "file:///app/node_modules/@cognia/agent-cli/dist/sidecar/agent-host-core.mjs"
  const dir = "/app/node_modules/@cognia/agent-cli/dist/sidecar"
  assert.equal(
    sandboxChildPath(packaged, () => true),
    `${dir}/sandbox-child.mjs`
  )
  assert.equal(
    sandboxChildPath("file:///repo/sidecar/run-code/supervisor.ts", () => false),
    "/repo/sidecar/run-code/sandbox-child.ts"
  )
})

test("source runtimes keep the physical sandbox child and V8 memory limit", () => {
  assert.deepEqual(
    resolveSandboxSpawn({
      standalone: false,
      launcher: ["/sandbox"],
      execPath: "/usr/bin/node",
      childPath: "/repo/sandbox-child.mjs",
      maxMemoryBytes: 64 * 1024 * 1024,
    }),
    {
      command: "/sandbox",
      args: ["/usr/bin/node", "--max-old-space-size=64", "/repo/sandbox-child.mjs"],
      env: {
        COGNIA_CODE_SANDBOX_CHILD: "1",
        NODE_ENV: "development",
      },
    }
  )
})

test("source Bun uses the physical child without a V8-only memory flag", () => {
  const target = resolveSandboxSpawn({
    standalone: false,
    bun: true,
    launcher: ["/sandbox"],
    execPath: "/usr/bin/bun",
    childPath: "/repo/sandbox-child.mjs",
    maxMemoryBytes: 64 * 1024 * 1024,
  })
  assert.deepEqual(target.args, ["/usr/bin/bun", "--smol", "/repo/sandbox-child.mjs"])
  assert.equal(target.env.COGNIA_ROLE, undefined)
  assert.equal(target.env.COGNIA_CODE_SANDBOX_CHILD, "1")
})

test("process-group RSS sums the sandbox wrapper and every descendant", async () => {
  assert.equal(
    await readProcessGroupRssBytes(42, {
      execFileImpl(_command, _args, _options, callback) {
        callback(null, " 42 42 1024\n 43 42 2048\n 99 99 4096\n")
      },
    }),
    3 * 1024 * 1024
  )
})

test("process-group RSS fails closed when the OS measurement is unavailable", async () => {
  await assert.rejects(
    readProcessGroupRssBytes(42, {
      execFileImpl(_command, _args, _options, callback) {
        callback(Object.assign(new Error("ps unavailable"), { code: 1 }), "")
      },
    }),
    /cannot enforce sandbox memory limit/
  )
  await assert.rejects(
    readProcessGroupRssBytes(42, {
      execFileImpl(_command, _args, _options, callback) {
        callback(null, " 99 99 4096\n")
      },
    }),
    /process group RSS is unavailable/
  )
})

// CM-13: a synchronous `ps` every 25 ms held the sidecar's event loop, which
// every session on the Host shares.
test("process-group RSS sampling does not block the event loop", async () => {
  let answer: () => void = () => {}
  const pending = readProcessGroupRssBytes(7, {
    execFileImpl(_command, _args, _options, callback) {
      answer = () => callback(null, "7 7 1\n")
    },
  })
  let ticked = false
  await new Promise<void>((resolve) =>
    setImmediate(() => {
      ticked = true
      resolve()
    })
  )
  assert.equal(ticked, true, "the loop ran while the sample was outstanding")
  answer()
  assert.equal(await pending, 1024)
})

// CM-13: one `ps` every 25 ms from spawn on starved the sandbox child's own
// exec on a Mac whose endpoint-security agent screens every exec, so each
// consecutive run started slower than the last until short programs hit the
// wall time.
test("memory samples slow down far from the limit and tighten near it", () => {
  assert.equal(rssSampleDelay(10 * 1024 * 1024, 256 * 1024 * 1024), RSS_SAMPLE_INTERVAL_MS)
  assert.equal(
    rssSampleDelay(128 * 1024 * 1024, 256 * 1024 * 1024),
    RSS_SAMPLE_NEAR_LIMIT_INTERVAL_MS
  )
  assert.ok(RSS_SAMPLE_INTERVAL_MS >= 10 * RSS_SAMPLE_NEAR_LIMIT_INTERVAL_MS)
})

test("a run samples memory from the child's READY at the slow pace", async () => {
  const sampledAt: number[] = []
  let started = 0
  const outcome = await runCodeProgram({
    source: "for (let i = 0; i < 12; i++) await cognia.read({ i }); return 1",
    probe: SANDBOXED,
    config: smallConfig(),
    callTool: async () => {
      started ||= Date.now()
      await new Promise((resolve) => setTimeout(resolve, 50))
      return { ok: true }
    },
    readRss: async () => {
      sampledAt.push(Date.now())
      return 1024
    },
  })
  assert.ok(outcome.ok)
  assert.ok(sampledAt.length >= 1, "the sandbox is still watched")
  assert.ok(sampledAt[0]! <= started, "the program starts only after the first sample")
  // About 600 ms of program: a handful of samples, not one every 25 ms.
  assert.ok(sampledAt.length <= 6, `sampled ${sampledAt.length} times`)
})

test("a run near its memory limit samples at the tight pace", async () => {
  let samples = 0
  const config = smallConfig()
  const outcome = await runCodeProgram({
    source: "for (let i = 0; i < 8; i++) await cognia.read({ i }); return 1",
    probe: SANDBOXED,
    config,
    callTool: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      return { ok: true }
    },
    readRss: async () => {
      samples += 1
      return Math.ceil(config.maxMemoryBytes * 0.6)
    },
  })
  assert.ok(outcome.ok)
  assert.ok(samples >= 8, `sampled ${samples} times in ~400 ms`)
})

test("runs a program and returns its value", async () => {
  const outcome = await run("return 1 + 1")
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result, 2)
})

test("routes an SDK call through the host tool broker", async () => {
  const outcome = await run('return await cognia.read({ path: "a.ts" })', {
    toolImpl: () => ({ text: "contents" }),
  })
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result, { text: "contents" })
  assert.deepEqual(outcome.calls, [{ name: "read", input: { path: "a.ts" } }])
  assert.equal(outcome.callsUsed, 1)
})

test("surfaces a tool error to the program without killing the run", async () => {
  const outcome = await run(
    'try { await cognia.read({}); return "no-throw" } catch (e) { return e.message }',
    {
      toolImpl: () => {
        throw new Error("path is required")
      },
    }
  )
  assert.equal(outcome.ok, true)
  assert.match(String(outcome.result), /path is required/)
})

// ---- what the sandbox must not reach ---------------------------------------

test("has no process, require, or module", async () => {
  const outcome = await run(
    "return [typeof process, typeof require, typeof module, typeof globalThis.process]"
  )
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result, ["undefined", "undefined", "undefined", "undefined"])
})

test("has no network or timer globals", async () => {
  const outcome = await run(
    "return [typeof fetch, typeof XMLHttpRequest, typeof setTimeout, typeof setInterval, typeof Buffer]"
  )
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result, [
    "undefined",
    "undefined",
    "undefined",
    "undefined",
    "undefined",
  ])
})

test("cannot generate code from strings", async () => {
  const outcome = await run('try { eval("1") ; return "eval-ran" } catch (e) { return "blocked" }')
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result, "blocked")
})

test("cannot build a function from a string", async () => {
  const outcome = await run(
    'try { new Function("return 1")(); return "fn-ran" } catch (e) { return "blocked" }'
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result, "blocked")
})

test("cannot reach the host realm through a constructor", async () => {
  // The classic vm escape: climb to the host Function via a foreign object's
  // constructor. `cognia`'s methods are the only host-provided functions.
  const outcome = await run(
    'try { return cognia.read.constructor("return typeof process")() } catch (e) { return "blocked" }'
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result, "blocked")
})

test("cannot reach the host realm through a tool RESULT's prototype", async () => {
  // Results cross the boundary as JSON text and are revived inside the sandbox
  // precisely so their prototype chain is the sandbox's, not the child's.
  const outcome = await run(
    'const r = await cognia.read({}); try { return r.constructor.constructor("return typeof process")() } catch (e) { return "blocked" }',
    { toolImpl: () => ({ text: "x" }) }
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result, "blocked")
})

test("cannot reach the host realm through a rejected call's Error", async () => {
  const outcome = await run(
    'try { await cognia.read({}) } catch (e) { try { return e.constructor.constructor("return typeof process")() } catch (x) { return "blocked" } } return "no-throw"',
    {
      toolImpl: () => {
        throw new Error("nope")
      },
    }
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result, "blocked")
})

test("cannot reach the host realm through the sdk object's prototype", async () => {
  const outcome = await run(
    'const p = Object.getPrototypeOf(cognia); return p === null ? "null-proto" : "has-proto"'
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result, "null-proto")
})

test("cannot replace a tool proxy with its own function", async () => {
  const outcome = await run(
    'try { cognia.read = () => "hijacked"; return typeof cognia.read } catch (e) { return "frozen" }'
  )
  assert.equal(outcome.ok, true)
  // Either a TypeError (strict) or a silently ignored write — both leave the
  // real proxy in place, which is the property under test.
  assert.ok(outcome.result === "frozen" || outcome.result === "function")
})

// ---- the allowlist ---------------------------------------------------------

test("refuses a tool that is not programmatically read-only", async () => {
  const outcome = await run(
    'try { await cognia.TodoWrite({}); return "called" } catch (e) { return e.message }',
    { toolImpl: () => ({ wrote: true }) }
  )
  assert.equal(outcome.ok, true)
  // The SDK object never had the property, so this is a plain TypeError — the
  // tool is unreachable rather than merely refused.
  assert.match(String(outcome.result), /not a function|is not callable/)
  assert.deepEqual(outcome.calls, [])
})

test("never invokes the broker for an ineligible name", async () => {
  const outcome = await run(
    'return Object.keys(cognia).filter((k) => k === "TodoWrite" || k === "bash" || k === "write")'
  )
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result, [])
})

test("exposes the eligible read tools", async () => {
  const outcome = await run('return ["read", "grep", "glob", "ls"].map((n) => typeof cognia[n])')
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result, ["function", "function", "function", "function"])
})

// ---- limits ----------------------------------------------------------------

test("rejects oversized source before spawning anything", async () => {
  const outcome = await run("return 1", { config: { ...smallConfig(), maxSourceBytes: 4 } })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.limit!.kind, "source-too-large")
  assert.equal(outcome.callsUsed, 0)
})

test("stops the run when the tool-call budget is exhausted", async () => {
  const outcome = await run(
    "for (let i = 0; i < 10; i++) { await cognia.read({ i }) } return 'done'",
    { config: { ...smallConfig(), maxToolCalls: 3 } }
  )
  assert.equal(outcome.ok, false)
  assert.equal(outcome.limit!.kind, "tool-calls")
  assert.equal(outcome.limit!.limit, 3)
  assert.equal(outcome.calls.length, 3)
})

test("kills a program that exceeds its wall time", async () => {
  const outcome = await run("while (true) {}", {
    config: { ...smallConfig(), wallTimeMs: 300 },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.limit!.kind, "wall-time")
})

test("never starts a program whose sandbox cannot report its memory", async () => {
  let called = false
  const outcome = await runCodeProgram({
    source: "await cognia.read({}); return 1",
    probe: SANDBOXED,
    config: smallConfig(),
    callTool: async () => {
      called = true
      return null
    },
    readRss: async () => {
      throw new Error("cannot enforce sandbox memory limit: ps failed (ENOENT)")
    },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok === false && outcome.phase, "sandbox")
  assert.equal(called, false, "no program code ran")
})

test("kills the sandbox process group when resident memory exceeds the limit", async () => {
  const outcome = await run("return 1", {
    config: { ...smallConfig(), maxMemoryBytes: 1 },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.limit!.kind, "memory")
  assert.equal(outcome.limit!.limit, 1)
  assert.ok(outcome.limit!.observed! > 1)
})

test("rejects an oversized result", async () => {
  const outcome = await run('return "x".repeat(5000)', {
    config: { ...smallConfig(), maxResultBytes: 100 },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.limit!.kind, "result-too-large")
})

test("reports a program that threw as a failure, not an empty result", async () => {
  const outcome = await run('throw new Error("boom")')
  assert.equal(outcome.ok, false)
  assert.match(outcome.error.message, /boom/)
  assert.equal(outcome.phase, "run")
})

test("tells a source that does not compile from a program that threw", async () => {
  const outcome = await run("return )(")
  assert.equal(outcome.ok, false)
  assert.equal(outcome.phase, "compile")
  assert.equal(outcome.error.name, "SyntaxError")
})

// ---- nested failures (CM-08) ------------------------------------------------

test("hands the program a nested failure's kind and retry hint", async () => {
  const outcome = await run(
    "try { await cognia.read({}) } catch (e) { return [e.name, e.kind, e.retryable, e.message] }",
    {
      toolImpl: () => {
        throw new NestedToolError("no such file: a.ts", { kind: "not-found", retryable: false })
      },
    }
  )
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result, ["ToolError", "not-found", false, "no such file: a.ts"])
})

test("classifies a plain thrown error by its errno", async () => {
  const outcome = await run("try { await cognia.read({}) } catch (e) { return e.kind }", {
    toolImpl: () => {
      throw Object.assign(new Error("open failed"), { code: "ENOENT" })
    },
  })
  assert.ok(outcome.ok)
  assert.equal(outcome.result, "not-found")
})

// ---- byte budgets (CM-11) ---------------------------------------------------

test("refuses a nested result over the per-call limit without ending the run", async () => {
  const outcome = await run(
    "try { await cognia.read({}) } catch (e) { return [e.kind, /over the 64-byte limit/.test(e.message)] }",
    {
      config: { ...smallConfig(), maxToolResultBytes: 64 },
      toolImpl: () => ({ text: "x".repeat(200) }),
    }
  )
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result, ["resource-exhausted", true])
})

test("stops the run when nested results exceed the total budget", async () => {
  const outcome = await run(
    "for (let i = 0; i < 10; i++) { await cognia.read({ i }) } return 'done'",
    {
      config: { ...smallConfig(), maxTotalToolResultBytes: 250 },
      toolImpl: () => ({ text: "x".repeat(90) }),
    }
  )
  assert.equal(outcome.ok, false)
  assert.equal(outcome.limit!.kind, "tool-result-bytes")
  assert.ok(outcome.calls.length < 10)
})

test("refuses a nested input over the per-call limit before dispatch", async () => {
  const outcome = await run(
    'try { await cognia.read({ path: "y".repeat(500) }) } catch (e) { return e.kind }',
    { config: { ...smallConfig(), maxToolInputBytes: 100 } }
  )
  assert.ok(outcome.ok)
  assert.equal(outcome.result, "invalid-args")
  assert.deepEqual(outcome.calls, [])
})

// ---- nested call trace (CM-12) ----------------------------------------------

/** A trace without its timings, which depend on the machine. */
function untimed(trace: readonly CodeRunCall[]) {
  return trace.map(({ durationMs, ...call }) => {
    assert.ok(durationMs === undefined || durationMs >= 0)
    return call
  })
}

test("traces each nested call from dispatch to its end, in program order", async () => {
  const outcome = await run(
    'await cognia.read({ path: "a" }); try { await cognia.read({ path: "b" }) } catch {} return 1',
    {
      toolImpl: (_name, input) => {
        if ((input as { path?: string }).path === "b") {
          throw new NestedToolError("no such file: b", { kind: "not-found", retryable: false })
        }
        return { text: "aa" }
      },
    }
  )
  assert.ok(outcome.ok)
  assert.deepEqual(outcome.ordinals, [1, 2], "the broker is told each call's place")
  assert.deepEqual(untimed(outcome.trace), [
    { ordinal: 1, tool: "read", state: "running" },
    { ordinal: 1, tool: "read", state: "succeeded", resultBytes: 13 },
    { ordinal: 2, tool: "read", state: "running" },
    { ordinal: 2, tool: "read", state: "failed", failure: "not-found" },
  ])
  assert.ok(
    outcome.trace
      .filter((call) => call.state !== "running")
      .every((call) => call.durationMs !== undefined)
  )
})

test("traces a call refused at the boundary once, as failed", async () => {
  const outcome = await run(
    'try { await cognia.read({ path: "y".repeat(500) }) } catch {} return await cognia.read({})',
    { config: { ...smallConfig(), maxToolInputBytes: 100 } }
  )
  assert.ok(outcome.ok)
  assert.deepEqual(untimed(outcome.trace), [
    { ordinal: 1, tool: "read", state: "failed", failure: "invalid-args" },
    { ordinal: 2, tool: "read", state: "running" },
    { ordinal: 2, tool: "read", state: "succeeded", resultBytes: 25 },
  ])
})

test("traces the call that exhausted the budget before the run ends", async () => {
  const outcome = await run("for (let i = 0; i < 5; i++) await cognia.read({ i }); return 1", {
    config: { ...smallConfig(), maxToolCalls: 2 },
  })
  assert.equal(outcome.ok, false)
  assert.deepEqual(untimed(outcome.trace).at(-1), {
    ordinal: 3,
    tool: "read",
    state: "failed",
    failure: "resource-exhausted",
  })
})

test("a reporter that throws never affects the run", async () => {
  const outcome = await run("return await cognia.read({})", {
    onCall: () => {
      throw new Error("observer broke")
    },
  })
  assert.ok(outcome.ok)
  assert.deepEqual(outcome.result, { ok: true, name: "read" })
})

test("bounds console output per entry and in total", async () => {
  const outcome = await run(
    'console.log("a".repeat(500)); for (let i = 0; i < 50; i++) console.log("line " + i); return 1',
    { config: { ...smallConfig(), maxLogEntryBytes: 64, maxLogBytes: 200 } }
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.logsTruncated, true)
  assert.match(outcome.logs[0]!.text, /…\[truncated\]$/)
  assert.ok(Buffer.byteLength(outcome.logs[0]!.text, "utf8") <= 64)
  const total = outcome.logs.reduce((sum, log) => sum + Buffer.byteLength(log.text, "utf8"), 0)
  assert.ok(total <= 200)
})

// ---- stopping (CM-10) -------------------------------------------------------

test("an aborted turn cancels the program and its in-flight call", async () => {
  const controller = new AbortController()
  let nested: AbortSignal | undefined
  const outcome = await run("return await cognia.read({})", {
    signal: controller.signal,
    toolImpl: (_name, _input, signal) => {
      nested = signal
      setTimeout(() => controller.abort(), 10)
      return new Promise(() => {})
    },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.phase, "cancelled")
  assert.equal(nested!.aborted, true)
})

test("hitting the wall time cancels a nested call still in flight", async () => {
  let nested: AbortSignal | undefined
  const outcome = await run("return await cognia.read({})", {
    config: { ...smallConfig(), wallTimeMs: 300 },
    toolImpl: (_name, _input, signal) => {
      nested = signal
      return new Promise(() => {})
    },
  })
  assert.ok(!outcome.ok)
  assert.equal(outcome.limit!.kind, "wall-time")
  assert.equal(nested!.aborted, true)
  // The call never settled within the grace, so the stop is not proven.
  assert.equal(outcome.stopUnconfirmed, true)
})

test("a finished run proves its stop", async () => {
  const outcome = await run("return 1")
  assert.equal(outcome.ok, true)
  assert.equal(outcome.stopUnconfirmed, undefined)
})

// CM-11: a session runs one program at a time; the next waits for it.
test("a session's second program waits for the first", async () => {
  const sessionId = `run-code-queue-${process.pid}-${Date.now()}`
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  const order: string[] = []
  const first = run("return await cognia.read({})", {
    sessionId,
    toolImpl: async () => {
      order.push("first-called")
      await gate
      return "first"
    },
  })
  // Give the first program time to be admitted and reach its tool call.
  const deadline = Date.now() + 5_000
  while (!order.includes("first-called") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const second = run("return 2", { sessionId }).then((outcome) => {
    order.push("second-done")
    return outcome
  })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(order, ["first-called"], "the second program has not started")
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.ok && a.result, "first")
  assert.equal(b.ok && b.result, 2)
  assert.deepEqual(order, ["first-called", "second-done"])
})

test("a program refused admission reports busy as retryable work", async () => {
  const outcome = await runCodeProgram({
    source: "return 1",
    probe: SANDBOXED,
    callTool: async () => null,
    admit: async () => ({
      ok: false,
      reason: "busy",
      limit: { kind: "concurrent-runs-host", limit: 4 },
    }),
  })
  assert.equal(outcome.ok, false)
  assert.ok(!outcome.ok)
  assert.equal(outcome.phase, "busy")
  assert.deepEqual(outcome.limit, { kind: "concurrent-runs-host", limit: 4 })
})

test("a program releases its admission when it ends", async () => {
  let released = 0
  const outcome = await runCodeProgram({
    source: 'throw new Error("boom")',
    probe: SANDBOXED,
    callTool: async () => null,
    admit: async () => ({ ok: true, release: () => (released += 1) }),
  })
  assert.equal(outcome.ok, false)
  assert.equal(released, 1)
})

test("registers the child with the session so Stop's teardown reaches it", async () => {
  const sessionId = `run-code-${process.pid}-${Date.now()}`
  const pending = run("while (true) {}", { sessionId, config: smallConfig() })
  const deadline = Date.now() + 5_000
  while (!hasSessionForegroundGroups(sessionId) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(hasSessionForegroundGroups(sessionId), true)
  const started = Date.now()
  await disposeForegroundGroups(sessionId)
  const outcome = await pending
  assert.equal(outcome.ok, false)
  assert.ok(Date.now() - started < 5_000, "Stop ended it well before the wall time")
  assert.equal(hasSessionForegroundGroups(sessionId), false)
  retireForegroundGroups(sessionId)
})

test("does not carry a stack trace back across the boundary", async () => {
  const outcome = await run('throw new Error("boom")')
  assert.equal(outcome.ok, false)
  // A stack would contain host filesystem paths.
  assert.deepEqual(Object.keys(outcome.error).sort(), ["message", "name"])
})

test("captures console output instead of writing to stdout", async () => {
  const outcome = await run('console.log("hello", { a: 1 }); return 1')
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.logs, [{ level: "info", text: 'hello {"a":1}' }])
})

test("returns a non-serializable value as a string rather than crashing IPC", async () => {
  const outcome = await run("const o = {}; o.self = o; return o")
  // Cyclic values are flattened by the child; the run still completes.
  assert.equal(outcome.ok, true)
})

describe_budget()

function describe_budget() {
  test("CallBudget spends the total budget and gates concurrency separately", () => {
    const budget = new CallBudget({ maxToolCalls: 2, maxConcurrency: 1 })
    assert.deepEqual(budget.tryAcquire(), { ok: true })
    // Second call while the first is in flight is backpressure, not a failure.
    assert.deepEqual(budget.tryAcquire(), { ok: false, retry: true })
    budget.release()
    assert.deepEqual(budget.tryAcquire(), { ok: true })
    budget.release()
    const exhausted = budget.tryAcquire()
    assert.equal(exhausted.ok, false)
    assert.equal(exhausted.exceeded!.kind, "tool-calls")
  })

  test("CallBudget release never lowers the spent total", () => {
    const budget = new CallBudget({ maxToolCalls: 1, maxConcurrency: 4 })
    budget.tryAcquire()
    budget.release()
    budget.release()
    assert.equal(budget.callsUsed, 1)
    assert.equal(budget.tryAcquire().ok, false)
  })
}

function smallConfig(): CodeModeLimits {
  return {
    maxSourceBytes: 32768,
    wallTimeMs: 10_000,
    maxToolCalls: 64,
    maxConcurrency: 8,
    maxResultBytes: 1048576,
    maxMemoryBytes: 268435456,
    maxToolInputBytes: 65536,
    maxToolResultBytes: 1048576,
    maxTotalToolResultBytes: 8388608,
    maxLogEntryBytes: 4096,
    maxLogBytes: 65536,
    maxConcurrentRunsPerSession: 1,
    maxConcurrentRunsPerHost: 4,
    maxAdmissionWaitMs: 35000,
  }
}
