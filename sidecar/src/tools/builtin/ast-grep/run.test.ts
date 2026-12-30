import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"

import { ProcessSandboxUnavailableError } from "../../../platform/process/exec.ts"
import type { spawnInProcessSandbox } from "../../../platform/process/exec.ts"
import { buildArgs, parseSgJson, runSg, DEFAULT_MAX_MATCHES } from "./run.ts"

// ---- buildArgs ------------------------------------------------------------

test("buildArgs builds a minimal search invocation with default path '.'", () => {
  assert.deepEqual(buildArgs({ pattern: "console.log($M)", lang: "typescript" }), [
    "run",
    "-p",
    "console.log($M)",
    "--lang",
    "typescript",
    "--json=compact",
    ".",
  ])
})

test("buildArgs threads rewrite, update-all, context, globs, and explicit paths", () => {
  const args = buildArgs({
    pattern: "a",
    lang: "rust",
    rewrite: "b",
    updateAll: true,
    context: 2,
    globs: ["src/**", "!**/target/**"],
    paths: ["src", "lib"],
  })
  assert.ok(args.includes("-r") && args.includes("b"))
  assert.ok(args.includes("--update-all"))
  assert.deepEqual(args.slice(args.indexOf("-C"), args.indexOf("-C") + 2), ["-C", "2"])
  assert.equal(args.filter((a) => a === "--globs").length, 2)
  assert.ok(args.includes("src") && args.includes("lib"))
})

test("buildArgs omits --update-all when not a rewrite and ignores zero context", () => {
  const args = buildArgs({ pattern: "a", lang: "go", context: 0 })
  assert.ok(!args.includes("--update-all"))
  assert.ok(!args.includes("-C"))
})

// ---- parseSgJson ----------------------------------------------------------

test("parseSgJson returns empty for blank output", () => {
  assert.deepEqual(parseSgJson("  \n "), { matches: [], totalMatches: 0 })
})

test("parseSgJson reports a parse error on malformed JSON", () => {
  const r = parseSgJson("{not json")
  assert.equal(r.totalMatches, 0)
  assert.match(r.error ?? "", /Failed to parse ast-grep output/)
})

test("parseSgJson tolerates non-array JSON", () => {
  assert.deepEqual(parseSgJson('{"a":1}'), { matches: [], totalMatches: 0 })
})

test("parseSgJson normalises entries and defaults missing fields", () => {
  const json = JSON.stringify([
    {
      file: "a.ts",
      text: "x",
      range: { start: { line: 3, column: 1 }, end: { line: 3, column: 2 } },
    },
    { file: "b.ts", text: "y", replacement: "z" },
  ])
  const r = parseSgJson(json)
  assert.equal(r.totalMatches, 2)
  assert.equal(r.matches[0]!.range.start.line, 3)
  assert.equal(r.matches[1]!.range.start.line, 0) // missing range → 0
  assert.equal(r.matches[1]!.replacement, "z")
})

test("parseSgJson caps at the match limit and flags truncation", () => {
  const arr = Array.from({ length: DEFAULT_MAX_MATCHES + 5 }, (_, i) => ({
    file: "f",
    text: String(i),
  }))
  const r = parseSgJson(JSON.stringify(arr))
  assert.equal(r.matches.length, DEFAULT_MAX_MATCHES)
  assert.equal(r.totalMatches, DEFAULT_MAX_MATCHES + 5)
  assert.equal(r.truncated, true)
  assert.match(r.truncatedReason ?? "", /match limit/)
})

// ---- runSg (fake spawn) ---------------------------------------------------

/** Build a fake child that emits the given stdout then closes with `code`. */
interface FakeChild extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  killed: boolean
  kill(): void
}

