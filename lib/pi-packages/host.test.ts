import { executeShell, type ShellResult } from "@/lib/shell/exec"
import {
  detectPiCli,
  invalidatePiCliCache,
  loadPiPackages,
  runPiMutation,
  setPiPackageEnabled,
} from "./host"
import type { PiHostDeps } from "./host"
import type { PiPackagesChange, PiPackagesRead } from "./settings-io"
import type { PiPackageSource } from "./types"

function shell(partial: Partial<ShellResult> = {}): ShellResult {
  return {
    stdout: "",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    ...partial,
  }
}

function read(partial: Partial<PiPackagesRead> = {}): PiPackagesRead {
  return { packages: [], unparseable: false, missing: false, warnings: [], ...partial }
}

function deps(overrides: Partial<PiHostDeps> = {}): Partial<PiHostDeps> {
  return {
    isDesktop: () => true,
    exec: jest.fn(async () => shell()),
    readUser: jest.fn(async () => read()),
    readProject: jest.fn(async () => read()),
    updateUser: jest.fn(async () => ({ path: "/home/u/.pi/agent/settings.json" })),
    updateProject: jest.fn(async () => ({ path: "/repo/.pi/settings.json" })),
    piAgentDir: jest.fn(async () => "/home/u/.pi/agent"),
    ...overrides,
  }
}

/** A scope file holding `packages`; `written` records what each change stored. */
function scopeFile(packages: PiPackageSource[]) {
  const written: PiPackageSource[][] = []
  const apply = async (change: PiPackagesChange) => {
    written.push([...change(packages)])
    return { path: "/p" }
  }
  return {
    written,
    updateUser: jest.fn(apply),
    updateProject: jest.fn((_cwd: string, change: PiPackagesChange) => apply(change)),
  }
}

jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("@/lib/shell/exec", () => ({ executeShell: jest.fn() }))

