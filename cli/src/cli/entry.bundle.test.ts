/** @jest-environment node */
/**
 * Executes the shipped artifact. Most tests in the CLI
 * suite import TypeScript through Jest's CJS transform, which folds nothing
 * and stubs the rest, so an ESM/CJS boundary that crashes
 * `cli/dist/cognia-agent.mjs` at startup ("does not provide an export named
 * …") was invisible until a user ran the binary. CI verifies and reuses the
 * exact-SHA artifact shared with coding-loop.bundle.test.ts; local runs build
 * current sources through the production esbuild pipeline.
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import * as pty from "node-pty"
import { nodePtyAvailable } from "../tui/pty/node-pty-harness"
import { TerminalScreen } from "../tui/pty/terminal-screen"

const REPO_ROOT = path.resolve(__dirname, "../../..")
let BUNDLE = path.join(REPO_ROOT, "cli/dist/cognia-agent.mjs")

function run(args: string[], stdin?: string) {
  return spawnSync(process.execPath, [BUNDLE, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
    timeout: 60_000,
    ...(stdin === undefined ? {} : { input: stdin }),
  })
}

/**
 * The same run, with a private HOME.
 *
 * The readline REPL reads config and the approval store out of HOME, so a run
 * against the developer's own would take their settings and could write to
 * them. An isolated one is also the only way the result means anything on
 * another machine.
 */
