#!/usr/bin/env node
/**
 * Install the packed `@cognia/agent-cli` outside the repository and run it.
 *
 * Every other CLI test runs a bundle that still has the repository above it, so
 * a file or a package the published CLI lacks goes unnoticed. This packs it as
 * `pnpm publish` does, installs it with npm's own defaults into an empty
 * directory, and runs one turn against a model on the loopback interface that
 * reads a file and searches it by structure. Nothing leaves the machine but the
 * registry download.
 *
 *   node scripts/smoke/cli-npm-package.mjs [--tarball <file>]
 */
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SOURCE = "function greet() {\n  return 'npm-package-smoke'\n}\n"

/** What the scripted model does: read the file, search it, then answer. */
const STEPS = [
  { name: "read", arguments: { file_path: "sample.js" } },
  {
    name: "call_deferred_tool",
    arguments: {
      tool_name: "ast_grep_search",
      arguments: { pattern: "function $NAME() { $$$ }", lang: "javascript", paths: ["sample.js"] },
    },
  },
]

/** The chat-completion chunks for a request, chosen by how many tools have answered. */
export function scriptedReply(messages) {
  const answered = messages.filter((message) => message.role === "tool").length
  const step = STEPS[answered]
  const delta = step
    ? {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call_${answered}`,
            type: "function",
            function: { name: step.name, arguments: JSON.stringify(step.arguments) },
          },
        ],
      }
    : { role: "assistant", content: "done" }
  const chunk = { id: "smoke", object: "chat.completion.chunk", created: 1, model: "smoke" }
  return [
    { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
    {
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: step ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    },
  ]
}

/** What the tools returned, or a list of what is wrong with it. */
export function toolProblems(messages) {
  const results = messages
    .filter((message) => message.role === "tool")
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content)
    )
  const problems = []
  if (results.length !== STEPS.length)
    problems.push(`${results.length} of ${STEPS.length} tools answered`)
  results.forEach((result, index) => {
    if (!result.includes("greet"))
      problems.push(`${STEPS[index].name} answered: ${result.slice(0, 400)}`)
  })
  return problems
}

async function startModel() {
  const requests = []
  const server = http.createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      const { messages = [] } = body ? JSON.parse(body) : {}
      requests.push(messages)
      response.writeHead(200, { "content-type": "text/event-stream" })
      for (const chunk of scriptedReply(messages))
        response.write(`data: ${JSON.stringify(chunk)}\n\n`)
      response.end("data: [DONE]\n\n")
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => server.close(),
  }
}

/** Only what a login shell has: an override in the caller's environment would hide a missing file. */
export function cleanEnvironment(env, extra) {
  const kept = ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "TEMP", "TMP", "TMPDIR", "LANG"]
  return {
    ...Object.fromEntries(kept.filter((key) => env[key]).map((key) => [key, env[key]])),
    ...extra,
  }
}

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

export async function smokeNpmPackage({ root, tarball }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-npm-")))
  const shell = process.platform === "win32"
  const model = await startModel()
  try {
    if (!tarball) {
      execFileSync("pnpm", ["--dir", "cli", "pack", "--pack-destination", dir], {
        cwd: root,
        stdio: "inherit",
        shell,
      })
      tarball = path.join(
        dir,
        fs.readdirSync(dir).find((name) => name.endsWith(".tgz"))
      )
    }
    const work = path.join(dir, "work")
    fs.mkdirSync(work)
    fs.writeFileSync(path.join(work, "sample.js"), SOURCE)
    fs.writeFileSync(path.join(dir, "package.json"), '{"private":true}\n')
    execFileSync("npm", ["install", "--no-audit", "--no-fund", path.resolve(tarball)], {
      cwd: dir,
      stdio: "inherit",
      shell,
    })

    const entry = path.join(dir, "node_modules/@cognia/agent-cli/dist/cognia-agent.mjs")
    const cli = (...args) =>
      run(process.execPath, [entry, ...args], {
        cwd: work,
        env: cleanEnvironment(process.env, {
          HOME: dir,
          USERPROFILE: dir,
          COGNIA_HOME: path.join(dir, ".cognia"),
          COGNIA_PROVIDER: "deepseek",
          COGNIA_MODEL: "smoke",
          COGNIA_BASE_URL: model.url,
          COGNIA_API_KEY: "sk-smoke",
        }),
      })

    const turn = await cli("run", "Read sample.js, then search it.", "--json", "--yes")
    const last = JSON.parse(turn.stdout.trim().split("\n").at(-1) || "{}")
    const problems = toolProblems(model.requests.at(-1) ?? [])
    if (turn.code !== 0 || last.text !== "done")
      problems.unshift(`the turn ended ${turn.code}: ${turn.stdout.slice(-600)}`)
    if (problems.length > 0) throw new Error(`${problems.join("\n")}\n${turn.stderr.slice(-2000)}`)
    return { version: (await cli("--version")).stdout.trim(), requests: model.requests.length }
  } finally {
    model.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
  const at = process.argv.indexOf("--tarball")
  const result = await smokeNpmPackage({ root, tarball: at < 0 ? undefined : process.argv[at + 1] })
  console.log(`npm package smoke: ${JSON.stringify(result)}`)
}