describe("detectPiCli", () => {
  const probe = jest.mocked(executeShell)
  afterEach(() => {
    invalidatePiCliCache()
    probe.mockReset()
    jest.useRealTimers()
  })

  it("shares a pending CLI probe between panes and expires it after completion", async () => {
    jest.useFakeTimers()
    const slow = Promise.withResolvers<ShellResult>()
    probe.mockReturnValueOnce(slow.promise).mockResolvedValue(shell({ stdout: "1.11.0" }))
    const first = detectPiCli()
    jest.advanceTimersByTime(5000)
    const second = detectPiCli()
    slow.resolve(shell({ stdout: "1.10.0" }))
    expect(await Promise.all([first, second])).toEqual([
      { available: true, version: "1.10.0" },
      { available: true, version: "1.10.0" },
    ])
    jest.advanceTimersByTime(59_999)
    expect((await detectPiCli()).version).toBe("1.10.0")
    jest.advanceTimersByTime(1)
    expect((await detectPiCli()).version).toBe("1.11.0")
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it("keeps an invalidated slow probe from overwriting a manual refresh", async () => {
    const slow = Promise.withResolvers<ShellResult>()
    probe.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(shell({ stdout: "1.10.0" }))
    const old = detectPiCli()
    invalidatePiCliCache()
    expect((await detectPiCli()).version).toBe("1.10.0")
    slow.resolve(shell({ exitCode: 127 }))
    expect((await old).available).toBe(false)
    expect(await detectPiCli()).toEqual({ available: true, version: "1.10.0" })
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it("reports the version parsed out of `pi --version`", async () => {
    const result = await detectPiCli(deps({ exec: async () => shell({ stdout: "0.84.1\n" }) }))
    expect(result).toEqual({ available: true, version: "0.84.1" })
  })

  it("tolerates a name prefix in the version output", async () => {
    const result = await detectPiCli(deps({ exec: async () => shell({ stdout: "pi 0.84.1" }) }))
    expect(result.version).toBe("0.84.1")
  })

  it("reports unavailable on a non-zero exit rather than throwing", async () => {
    const result = await detectPiCli(deps({ exec: async () => shell({ exitCode: 127 }) }))
    expect(result).toEqual({ available: false })
  })

  /** A missing binary is the case the fallback exists for, not an error. */
  it("swallows a thrown exec and reports unavailable", async () => {
    const result = await detectPiCli(
      deps({
        exec: async () => {
          throw new Error("no shell")
        },
      })
    )
    expect(result).toEqual({ available: false })
  })

  it("never probes outside the desktop shell", async () => {
    const exec = jest.fn(async () => shell())
    const result = await detectPiCli(deps({ isDesktop: () => false, exec }))
    expect(result).toEqual({ available: false })
    expect(exec).not.toHaveBeenCalled()
  })
})

describe("loadPiPackages", () => {
  it("reads both scopes separately and probes the CLI", async () => {
    const readUser = jest.fn(async () => read({ packages: ["npm:a"] }))
    const readProject = jest.fn(async () => read({ packages: ["npm:b"] }))
    const snapshot = await loadPiPackages("/repo", deps({ readUser, readProject }))
    expect(snapshot.user.packages).toEqual(["npm:a"])
    expect(snapshot.project.packages).toEqual(["npm:b"])
    expect(readProject).toHaveBeenCalledWith("/repo")
    expect(snapshot.projectCwd).toBe("/repo")
  })

  /**
   * Without this, a relative `./ext` in both files resolves to one identity and
   * one of the two packages vanishes from the list.
   */
  it("carries the user base dir so local specs get distinct identities", async () => {
    const snapshot = await loadPiPackages("/repo", deps())
    expect(snapshot.userBaseDir).toBe("/home/u/.pi/agent")
  })

  it("skips the project read when no workspace is open", async () => {
    const readProject = jest.fn(async () => read())
    const snapshot = await loadPiPackages(null, deps({ readProject }))
    expect(readProject).not.toHaveBeenCalled()
    expect(snapshot.project.missing).toBe(true)
  })
})

describe("runPiMutation", () => {
  const CLI = { available: true, version: "0.84.1" }
  const NO_CLI = { available: false }

  it("shells out to Pi when the CLI is present", async () => {
    const exec = jest.fn(async () => shell({ stdout: "installed" }))
    const outcome = await runPiMutation(
      { kind: "install", spec: "npm:a", scope: "user" },
      { cwd: "/repo", cli: CLI },
      deps({ exec })
    )
    expect(outcome.ok).toBe(true)
    expect(exec).toHaveBeenCalledWith("pi install npm:a", ".", expect.any(Number))
    expect(outcome.output).toBe("installed")
  })

  /** `-l` writes into the cwd's `.pi/`, so the cwd has to be the project. */
  it("runs a project-scope mutation inside the project directory", async () => {
    const exec = jest.fn(async () => shell())
    await runPiMutation(
      { kind: "install", spec: "npm:a", scope: "project" },
      { cwd: "/repo", cli: CLI },
      deps({ exec })
    )
    expect(exec).toHaveBeenCalledWith("pi install npm:a -l --approve", "/repo", expect.any(Number))
  })

  it("fails a project mutation with no workspace open", async () => {
    const outcome = await runPiMutation(
      { kind: "install", spec: "npm:a", scope: "project" },
      { cwd: null, cli: CLI },
      deps()
    )
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toMatch(/no project scope/i)
  })

  it("surfaces a non-zero exit with its output", async () => {
    const outcome = await runPiMutation(
      { kind: "install", spec: "npm:nope", scope: "user" },
      { cwd: null, cli: CLI },
      deps({ exec: async () => shell({ exitCode: 1, stderr: "not found" }) })
    )
    expect(outcome.ok).toBe(false)
    expect(outcome.output).toContain("not found")
    expect(outcome.error).toContain("exited 1")
  })

  it("reports a timeout distinctly from a failure exit", async () => {
    const outcome = await runPiMutation(
      { kind: "install", spec: "npm:a", scope: "user" },
      { cwd: null, cli: CLI },
      deps({ exec: async () => shell({ timedOut: true, exitCode: null }) })
    )
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toMatch(/timed out/i)
  })

  it("edits settings.json when Pi is not on PATH", async () => {
    const file = scopeFile(["npm:a"])
    const outcome = await runPiMutation(
      { kind: "install", spec: "npm:b", scope: "user" },
      { cwd: null, cli: NO_CLI },
      deps({ updateUser: file.updateUser })
    )
    expect(outcome.ok).toBe(true)
    expect(outcome.plan.degradedReason).toBe("pi-unavailable")
    expect(file.written).toEqual([["npm:a", "npm:b"]])
  })

  it("removes via the fallback by identity, ignoring the pin", async () => {
    const file = scopeFile(["npm:a@1.0.0", "npm:b"])
    await runPiMutation(
      { kind: "remove", spec: "npm:a@9.9.9", scope: "user" },
      { cwd: null, cli: NO_CLI },
      deps({ updateUser: file.updateUser })
    )
    expect(file.written).toEqual([["npm:b"]])
  })

  it("writes the project file on a project-scope fallback", async () => {
    const file = scopeFile([])
    await runPiMutation(
      { kind: "install", spec: "npm:a", scope: "project" },
      { cwd: "/repo", cli: NO_CLI },
      deps({ updateProject: file.updateProject })
    )
    expect(file.updateProject).toHaveBeenCalledWith("/repo", expect.any(Function))
    expect(file.written).toEqual([["npm:a"]])
  })

  it("reports a refused read or write instead of success", async () => {
    const outcome = await runPiMutation(
      { kind: "install", spec: "npm:a", scope: "user" },
      { cwd: null, cli: NO_CLI },
      deps({
        updateUser: async () => {
          throw new Error("agent directory missing")
        },
      })
    )
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toBe("agent directory missing")
  })

  it("never bases a change on the display read, which reports a failure as empty", async () => {
    const readUser = jest.fn(async () => read({ missing: true, warnings: ["read failed"] }))
    const file = scopeFile(["npm:keep-a", "npm:keep-b"])
    await runPiMutation(
      { kind: "install", spec: "npm:new", scope: "user" },
      { cwd: null, cli: NO_CLI },
      deps({ readUser, updateUser: file.updateUser })
    )
    expect(readUser).not.toHaveBeenCalled()
    expect(file.written).toEqual([["npm:keep-a", "npm:keep-b", "npm:new"]])
  })
})

describe("setPiPackageEnabled", () => {
  it("writes autoload:false to disable, matching what pi config writes", async () => {
    const file = scopeFile(["npm:a", "npm:b"])
    const result = await setPiPackageEnabled(
      "npm:a",
      "user",
      false,
      { cwd: null },
      deps({ updateUser: file.updateUser })
    )
    expect(result.ok).toBe(true)
    expect(file.written).toEqual([[{ source: "npm:a", autoload: false }, "npm:b"]])
  })

  it("removes the key to re-enable rather than writing autoload:true", async () => {
    const file = scopeFile([{ source: "npm:a", autoload: false }])
    await setPiPackageEnabled(
      "npm:a",
      "user",
      true,
      { cwd: null },
      deps({ updateUser: file.updateUser })
    )
    expect(file.written).toEqual([["npm:a"]])
  })

  it("refuses to toggle a package this scope does not declare", async () => {
    const file = scopeFile(["npm:a"])
    const result = await setPiPackageEnabled(
      "npm:missing",
      "user",
      false,
      { cwd: null },
      deps({ updateUser: file.updateUser })
    )
    expect(result).toEqual({ ok: false, error: "npm:missing is not declared in this scope." })
    expect(file.written).toEqual([])
  })

  it("refuses project scope with no workspace open", async () => {
    const result = await setPiPackageEnabled("npm:a", "project", false, { cwd: null }, deps())
    expect(result.ok).toBe(false)
  })

  it("matches relative local specs against the scope baseDir in setPiPackageEnabled and fallback runPiMutation", async () => {
    const toggled = scopeFile(["./ext"])
    const toggle = await setPiPackageEnabled(
      "/repo/.pi/ext",
      "project",
      false,
      { cwd: "/repo" },
      deps({ updateProject: toggled.updateProject })
    )
    expect(toggle.ok).toBe(true)
    expect(toggled.written).toEqual([[{ source: "./ext", autoload: false }]])

    const removed = scopeFile(["./ext", "npm:b"])
    const removal = await runPiMutation(
      { kind: "remove", spec: "/repo/.pi/ext", scope: "project" },
      { cwd: "/repo", cli: { available: false } },
      deps({ updateProject: removed.updateProject })
    )
    expect(removal.ok).toBe(true)
    expect(removed.written).toEqual([["npm:b"]])
  })
})
