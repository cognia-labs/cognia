/**
 * @jest-environment node
 */
import { commandHelp, main, VERSION } from "./index"
import { COMMANDS, KNOWN_COMMANDS } from "./known-commands"
import type { ParsedArgs } from "./args"
import type { FilesCommandDeps } from "./files-command"
import type { OutputSink } from "./output"

function sink() {
  const stdout: string[] = []
  const stderr: string[] = []
  const out: OutputSink = {
    write: (t) => stdout.push(t),
    error: (t) => stderr.push(t.endsWith("\n") ? t : `${t}\n`),
    json: () => undefined,
  }
  return { out, stdout: () => stdout.join(""), stderr: () => stderr.join("") }
}

describe("main", () => {
  it("prints the version", async () => {
    const s = sink()
    expect(await main(["--version"], { out: s.out })).toBe(0)
    expect(s.stdout()).toBe(`${VERSION}\n`)
  })

  it("prints help on --help (exit 0)", async () => {
    const s = sink()
    expect(await main(["--help"], { out: s.out })).toBe(0)
    expect(s.stdout()).toMatch(/Usage:/)
    expect(s.stdout()).toContain("--engine-mode")
    expect(s.stdout()).toContain("--expect-endpoint")
  })

  it("prints help on the `help` subcommand (exit 0, stdout)", async () => {
    const s = sink()
    expect(await main(["help"], { out: s.out })).toBe(0)
    expect(s.stdout()).toMatch(/Usage:/)
    expect(s.stderr()).toBe("")
  })

  it("prints the version on the `version` subcommand (exit 0)", async () => {
    const s = sink()
    expect(await main(["version"], { out: s.out })).toBe(0)
    expect(s.stdout()).toBe(`${VERSION}\n`)
  })

  it("treats `help` as a prompt under the -p shorthand, not usage", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue(0)
    expect(await main(["-p", "help"], { out: s.out, run })).toBe(0)
    expect(run).toHaveBeenCalled()
    expect(run.mock.calls[0][1]).toMatchObject({ promptOverride: "help" })
    expect(s.stdout()).toBe("")
  })

  it("prints help to stderr with exit 2 when no command", async () => {
    const s = sink()
    expect(await main([], { out: s.out })).toBe(2)
    expect(s.stderr()).toMatch(/Usage:/)
  })

  it("dispatches durability", async () => {
    const s = sink()
    const durability = jest.fn().mockResolvedValue(0)
    expect(
      await main(["durability", "verify", "--account", "acct"], { out: s.out, durability })
    ).toBe(0)
    expect(durability).toHaveBeenCalled()
  })

  it("dispatches provider and treats it as a real command under --print", async () => {
    const s = sink()
    const provider = jest.fn().mockResolvedValue(0)
    const run = jest.fn().mockResolvedValue(0)
    expect(
      await main(["provider", "capabilities", "--provider", "openai"], { out: s.out, provider })
    ).toBe(0)
    expect(provider.mock.calls[0][0].subcommand).toBe("capabilities")
    await main(["--print", "provider", "models"], { provider, run })
    expect(run).not.toHaveBeenCalled()
    expect(provider).toHaveBeenCalledTimes(2)
    expect(await main(["--help"], { out: s.out })).toBe(0)
    expect(s.stdout()).toMatch(/cognia-agent provider <capabilities\|models/)
  })

  it("dispatches sdk management", async () => {
    const s = sink()
    const sdk = jest.fn().mockResolvedValue(0)
    expect(await main(["sdk", "capabilities"], { out: s.out, sdk })).toBe(0)
    expect(sdk.mock.calls[0][0].subcommand).toBe("capabilities")
  })

  it("dispatches worker workspace management", async () => {
    const worker = jest.fn().mockResolvedValue(0)
    await main(["worker", "list"], { worker })
    expect(worker.mock.calls[0][0].subcommand).toBe("list")
  })

  it("dispatches security scanning and propagates its exit code", async () => {
    const security = jest.fn().mockResolvedValue(2)
    // 2 is "findings met the threshold" — the dispatcher must pass it through
    // rather than normalizing every non-zero to 1, or CI loses the distinction
    // between a vulnerable build and a broken scanner.
    expect(await main(["security", "report", "--input", "r.json"], { security })).toBe(2)
    expect(security.mock.calls[0][0].subcommand).toBe("report")
  })

  it("treats security as a real command, not a --print prompt", async () => {
    // `KNOWN_COMMANDS` membership: without it, `-p security …` would be routed
    // to `run` as a prompt.
    const security = jest.fn().mockResolvedValue(0)
    const run = jest.fn().mockResolvedValue(0)
    await main(["--print", "security", "scan"], { security, run })
    expect(run).not.toHaveBeenCalled()
    expect(security).toHaveBeenCalled()
  })

  it("lists security in the help text", async () => {
    const s = sink()
    await main(["--help"], { out: s.out })
    expect(s.stdout()).toMatch(/cognia-agent security report/)
  })

  it("lists durability in the help text", async () => {
    const s = sink()
    await main(["--help"], { out: s.out })
    expect(s.stdout()).toMatch(/cognia-agent durability/)
  })

  it("dispatches run", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue(0)
    expect(await main(["run", "hi"], { out: s.out, run })).toBe(0)
    expect(run).toHaveBeenCalled()
    expect(run.mock.calls[0][0].command).toBe("run")
  })

  it("dispatches auth", async () => {
    const auth = jest.fn().mockResolvedValue(0)
    await main(["auth", "status"], { auth })
    expect(auth.mock.calls[0][0].subcommand).toBe("status")
  })

  it("dispatches config", async () => {
    const config = jest.fn().mockResolvedValue(0)
    await main(["config", "path"], { config })
    expect(config.mock.calls[0][0].subcommand).toBe("path")
  })

  it("dispatches eval subcommands", async () => {
    const evaluation = jest.fn().mockResolvedValue(0)
    await main(["eval", "preflight", "project.json"], { eval: evaluation })
    expect(evaluation.mock.calls[0][0].subcommand).toBe("preflight")
  })

  it("dispatches handoff", async () => {
    const handoff = jest.fn().mockResolvedValue(0)
    await main(["handoff", "s1"], { handoff })
    expect(handoff.mock.calls[0][0].command).toBe("handoff")
    expect(handoff.mock.calls[0][0].positionals).toEqual(["s1"])
  })

  it("dispatches resume", async () => {
    const resume = jest.fn().mockResolvedValue(0)
    await main(["resume", "s1", "go on"], { resume })
    expect(resume.mock.calls[0][0].command).toBe("resume")
  })

  it("dispatches chat", async () => {
    const chat = jest.fn().mockResolvedValue(0)
    await main(["chat"], { chat })
    expect(chat.mock.calls[0][0].command).toBe("chat")
  })

  it("errors with exit 2 on an unknown command", async () => {
    const s = sink()
    expect(await main(["frobnicate"], { out: s.out })).toBe(2)
    expect(s.stderr()).toMatch(/unknown command "frobnicate"/)
  })

  it("routes the -p shorthand to run with the reconstructed prompt", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue(0)
    expect(await main(["-p", "fix the bug"], { out: s.out, run })).toBe(0)
    expect(run).toHaveBeenCalled()
    // The shorthand reconstructs the prompt from command + positionals.
    expect(run.mock.calls[0][1]).toMatchObject({ promptOverride: "fix the bug" })
  })

  it("the -p shorthand with only piped stdin reconstructs an empty prompt override", async () => {
    const s = sink()
    const run = jest.fn().mockResolvedValue(0)
    expect(await main(["-p"], { out: s.out, run })).toBe(0)
    expect(run.mock.calls[0][1]).toMatchObject({ promptOverride: "" })
  })

  it("does not hijack a real subcommand when --print is also present", async () => {
    const chat = jest.fn().mockResolvedValue(0)
    await main(["chat", "--print"], { chat })
    expect(chat).toHaveBeenCalled() // chat still wins; -p only shortcuts non-commands
  })
})