function runIsolated(args: string[], stdin?: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-bundle-"))
  try {
    return spawnSync(process.execPath, [BUNDLE, ...args], {
      cwd: home,
      encoding: "utf8",
      env: {
        ...process.env,
        NO_COLOR: "1",
        HOME: home,
        USERPROFILE: home,
        COGNIA_HOME: path.join(home, ".cognia"),
      },
      timeout: 60_000,
      ...(stdin === undefined ? {} : { input: stdin }),
    })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

describe("cognia-agent bundle", () => {
  jest.setTimeout(240_000)

  beforeAll(() => {
    const built = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/test/cli-bundle.mjs"), "ensure"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 200_000 }
    )
    if (built.status !== 0) {
      throw new Error(
        `CLI bundle preparation failed (${built.status}):\n${built.stderr}\n${built.stdout}`
      )
    }
    BUNDLE = built.stdout.trim().split("\n").at(-1)!
    expect(path.isAbsolute(BUNDLE)).toBe(true)
    expect(fs.existsSync(BUNDLE)).toBe(true)
  })

  it("loads the HTTP MCP egress guard with the CLI runtime dependencies", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "cli/package.json"), "utf8"))
    expect(manifest.dependencies.undici).toBeDefined()
    const chunks = path.join(path.dirname(BUNDLE), "chunks")
    const helpers = fs.readdirSync(chunks).filter((name) => /^egress-guard-.*\.mjs$/.test(name))
    expect(helpers.length).toBeGreaterThan(0)
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import { pathToFileURL } from "node:url"; for (const file of process.argv.slice(1)) await import(pathToFileURL(file).href);',
        ...helpers.map((name) => path.join(chunks, name)),
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 }
    )
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" })
  })

  it("prints its version", () => {
    const result = run(["--version"])
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/)
  })

  it("prints help", () => {
    const result = run(["--help"])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("cognia-agent")
    expect(result.stdout).toContain("Usage:")
  })

  it("prints the x subcommand help", () => {
    const result = run(["x", "--help"])
    expect(result.status).toBe(0)
    expect(`${result.stdout}${result.stderr}`).toMatch(/claude|codex/)
  })

  it("exits 2 on an unknown command", () => {
    const result = run(["definitely-not-a-command"])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("unknown command")
  })

  /**
   * The interactive TUI, started the way a user starts it.
   *
   * The PTY scenario suites drive a fixture App and the packaged coding loop
   * pins NODE_ENV=test, so neither loads modules in the order the executable
   * does. With NODE_ENV unset (every real shell) a lazily imported command
   * evaluated React's development JSX runtime before the TUI loaded the
   * production reconciler, and the first frame crashed.
   */
  describe("interactive terminal", () => {
    async function firstScreen(mode: string | undefined): Promise<string> {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-bundle-tty-"))
      const geometry = { columns: 100, rows: 30 }
      const screen = new TerminalScreen(geometry)
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        HOME: home,
        USERPROFILE: home,
        COGNIA_HOME: path.join(home, ".cognia"),
        TERM: "xterm-256color",
        NO_COLOR: "1",
      }
      if (mode !== undefined) env.NODE_ENV = mode
      let raw = ""
      let closed = false
      const terminal = pty.spawn(process.execPath, [BUNDLE, "chat"], {
        name: "xterm-256color",
        cols: geometry.columns,
        rows: geometry.rows,
        cwd: home,
        env,
      })
      terminal.onData((data) => {
        raw += data
        screen.write(data)
      })
      terminal.onExit(() => {
        closed = true
      })
      try {
        const deadline = Date.now() + 45_000
        while (!screen.flatText().includes("Do you trust")) {
          if (closed || Date.now() > deadline || raw.includes("ERROR")) break
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        return `${screen.flatText()}\n${raw}`
      } finally {
        if (!closed) terminal.kill()
        fs.rmSync(home, { recursive: true, force: true })
      }
    }

    it.each([undefined, "development", "production"])(
      "reaches the first screen with NODE_ENV=%s",
      async (mode) => {
        if (!nodePtyAvailable()) throw new Error("node-pty is required for the TTY bundle test")
        const output = await firstScreen(mode)
        expect(output).not.toContain("getOwner")
        expect(output).toContain("Do you trust")
      }
    )
  })

  /**
   * Whole conversations through the shipped entry, against a local
   * OpenAI-compatible server: what a user's `--no-session` turn leaves on disk,
   * and whether `--resume` shows the saved conversation. The in-process PTY
   * fixture mounts App directly and cannot see either.
   */
  describe("conversation through the shipped entry", () => {
    const REPLY = "OFFLINE_TUI_ANSWER"

    async function withModelServer<T>(run: (baseURL: string) => Promise<T>): Promise<T> {
      const server = http.createServer(async (req, res) => {
        for await (const _chunk of req) {
          // Drain the request body; the reply does not depend on it.
        }
        const chunk = (payload: object) =>
          `data: ${JSON.stringify({
            id: "test-completion",
            created: 10,
            object: "chat.completion.chunk",
            model: "local-test",
            choices: [{ index: 0, ...payload }],
          })}\n\n`
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.end(
          chunk({ delta: { role: "assistant", content: REPLY }, finish_reason: null }) +
            chunk({ delta: {}, finish_reason: "stop" }) +
            "data: [DONE]\n\n"
        )
      })
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      try {
        const address = server.address() as { port: number }
        return await run(`http://127.0.0.1:${address.port}/v1`)
      } finally {
        server.closeAllConnections()
        server.close()
      }
    }

    async function driveChat(
      args: string[],
      setup: (home: string) => void,
      steps: (io: {
        screen: TerminalScreen
        write: (data: string) => void
        waitFor: (pattern: RegExp, ms?: number) => Promise<boolean>
      }) => Promise<void>
    ): Promise<{ cogniaHome: string; dir: string; text: string }> {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-bundle-chat-")))
      const cogniaHome = path.join(dir, "cli")
      const workspace = path.join(dir, "workspace")
      for (const folder of [cogniaHome, workspace, path.join(dir, "user")])
        fs.mkdirSync(folder, { recursive: true })
      setup(cogniaHome)
      return withModelServer(async (baseURL) => {
        fs.writeFileSync(
          path.join(cogniaHome, "config.json"),
          JSON.stringify({
            provider: "tui-local",
            model: "local-test",
            agentBackend: "builtin",
            locale: "en",
            externalSkills: false,
            permissionMode: "default",
            layout: "fullscreen",
            providers: {
              "tui-local": {
                protocol: "openai",
                model: "local-test",
                baseURL,
                contextWindow: 128000,
              },
            },
          })
        )
        const screen = new TerminalScreen({ columns: 128, rows: 30 })
        let closed = false
        const terminal = pty.spawn(
          process.execPath,
          [BUNDLE, "chat", ...args, "--backend", "builtin", "--cwd", workspace],
          {
            name: "xterm-256color",
            cols: 128,
            rows: 30,
            cwd: workspace,
            env: {
              PATH: process.env.PATH ?? "",
              HOME: path.join(dir, "user"),
              USERPROFILE: path.join(dir, "user"),
              TERM: "xterm-256color",
              LANG: "en_US.UTF-8",
              COGNIA_HOME: cogniaHome,
              COGNIA_LOCALE: "en",
              COGNIA_EXTERNAL_SKILLS: "0",
              COGNIA_API_KEY: "synthetic",
              COGNIA_PROVIDER: "tui-local",
            },
          }
        )
        terminal.onData((data) => screen.write(data))
        const exited = new Promise<void>((resolve) =>
          terminal.onExit(() => {
            closed = true
            resolve()
          })
        )
        const waitFor = async (pattern: RegExp, ms = 20_000) => {
          const deadline = Date.now() + ms
          while (!closed && !pattern.test(screen.flatText()) && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 60))
          return pattern.test(screen.flatText())
        }
        try {
          if (
            (await waitFor(/Do you trust|Ask, run/, 45_000)) &&
            /Do you trust/.test(screen.flatText())
          ) {
            await new Promise((resolve) => setTimeout(resolve, 250))
            terminal.write("\r")
          }
          await steps({ screen, write: (data) => terminal.write(data), waitFor })
          const text = screen.flatText()
          terminal.write("\x03")
          await new Promise((resolve) => setTimeout(resolve, 150))
          if (!closed) terminal.write("\x03")
          return { cogniaHome, dir, text }
        } finally {
          // Inspect the home only once the process stopped writing to it.
          const stopped = await Promise.race([
            exited.then(() => true),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
          ])
          if (!stopped) {
            terminal.kill()
            await exited
          }
        }
      })
    }

    function filesContaining(root: string, needle: string): string[] {
      if (!fs.existsSync(root)) return []
      return fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .filter(
          (file) => fs.statSync(file).size < 2_000_000 && fs.readFileSync(file).includes(needle)
        )
    }

    it("leaves nothing of a --no-session conversation on disk (T02)", async () => {
      if (!nodePtyAvailable()) throw new Error("node-pty is required for the TTY bundle test")
      const token = "INCOGNITO_TOKEN_V01"
      const run = await driveChat(
        ["--no-session"],
        () => {},
        async ({ write, waitFor }) => {
          expect(await waitFor(/Ask, run/)).toBe(true)
          write(token)
          expect(await waitFor(new RegExp(token))).toBe(true)
          write("\r")
          expect(await waitFor(new RegExp(REPLY))).toBe(true)
        }
      )
      try {
        expect(run.text).toContain(REPLY)
        expect(filesContaining(run.cogniaHome, token)).toEqual([])
      } finally {
        fs.rmSync(run.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    })

    it("shows the saved conversation when resumed from the command line", async () => {
      if (!nodePtyAvailable()) throw new Error("node-pty is required for the TTY bundle test")
      const run = await driveChat(
        ["--resume", "saved-session"],
        (cogniaHome) => {
          const file = path.join(cogniaHome, "sessions", "saved-session.jsonl")
          fs.mkdirSync(path.dirname(file), { recursive: true })
          fs.writeFileSync(
            file,
            [
              { ts: 1, role: "user", content: "SAVED_QUESTION" },
              { ts: 2, role: "assistant", content: "SAVED_ANSWER" },
            ]
              .map((entry) => JSON.stringify(entry))
              .join("\n") + "\n"
          )
        },
        async ({ waitFor }) => {
          expect(await waitFor(/SAVED_ANSWER/)).toBe(true)
        }
      )
      try {
        expect(run.text).toContain("SAVED_QUESTION")
        expect(run.text).toContain("SAVED_ANSWER")
      } finally {
        fs.rmSync(run.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    })
  })

  /**
   * The non-TTY conversation, in the shipped artifact.
   *
   * Piped stdin takes a completely different path from the Ink TUI: a readline
   * REPL with its own command set, its own permission prompt and its own exit
   * codes. Every test for it ran in-process against injected dependencies, so
   * nothing proved the branch was still reachable once bundled, and a lazy
   * import that only resolves on a TTY is exactly the kind of thing that
   * breaks here and nowhere else.
   */
  describe("piped stdin", () => {
    it("runs the readline REPL and exits cleanly at EOF", () => {
      const result = runIsolated(["chat"], "/help\n")
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("cognia-agent — interactive")
      expect(result.stdout).toContain("/handoff")
    })

    it("takes several lines in one pipe", () => {
      const result = runIsolated(["chat"], "/help\n/clear\n/exit\n")
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("Started a fresh session.")
    })

    it("warns about an unknown command without ending the session", () => {
      const result = runIsolated(["chat"], "/nope\n/help\n")
      expect(result.status).toBe(0)
      expect(result.stderr).toContain("unknown command /nope")
      // The loop stayed alive: the next line was still processed.
      expect(result.stdout).toContain("/handoff")
    })

    it("says that resuming needs a terminal instead of silently starting fresh", () => {
      const result = runIsolated(["chat", "--continue"], "/exit\n")
      expect(result.stderr).toContain("interactive terminal")
    })

    it("never puts the terminal into the alternate screen when it is a pipe", () => {
      const result = runIsolated(["chat"], "/help\n")
      // `?1049` is the alternate screen and `?1000`/`?1002`/`?1006` are mouse
      // reporting. A pipe that received them would corrupt whatever consumes
      // it, and leave a terminal wedged if the pipe was a `tee`.
      expect(result.stdout).not.toContain("?1049")
      expect(result.stdout).not.toContain("?1006")
      expect(result.stdout).not.toContain("?25l")
    })

    it("asks for a prompt rather than running an empty turn", () => {
      const result = runIsolated(["run"], "")
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain("a prompt is required")
    })

    it("accepts the prompt from the pipe itself", () => {
      const result = runIsolated(["run"], "summarise this repository\n")
      // No credentials in an isolated HOME, so the turn cannot succeed. What
      // this pins is that the prompt was ACCEPTED: the "a prompt is required"
      // refusal is what a dropped stdin looks like, and it must not appear.
      expect(result.stderr).not.toContain("a prompt is required")
    })
  })
})