function fakeSpawnFactory({
  stdout = "",
  stderr = "",
  code = 0,
  emitError,
  hang = false,
}: {
  stdout?: string
  stderr?: string
  code?: number
  emitError?: string
  hang?: boolean
} = {}): typeof spawnInProcessSandbox {
  return (() => {
    const child = new EventEmitter() as FakeChild
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = false
    child.kill = () => {
      child.killed = true
    }
    if (hang) return child // never emits close → exercises timeout
    setImmediate(() => {
      if (emitError) {
        child.emit("error", new Error(emitError))
        return
      }
      if (stdout) child.stdout.emit("data", stdout)
      if (stderr) child.stderr.emit("data", stderr)
      child.emit("close", code)
    })
    return child
  }) as unknown as typeof spawnInProcessSandbox
}

test("runSg returns a clean error when no binary resolves", async () => {
  const r = await runSg({ pattern: "a", lang: "go" }, { detectImpl: async () => null })
  assert.equal(r.totalMatches, 0)
  assert.match(r.error ?? "", /ast-grep is not available/)
})

test("runSg parses a successful search via injected spawn", async () => {
  const stdout = JSON.stringify([
    {
      file: "a.ts",
      text: "console.log(1)",
      range: { start: { line: 0, column: 0 }, end: { line: 0, column: 5 } },
    },
  ])
  const r = await runSg(
    { pattern: "console.log($M)", lang: "typescript" },
    { sgPath: "/fake/sg", spawnImpl: fakeSpawnFactory({ stdout }) }
  )
  assert.equal(r.totalMatches, 1)
  assert.equal(r.matches[0]!.file, "a.ts")
})

test("runSg surfaces a CLI error (non-zero exit, empty stdout)", async () => {
  const r = await runSg(
    { pattern: "bad(", lang: "typescript" },
    { sgPath: "/fake/sg", spawnImpl: fakeSpawnFactory({ stderr: "pattern error", code: 1 }) }
  )
  assert.match(r.error ?? "", /pattern error/)
})

test("runSg throws a sandbox refusal on instead of flattening it to a search error", async () => {
  const refusal = new ProcessSandboxUnavailableError("the OS sandbox is on")
  await assert.rejects(
    () =>
      runSg(
        { pattern: "a", lang: "go" },
        {
          sgPath: "/fake/sg",
          spawnImpl: async () => {
            throw refusal
          },
        }
      ),
    (err: Error) => err === refusal
  )
})

test("runSg reports spawn 'error' events", async () => {
  const r = await runSg(
    { pattern: "a", lang: "go" },
    { sgPath: "/fake/sg", spawnImpl: fakeSpawnFactory({ emitError: "ENOENT" }) }
  )
  assert.match(r.error ?? "", /ENOENT/)
})

test("runSg truncates when output exceeds maxBuffer", async () => {
  const big = JSON.stringify([{ file: "a", text: "x" }]) + " ".repeat(50)
  const r = await runSg(
    { pattern: "a", lang: "go" },
    { sgPath: "/fake/sg", spawnImpl: fakeSpawnFactory({ stdout: big }), maxBuffer: 10 }
  )
  assert.equal(r.truncated, true)
})

test("runSg times out a hung process", async () => {
  const r = await runSg(
    { pattern: "a", lang: "go" },
    { sgPath: "/fake/sg", spawnImpl: fakeSpawnFactory({ hang: true }), timeoutMs: 20 }
  )
  assert.equal(r.truncated, true)
  assert.match(r.error ?? "", /timed out/)
})

test("runSg catches a synchronous spawn throw", async () => {
  const r = await runSg(
    { pattern: "a", lang: "go" },
    {
      sgPath: "/fake/sg",
      spawnImpl: () => {
        throw new Error("spawn EACCES")
      },
    }
  )
  assert.match(r.error ?? "", /spawn EACCES/)
})

test("runSg starts the binary with the environment that carries its runtime", async () => {
  const seen: unknown[] = []
  const spawnImpl = ((bin: string, args: string[], options: object) => {
    seen.push("env" in options ? options.env : "inherited")
    return fakeSpawnFactory({ stdout: "[]" })(bin, args, options)
  }) as typeof spawnInProcessSandbox
  const env = { Path: "C:\\Windows;C:\\cli\\native\\win32-x64" }
  for (const envImpl of [() => env, () => undefined]) {
    await runSg({ pattern: "a", lang: "go" }, { sgPath: "/fake/sg", spawnImpl, envImpl })
  }
  assert.deepEqual(seen, [env, "inherited"])
})