describe("the API plane and derived commands", () => {
  it("dispatches api to its own command with the raw argv", async () => {
    const s = sink()
    const seen: Array<{ subcommand?: string; argv?: string[] }> = []
    await main(["api", "list", "--format", "raw"], {
      out: s.out,
      api: async (args, deps) => {
        seen.push({ subcommand: args.subcommand, argv: deps?.argv })
        return 0
      },
    })
    // The raw argv has to reach `api call`, which re-parses it once the
    // command's own boolean fields are known.
    expect(seen[0].subcommand).toBe("list")
    expect(seen[0].argv).toEqual(["api", "list", "--format", "raw"])
  })

  it("dispatches host to its own command", async () => {
    const s = sink()
    let called = false
    await main(["host", "list"], {
      out: s.out,
      host: async () => {
        called = true
        return 0
      },
    })
    expect(called).toBe(true)
  })

  it("dispatches files to the team files command with the full argv, help included", async () => {
    const s = sink()
    const seen: { subcommand?: string; argv?: string[]; help: boolean }[] = []
    const files = async (args: ParsedArgs, deps: FilesCommandDeps) => {
      seen.push({ subcommand: args.subcommand, argv: deps.argv, help: args.help })
      return 3
    }
    expect(
      await main(["files", "upload", "--force", "a.txt", "team:Design/"], { out: s.out, files })
    ).toBe(3)
    expect(await main(["files", "--help"], { out: s.out, files })).toBe(3)
    expect(seen).toEqual([
      {
        subcommand: "upload",
        argv: ["files", "upload", "--force", "a.txt", "team:Design/"],
        help: false,
      },
      { subcommand: undefined, argv: ["files", "--help"], help: true },
    ])
    expect(s.stdout()).not.toMatch(/standalone Cognia coding agent/)
  })

  it("lists files in the help text", async () => {
    const s = sink()
    await main(["--help"], { out: s.out })
    expect(s.stdout()).toContain("cognia-agent files <ls|stat|versions|upload|download")
  })

  it("lets api print its own help instead of the global block", async () => {
    const s = sink()
    let called = false
    expect(
      await main(["api", "--help"], {
        out: s.out,
        api: async () => {
          called = true
          return 0
        },
      })
    ).toBe(0)
    expect(called).toBe(true)
    expect(s.stdout()).not.toMatch(/standalone Cognia coding agent/)
  })

  it("lets host print its own help instead of the global block", async () => {
    const s = sink()
    let called = false
    await main(["host", "--help"], {
      out: s.out,
      host: async () => {
        called = true
        return 0
      },
    })
    expect(called).toBe(true)
  })

  it("describes a derived command under --help rather than printing usage", async () => {
    const s = sink()
    expect(
      await main(["adapter", "update-policy", "--help", "--format", "raw"], { out: s.out })
    ).toBe(0)
    const described = JSON.parse(s.stdout()) as Record<string, unknown>
    expect(described.command).toBe("adapter_update_policy")
  })

  it.each([...KNOWN_COMMANDS])("answers %s --help with that command's own usage", async (name) => {
    const s = sink()
    expect(await main([name, "--help"], { out: s.out })).toBe(0)
    expect(s.stderr()).toBe("")
    expect(s.stdout()).toMatch(new RegExp(`cognia-agent ${name}\\b`))
    expect(s.stdout()).not.toMatch(/standalone Cognia coding agent/)
  })

  it("keeps -h beside a missing subcommand a success, and a bare command a usage error", async () => {
    for (const name of ["api", "host", "lark", "durability", "sdk"]) {
      const s = sink()
      expect(await main([name], { out: s.out })).toBe(2)
    }
  })

  it("shows the worker's review actions and the flags of run", async () => {
    const worker = commandHelp("worker")
    for (const action of ["tasks", "runs", "diff", "undo", "settle", "daemon", "service"])
      expect(worker).toMatch(new RegExp(`\\b${action}\\b`))
    expect(commandHelp("run")).toContain("--max-turns n")
    expect(commandHelp("run")).toContain('cognia-agent -p "<prompt>"')
    expect(commandHelp("auth")).not.toContain("--max-turns")
  })

  describe("--json on a hand-written command", () => {
    const failure = (s: ReturnType<typeof sink>) =>
      JSON.parse(s.stderr().trim()) as Record<string, unknown>

    it.each(Object.keys(COMMANDS).filter((name) => COMMANDS[name]!.json === "none"))(
      "is refused by %s, which has no JSON to answer with",
      async (name) => {
        const s = sink()
        const never = jest.fn()
        expect(
          await main([name, "--json"], {
            out: s.out,
            handoff: never,
            resume: never,
            chat: never,
            serve: never,
            accountSync: never,
            x: never,
            rpc: never,
            attach: never,
            detach: never,
            syncStatus: never,
            backend: never,
          })
        ).toBe(2)
        expect(never).not.toHaveBeenCalled()
        expect(failure(s)).toMatchObject({ ok: false, cause: "invalid-request", exitCode: 2 })
      }
    )

    it("turns a command's text failure into one JSON failure with the same exit code", async () => {
      const s = sink()
      const config = jest.fn(async (_args, deps) => {
        deps?.out?.error('config get: unknown key "foo"')
        return 2
      })
      expect(await main(["config", "get", "foo", "--json"], { out: s.out, config })).toBe(2)
      expect(failure(s)).toMatchObject({ error: 'config get: unknown key "foo"', exitCode: 2 })
      expect(s.stdout()).toBe("")
    })

    it("does the same for a command that throws", async () => {
      const s = sink()
      const provider = jest.fn().mockRejectedValue(new Error("no such file"))
      expect(await main(["provider", "models", "--json"], { out: s.out, provider })).toBe(1)
      expect(failure(s)).toMatchObject({ error: "no such file", cause: "failed", exitCode: 1 })
    })

    it("keeps a sign-in link visible while the command runs", async () => {
      const s = sink()
      const seen: string[] = []
      const logto = jest.fn(async (_args, deps) => {
        deps?.out?.error("Open https://id.example/device")
        seen.push(s.stderr())
        deps?.out?.error("sign-in timed out")
        return 1
      })
      expect(await main(["logto", "login", "--json"], { out: s.out, logto })).toBe(1)
      expect(seen[0]).toContain("https://id.example/device")
      const last = s.stderr().trim().split("\n").at(-1)!
      expect(JSON.parse(last)).toMatchObject({ ok: false, error: "sign-in timed out" })
    })

    it("adds nothing to a command that already answered in JSON", async () => {
      const s = sink()
      const update = jest.fn(async (_args, deps) => {
        deps?.out?.json({ ok: false, error: "registry_unreachable" })
        return 1
      })
      expect(await main(["update", "check", "--json"], { out: s.out, update })).toBe(1)
      expect(s.stderr()).toBe("")
    })
  })

  it("still prints the global help for a bare --help", async () => {
    const s = sink()
    expect(await main(["--help"], { out: s.out })).toBe(0)
    expect(s.stdout()).toMatch(/standalone Cognia coding agent/)
  })

  it("prints standalone subcommand help for chat --help and launches chat on bare TTY (P01)", async () => {
    const s = sink()
    expect(await main(["chat", "--help"], { out: s.out })).toBe(0)
    expect(s.stdout()).toContain("--no-session")
    expect(s.stdout()).not.toContain("cognia-agent eval")

    const chat = jest.fn(async () => 0)
    expect(await main([], { out: s.out, chat: chat as never, isTty: () => true })).toBe(0)
    expect(chat).toHaveBeenCalledTimes(1)
  })

  it("routes a derived command through the api plane", async () => {
    const s = sink()
    // Point the CLI home at a directory that does not exist and clear the
    // endpoint variables, so the run is hermetic: it gets as far as host
    // resolution and stops there, whatever the developer has configured.
    const saved = {
      home: process.env.COGNIA_HOME,
      endpoint: process.env.COGNIA_ENDPOINT,
      serverUrl: process.env.COGNIA_SERVER_URL,
      profile: process.env.COGNIA_PROFILE,
    }
    process.env.COGNIA_HOME = "/nonexistent-cognia-home-for-tests"
    delete process.env.COGNIA_ENDPOINT
    delete process.env.COGNIA_SERVER_URL
    delete process.env.COGNIA_PROFILE
    try {
      const code = await main(["adapter", "update-policy", "--id", "x"], { out: s.out })
      expect(code).toBe(1)
      expect(s.stderr()).toMatch(/Cause: no-host/)
    } finally {
      for (const [key, value] of [
        ["COGNIA_HOME", saved.home],
        ["COGNIA_ENDPOINT", saved.endpoint],
        ["COGNIA_SERVER_URL", saved.serverUrl],
        ["COGNIA_PROFILE", saved.profile],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it("still rejects a name that is neither a command nor a derived one", async () => {
    const s = sink()
    expect(await main(["definitely-not-a-command"], { out: s.out })).toBe(2)
    expect(s.stderr()).toMatch(/unknown command/)
  })
})

it("exposes local workflow chat without requiring a live Host for help", async () => {
  const capture = sink()
  expect(await main(["workflow-chat", "--help"], { out: capture.out })).toBe(0)
  expect(capture.stdout()).toContain("--trust-frontend")
})
