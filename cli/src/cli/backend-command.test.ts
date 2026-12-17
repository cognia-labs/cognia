import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { parseArgv } from "./args"

const dataRoots: string[] = []

jest.mock("../runtime/external/dsh-installer", () => {
  const actual = jest.requireActual("../runtime/external/dsh-installer")
  return {
    ...actual,
    defaultDataRoot: () => dataRoots[dataRoots.length - 1],
  }
})

// Imported after the mock so `defaultDataRoot` is the stubbed one.
import { backendCommand, resolveRuntimeSourceDir } from "./backend-command"
import {
  acquireDshProcessLease,
  DshInstallError,
  RUNTIME_ARTIFACTS,
} from "../runtime/external/dsh-installer"

/**
 * The runtime artifacts committed with the package. `ops-worker*` is generated
 * per build target by `scripts/build/stage-dsh-ops-runtime.mjs` (gitignored), so
 * a fresh checkout does not have it; its staging and source naming are pinned by
 * `stage-dsh-ops-runtime.test.mjs` and `dsh-installer.test.ts`.
 */
const COMMITTED_RUNTIME_ARTIFACTS = RUNTIME_ARTIFACTS.filter(
  (artifact) => !artifact.startsWith("ops-worker")
)

function sink() {
  const out: string[] = []
  const err: string[] = []
  return {
    ctx: { out: { write: (t: string) => out.push(t), error: (t: string) => err.push(t) } },
    out,
    err,
  }
}

function args(line: string) {
  return parseArgv(line.split(" ").filter(Boolean))
}

let dataRoot: string

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-cmd-"))
  dataRoots.push(dataRoot)
})

afterEach(() => {
  fs.rmSync(dataRoot, { recursive: true, force: true })
  dataRoots.pop()
})

describe("argument handling", () => {
  it("requires an action", async () => {
    const { ctx, err } = sink()
    expect(await backendCommand(args("backend"), ctx)).toBe(1)
    expect(err.join()).toContain("usage:")
  })

  it("requires a backend name", async () => {
    const { ctx, err } = sink()
    expect(await backendCommand(args("backend install"), ctx)).toBe(1)
    expect(err.join()).toContain("usage:")
  })

  it("rejects an unknown backend and lists the supported ones", async () => {
    const { ctx, err } = sink()
    expect(await backendCommand(args("backend install nonesuch"), ctx)).toBe(1)
    expect(err.join()).toContain("deepseek-harness")
  })

  it("explains that a real external agent is not Cognia-managed", async () => {
    // `pi-rpc` is a known preset — "unknown backend" would be wrong; the
    // command manages only runtimes Cognia installs itself.
    const { ctx, err } = sink()
    expect(await backendCommand(args("backend doctor pi-rpc"), ctx)).toBe(1)
    const text = err.join()
    expect(text).toContain("user-installed external agent")
    expect(text).toContain("deepseek-harness")
    expect(text).not.toContain("unknown backend")
  })

  it("rejects an unknown action", async () => {
    const { ctx, err } = sink()
    expect(await backendCommand(args("backend frobnicate deepseek-harness"), ctx)).toBe(1)
    expect(err.join()).toContain("expected install, doctor, remove, inspect, rollback, or recover")
  })
})

describe("doctor", () => {
  it("reports an uninstalled runtime as unhealthy", async () => {
    const { ctx, err } = sink()
    expect(await backendCommand(args("backend doctor deepseek-harness"), ctx)).toBe(1)
    expect(err.join("\n")).toContain("unhealthy")
  })

  it("defaults to the read-only profile", async () => {
    // Read-only is the only profile whose authority cannot be escalated at
    // runtime on this transport, so it must be what an unqualified command means.
    const { ctx, err } = sink()
    await backendCommand(args("backend doctor deepseek-harness"), ctx)
    expect(err.join("\n")).toContain("cognia-sdk-readonly")
  })

  it("honours --profile workspace", async () => {
    const { ctx, err } = sink()
    await backendCommand(args("backend doctor deepseek-harness --profile workspace"), ctx)
    expect(err.join("\n")).toContain("cognia-sdk-workspace")
  })
})

describe("remove", () => {
  it("refuses a live host-owned process without trusting a renderer count", async () => {
    const lease = acquireDshProcessLease(dataRoot, "other-host")
    const { ctx, err, out } = sink()
    try {
      expect(await backendCommand(args("backend remove deepseek-harness"), ctx)).toBe(1)
      expect(err.join()).toContain("process leases")
      expect(out.join()).not.toContain("Removed")
    } finally {
      lease.release()
    }
  })

  it("is idempotent when nothing is installed", async () => {
    const { ctx, out } = sink()
    expect(await backendCommand(args("backend remove deepseek-harness"), ctx)).toBe(0)
    expect(out.join()).toContain("Removed")
    expect(out.join()).toContain("Preserved local sessions")
  })

  it("preserves durable state by default and purges only with --purge-data (A05)", async () => {
    const home = path.join(dataRoot, "deepseek-harness")
    fs.mkdirSync(path.join(home, "sessions"), { recursive: true })
    fs.writeFileSync(path.join(home, "sessions", "keep.jsonl"), "session")
    fs.writeFileSync(path.join(home, "launcher.mjs"), "stub")

    const first = sink()
    expect(await backendCommand(args("backend remove deepseek-harness"), first.ctx)).toBe(0)
    expect(fs.existsSync(path.join(home, "launcher.mjs"))).toBe(false)
    expect(fs.readFileSync(path.join(home, "sessions", "keep.jsonl"), "utf8")).toBe("session")
    expect(first.out.join("")).toContain("Preserved local sessions")

    const second = sink()
    expect(
      await backendCommand(args("backend remove deepseek-harness --purge-data"), second.ctx)
    ).toBe(0)
    expect(fs.existsSync(home)).toBe(false)
    expect(second.out.join("")).toContain("Purged local sessions")
  })
})