test("runSg spawns in the given cwd with the given abort signal", async () => {
  let seen: { cwd?: unknown; signal?: unknown } | undefined
  const base = fakeSpawnFactory({ stdout: "[]" })
  const spawnImpl = ((
    bin: string,
    args: string[],
    options: { cwd?: unknown; signal?: unknown }
  ) => {
    seen = options
    return base(bin, args, options as never)
  }) as unknown as typeof spawnInProcessSandbox
  const signal = new AbortController().signal
  await runSg(
    { pattern: "a", lang: "go" },
    { sgPath: "/fake/sg", spawnImpl, cwd: "/workspace", signal }
  )
  assert.equal(seen?.cwd, "/workspace")
  assert.equal(seen?.signal, signal)
})

test("ast-grep reports an asynchronous pre-spawn lease failure", async () => {
  const { withProcessSandbox } = await import("../../../platform/process/exec.ts")
  const result = await withProcessSandbox(
    undefined,
    process.cwd(),
    () => runSg({ pattern: "x", lang: "typescript" }, { sgPath: process.execPath }),
    {
      hostRpc: {
        call: async () => {
          throw new Error("lease exhausted")
        },
      },
    }
  )
  assert.equal(result.error, "lease exhausted")
})

test("native AST rewrite writes files, preserves context, and distinguishes missing inputs", async (t) => {
  const { detectAstGrep } = await import("./binary.ts")
  const sgPath = await detectAstGrep()
  if (!sgPath) return t.skip("Native ast-grep not installed")
  const fs = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const cwd = await fs.mkdtemp(join(tmpdir(), "sg-regression-"))
  t.after(() => fs.rm(cwd, { recursive: true, force: true }))
  const file = join(cwd, "a.ts")
  const read = () => fs.readFile(file, "utf8")
  const params = { lang: "typescript", paths: ["a.ts"], pattern: "console.log($X)" }
  const opts = { sgPath, cwd }
  const original = "// before\nconsole.log(x);\n// after\n"
  await fs.writeFile(file, original)
  const preview = await runSg({ ...params, context: 1 }, opts)
  assert.match(preview.matches[0]?.lines ?? "", /before.*after/s)
  assert.match((await runSg({ ...params, paths: ["missing.ts"] }, opts)).error ?? "", /missing/)
  const mixed = await runSg({ ...params, paths: ["missing.ts", "a.ts"] }, opts)
  assert.match(mixed.warning ?? "", /missing/)
  assert.equal(mixed.totalMatches, 1)
  const rewrite = { ...params, rewrite: "print($X)" }
  await runSg(rewrite, opts)
  assert.equal(await read(), original)
  const apply = await runSg({ ...rewrite, updateAll: true }, opts)
  assert.equal(apply.error, undefined)
  assert.equal(apply.totalMatches, 1)
  assert.equal(await read(), original.replace("console.log", "print"))
  assert.equal((await runSg({ ...rewrite, updateAll: true }, opts)).totalMatches, 0)
  const normalize = { ...params, pattern: "print($X)", rewrite: "print($X)", updateAll: true }
  const unchanged = await runSg(normalize, opts)
  assert.equal(unchanged.totalMatches, 0)
  assert.equal(unchanged.unchanged, 1)
  await fs.writeFile(file, "print(x);print(  y  );")
  const mixedEdits = await runSg(normalize, opts)
  assert.equal(mixedEdits.error, undefined)
  assert.equal(mixedEdits.totalMatches, 1)
  assert.equal(mixedEdits.unchanged, 1)
  assert.equal(await read(), "print(x);print(y);")
  await fs.writeFile(file, original.replace("console.log", "print"))
  const remove = await runSg(
    { ...params, pattern: "print($X)", rewrite: "", updateAll: true },
    opts
  )
  assert.equal(remove.error, undefined)
  assert.equal(await read(), "// before\n;\n// after\n")
})
