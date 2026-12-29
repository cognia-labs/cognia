import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

let mockIsTauri = true
const invoke = jest.fn()

jest.mock("@/lib/tauri", () => ({
  isTauri: () => mockIsTauri,
}))
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}))

import "./web-clone"
import { getExecutor } from "../registry"
import { buildWebCloneOptions, resolveWebClonePath } from "./web-clone"

function run(params: Record<string, unknown>) {
  const reg = getExecutor("io.webClone" as never, 1)
  if (!reg) throw new Error("no executor for io.webClone")
  return reg.execute({
    params,
    // A run from a conversation in a worktree; no panel is open.
    origin: { workspaceRoot: "/repo", attended: true },
    log: () => {},
  } as unknown as StepExecutionContext)
}

beforeEach(() => {
  jest.clearAllMocks()
  mockIsTauri = true
})

describe("resolveWebClonePath", () => {
  it.each(["/tmp/out.html", "C:\\snap\\out"])("passes the absolute path %s through", (path) => {
    expect(resolveWebClonePath("output", path, "/repo")).toBe(path)
    expect(resolveWebClonePath("output", path, undefined)).toBe(path)
  })
  it("joins a relative path under the run's directory", () => {
    expect(resolveWebClonePath("output", "out/site.a", "/repo")).toBe("/repo/out/site.a")
  })
  it.each(["output", "convertLocal"] as const)(
    "refuses a relative %s when the run has no directory",
    (param) => {
      expect(() => resolveWebClonePath(param, "site", undefined)).toThrow(
        new RegExp(`relative ${param} path needs a run in a workspace`)
      )
    }
  )
  it.each(["../escape", "out/../../etc/passwd"])("refuses %s, which leaves it", (path) => {
    expect(() => resolveWebClonePath("output", path, "/repo")).toThrow(
      /must stay inside the workspace/
    )
  })
})

describe("buildWebCloneOptions", () => {
  it("requires url and output", () => {
    expect(() => buildWebCloneOptions({ output: "o" }, "/repo")).toThrow(/non-empty URL/)
    expect(() => buildWebCloneOptions({ url: "https://x/" }, "/repo")).toThrow(/output path/)
  })
  it("clamps tuning values and defaults mode to bundle", () => {
    const job = buildWebCloneOptions(
      {
        url: "https://x/",
        output: "/abs/out",
        maxAssets: 99999,
        concurrency: 0,
        timeout: 1,
      },
      "/repo"
    )
    expect(job.options.mode).toBe("bundle")
    expect(job.options.maxAssets).toBe(5000)
    expect(job.options.concurrency).toBe(1)
    expect(job.options.timeout).toBe(1000)
    expect(job.options.output).toBe("/abs/out")
    expect(job.options.frameworkCodegen).toBeUndefined()
  })
  it("a framework implies component extraction + codegen options", () => {
    const job = buildWebCloneOptions(
      {
        url: "https://x/",
        output: "/abs/out",
        framework: "react",
        codegenGenerateDrafts: true,
      },
      "/repo"
    )
    expect(job.options.extractComponents).toBe(true)
    expect(job.options.frameworkCodegen).toMatchObject({
      framework: "react",
      typescript: true,
      generateDrafts: true,
    })
  })
  it("rejects an unknown framework", () => {
    expect(() =>
      buildWebCloneOptions({ url: "https://x/", output: "/o", framework: "qwik" }, "/repo")
    ).toThrow(/unknown framework/)
  })
  it("builds a convert job from convertLocal, url-free and confined", () => {
    const job = buildWebCloneOptions(
      {
        convertLocal: "snapshots/site",
        output: "out",
        framework: "react",
      },
      "/repo"
    )
    expect(job.mode).toBe("convert")
    expect(job.url).toBeUndefined()
    expect(job.options.convertLocal).toBe("/repo/snapshots/site")
    expect(job.options.output).toBe("/repo/out")
    // Convert always runs the extraction pipeline.
    expect(job.options.extractComponents).toBe(true)
    expect(job.options.frameworkCodegen).toMatchObject({ framework: "react" })
  })
  it("rejects url + convertLocal together", () => {
    expect(() =>
      buildWebCloneOptions({ url: "https://x/", convertLocal: "snap", output: "o" }, "/repo")
    ).toThrow(/mutually exclusive/)
  })
  it("rejects a convertLocal that walks out of the workspace", () => {
    expect(() =>
      buildWebCloneOptions({ convertLocal: "../outside", output: "o" }, "/repo")
    ).toThrow(/must stay inside the workspace/)
  })
})

describe("io.webClone executor", () => {
  it("invokes web_clone_snapshot and returns the result", async () => {
    invoke.mockResolvedValue({
      envelope: {
        ok: true,
        result: {
          sourceUrl: "https://x/",
          timestamp: "t",
          mode: "bundle",
          output: "/repo/site",
          stats: { total: 3, fetched: 3 },
          assets: [],
        },
      },
    })
    const r = await run({ url: "https://x/", output: "site", mode: "bundle" })
    expect(invoke).toHaveBeenCalledWith(
      "web_clone_snapshot",
      expect.objectContaining({
        job: expect.objectContaining({ mode: "snapshot", url: "https://x/" }),
      })
    )
    expect(r.output).toMatchObject({ output: "/repo/site", mode: "bundle" })
  })

  it("throws when the runner reports a failure envelope", async () => {
    invoke.mockResolvedValue({
      envelope: { ok: false, error: { name: "FetchTargetBlockedError", message: "blocked" } },
    })
    await expect(run({ url: "https://x/", output: "site" })).rejects.toThrow(/blocked/)
  })

  it("refuses to run off the desktop app", async () => {
    mockIsTauri = false
    await expect(run({ url: "https://x/", output: "site" })).rejects.toThrow(/desktop app/)
    expect(invoke).not.toHaveBeenCalled()
  })

  it("runs a convert job end to end", async () => {
    invoke.mockResolvedValue({
      envelope: {
        ok: true,
        result: {
          sourceUrl: "",
          timestamp: "t",
          mode: "convert",
          output: "/repo/out",
          stats: {},
          assets: [],
        },
      },
    })
    const r = await run({ convertLocal: "snapshots/site", output: "out", framework: "vue" })
    expect(invoke).toHaveBeenCalledWith(
      "web_clone_snapshot",
      expect.objectContaining({
        job: expect.objectContaining({ mode: "convert", url: undefined }),
      })
    )
    expect(r.output).toMatchObject({ output: "/repo/out", mode: "convert" })
  })
})