describe("inspect, rollback, and recover (A06)", () => {
  it("inspects absent slots cleanly", async () => {
    const { ctx, out } = sink()
    expect(await backendCommand(args("backend inspect deepseek-harness"), ctx)).toBe(0)
    expect(out.join("")).toContain("live: absent")
    expect(out.join("")).toContain("previous: absent")
  })

  it("rejects recover without a valid target", async () => {
    const { ctx, err } = sink()
    expect(await backendCommand(args("backend recover deepseek-harness"), ctx)).toBe(1)
    expect(err.join("")).toContain("--use <previous|live>")
  })
})

describe("resolveRuntimeSourceDir", () => {
  it("resolves to the package-owned runtime directory holding the real artifacts", () => {
    // Guards the path arithmetic: a wrong number of `..` would only surface as
    // a confusing "artifact missing" at install time.
    const dir = resolveRuntimeSourceDir(import.meta.url)
    expect(dir).toBe(path.resolve("packages/agent-dsh/runtime"))
    for (const artifact of COMMITTED_RUNTIME_ARTIFACTS) {
      expect(fs.existsSync(path.join(dir, artifact))).toBe(true)
    }
  })

  it("resolves the same artifacts relative to the built CLI", () => {
    const moduleUrl = new URL("../../dist/cli/backend-command.js", import.meta.url).href
    expect(resolveRuntimeSourceDir(moduleUrl)).toBe(path.resolve("packages/agent-dsh/runtime"))
  })

  it.each([
    "../runtime/external/node-backend.ts",
    "../../dist/runtime/external/node-backend.js",
    "../../dist/cognia-agent.js",
  ])("resolves artifacts from the host module or bundle at %s", (relativeUrl) => {
    const moduleUrl = new URL(relativeUrl, import.meta.url).href
    expect(resolveRuntimeSourceDir(moduleUrl)).toBe(path.resolve("packages/agent-dsh/runtime"))
  })

  it("reports a missing payload when no ancestor contains the runtime", () => {
    const moduleUrl = pathToFileURL(path.join(dataRoot, "backend-command.js")).href
    expect(() => resolveRuntimeSourceDir(moduleUrl)).toThrow(DshInstallError)
  })
})

describe("install", () => {
  it("installs from the real runtime source and reports the channel", async () => {
    const { ctx, out } = sink()
    const install = jest.fn(async (options: { sourceDir: string }) => {
      // The command must hand the installer the real artifact directory.
      for (const artifact of COMMITTED_RUNTIME_ARTIFACTS) {
        expect(fs.existsSync(path.join(options.sourceDir, artifact))).toBe(true)
      }
      return {
        channelId: "dsh-0.1.0-rc.6-abcdef12",
        upstreamVersion: "0.1.0-rc.6",
      } as never
    })

    const code = await backendCommand(args("backend install deepseek-harness"), {
      ...ctx,
      install: install as never,
    })

    expect(code).toBe(0)
    expect(install).toHaveBeenCalledTimes(1)
    const text = out.join("")
    expect(text).toContain("Installed to")
    expect(text).toContain("dsh-0.1.0-rc.6-abcdef12")
    // Upstream promises breaking changes; this warning is not optional.
    expect(text).toContain("EXPERIMENTAL")
  })

  it("reports an install failure without a stack trace", async () => {
    const { ctx, err } = sink()
    const { DshInstallError } = jest.requireActual("../runtime/external/dsh-installer")
    const install = jest.fn(async () => {
      throw new DshInstallError("npm install failed; the previous runtime was left in place.")
    })
    const code = await backendCommand(args("backend install deepseek-harness"), {
      ...ctx,
      install: install as never,
    })
    expect(code).toBe(1)
    expect(err.join()).toContain("previous runtime was left in place")
  })

  it("lets an unexpected error propagate rather than reporting success", async () => {
    const { ctx } = sink()
    const install = jest.fn(async () => {
      throw new TypeError("programmer error")
    })
    await expect(
      backendCommand(args("backend install deepseek-harness"), {
        ...ctx,
        install: install as never,
      })
    ).rejects.toThrow(TypeError)
  })

  it("fails install command if post-install doctor reports unhealthy (A04)", async () => {
    const { ctx, err } = sink()
    const install = jest.fn(
      async () =>
        ({
          channelId: "dsh-0.3.0-rc.2-12345678",
          upstreamVersion: "0.3.0-rc.2",
        }) as never
    )
    const doctor = jest.fn(() => ({
      healthy: false,
      findings: [
        {
          code: "dependencies-missing" as const,
          severity: "error" as const,
          detail: "missing dsh",
        },
      ],
    }))
    const code = await backendCommand(args("backend install deepseek-harness"), {
      ...ctx,
      install: install as never,
      doctor,
    })
    expect(code).toBe(1)
    expect(err.join("\n")).toContain("failed verification")
    expect(err.join("\n")).toContain("dependencies-missing")
  })
})
