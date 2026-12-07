import {
  clearInstructionCache,
  discoverProjectAgentFiles,
  discoverProjectInstructionFiles,
  loadProjectInstructions,
  NO_INSTRUCTION_FS_WARNING,
} from "./load"
import type { InstructionFs } from "./types"

const workspaceFsMock = {
  statWorkspaceFile: jest.fn(),
  listWorkspaceDir: jest.fn(),
  readWorkspaceFile: jest.fn(),
}
jest.mock("@/lib/files/workspace-fs", () => ({
  statWorkspaceFile: (...a: unknown[]) => workspaceFsMock.statWorkspaceFile(...a),
  listWorkspaceDir: (...a: unknown[]) => workspaceFsMock.listWorkspaceDir(...a),
  readWorkspaceFile: (...a: unknown[]) => workspaceFsMock.readWorkspaceFile(...a),
}))

function fakeFs(files: Record<string, string>): InstructionFs {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "")
  const map = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]))
  return {
    async exists(p) {
      return map.has(norm(p))
    },
    async readDir(p) {
      const prefix = `${norm(p)}/`
      const names = new Set<string>()
      let any = false
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) {
          any = true
          const rest = key.slice(prefix.length)
          if (!rest.includes("/")) names.add(rest)
        }
      }
      if (!any) throw new Error(`ENOENT ${p}`)
      return [...names]
    },
    async readText(p) {
      const v = map.get(norm(p))
      if (v === undefined) throw new Error(`ENOENT ${p}`)
      return v
    },
  }
}

beforeEach(() => clearInstructionCache())

const base = { isTauriEnv: true as const, homeDir: null, now: () => 1000 }

describe("loadProjectInstructions", () => {
  it("returns empty when disabled", async () => {
    const r = await loadProjectInstructions({
      ...base,
      roots: ["/proj"],
      config: { enabled: false },
      fs: fakeFs({ "/proj/CLAUDE.md": "x" }),
    })
    expect(r).toEqual({ section: "", files: [], markdownAgentFiles: [], warnings: [] })
  })

  it("returns empty off-Tauri with no injected fs, and says why", async () => {
    const r = await loadProjectInstructions({
      roots: ["/proj"],
      isTauriEnv: false,
      isHeadlessEnv: false,
    })
    expect(r.section).toBe("")
    expect(r.warnings).toEqual([NO_INSTRUCTION_FS_WARNING])
    // With nowhere to look there is nothing to report.
    const idle = await loadProjectInstructions({
      roots: [],
      isTauriEnv: false,
      isHeadlessEnv: false,
    })
    expect(idle.warnings).toEqual([])
  })

  it("reads through an injected fs off-Tauri (the CLI's Node adapter)", async () => {
    const r = await loadProjectInstructions({
      roots: [],
      cwd: "/repo/pkg",
      isTauriEnv: false,
      isHeadlessEnv: false,
      homeDir: "/home",
      now: () => 1000,
      fs: fakeFs({
        "/home/.cognia/AGENTS.md": "global rules",
        "/repo/AGENTS.md": "repo rules",
        "/repo/pkg/AGENTS.md": "package rules",
      }),
    })
    expect(r.files.map((f) => f.content)).toEqual(["global rules", "repo rules", "package rules"])
    expect(r.warnings).toEqual([])
  })

  it("reads a headless Host's workspace through its root-confined reads", async () => {
    const files: Record<string, string> = {
      "AGENTS.md": "root rules",
      "sub/AGENTS.md": "sub rules",
      ".cognia/instructions/style.md": "style rules",
    }
    workspaceFsMock.statWorkspaceFile.mockImplementation(async (_root: string, rel: string) => ({
      exists: rel in files || rel === ".cognia/instructions",
    }))
    workspaceFsMock.listWorkspaceDir.mockImplementation(async (_root: string, rel?: string) =>
      rel === ".cognia/instructions" ? [{ relPath: ".cognia/instructions/style.md" }] : []
    )
    workspaceFsMock.readWorkspaceFile.mockImplementation(async (_root: string, rel: string) => {
      if (!(rel in files)) throw new Error(`ENOENT ${rel}`)
      return files[rel]!
    })
    const r = await loadProjectInstructions({
      roots: ["/srv/ws"],
      cwd: "/srv/ws/sub",
      isTauriEnv: false,
      isHeadlessEnv: true,
      homeDir: null,
      now: () => 1000,
    })
    expect(r.files.map((f) => f.label)).toEqual([
      "AGENTS.md",
      "sub/AGENTS.md",
      ".cognia/instructions/style.md",
    ])
    // Every read stays inside the root; nothing above it is probed.
    for (const [root] of workspaceFsMock.statWorkspaceFile.mock.calls) expect(root).toBe("/srv/ws")
    expect(workspaceFsMock.readWorkspaceFile).toHaveBeenCalledWith(
      "/srv/ws",
      "sub/AGENTS.md",
      524288
    )
  })

  it("loads, expands imports, and renders a section", async () => {
    const fs = fakeFs({
      "/proj/CLAUDE.md": "root rules @shared.md",
      "/proj/shared.md": "SHARED",
      "/proj/sub/AGENT.md": "sub rules",
    })
    const r = await loadProjectInstructions({
      ...base,
      cwd: "/proj/sub",
      roots: ["/proj"],
      config: { includeGlobal: false },
      fs,
    })
    expect(r.section).toContain("root rules SHARED")
    expect(r.section).toContain("sub rules")
    // shared.md was inlined, not emitted as its own block
    expect(r.section).not.toContain("## shared.md")
    expect(r.files.map((f) => f.label)).toEqual(["CLAUDE.md", "sub/AGENT.md"])
  })

  it("leaves the engine's own file to the engine and caches the two views apart", async () => {
    const fs = fakeFs({
      "/proj/CLAUDE.md": "root rules",
      "/proj/sub/AGENT.md": "sub rules",
    })
    const input = {
      ...base,
      cwd: "/proj/sub",
      roots: ["/proj"],
      config: { includeGlobal: false },
      fs,
    }
    const native = await loadProjectInstructions({ ...input, nativeFileName: "CLAUDE.md" })
    expect(native.files.map((f) => f.label)).toEqual(["sub/AGENT.md"])
    expect(native.section).not.toContain("root rules")
    const all = await loadProjectInstructions(input)
    expect(all.files.map((f) => f.label)).toEqual(["CLAUDE.md", "sub/AGENT.md"])
  })

  it("discovers .cognia/agents subagents when enabled", async () => {
    const fs = fakeFs({
      "/proj/.cognia/agents/reviewer.md": `---\ndescription: reviews\n---\nbody`,
    })
    const r = await loadProjectInstructions({
      ...base,
      cwd: "/proj",
      roots: ["/proj"],
      config: { includeGlobal: false },
      fs,
    })
    expect(r.markdownAgentFiles).toEqual([
      { id: "reviewer", content: `---\ndescription: reviews\n---\nbody` },
    ])
  })

  it("skips agent discovery when loadProjectAgents is false", async () => {
    const fs = fakeFs({ "/proj/.cognia/agents/reviewer.md": `---\ndescription: r\n---\nb` })
    const r = await loadProjectInstructions({
      ...base,
      cwd: "/proj",
      roots: ["/proj"],
      config: { includeGlobal: false, loadProjectAgents: false },
      fs,
    })
    expect(r.markdownAgentFiles).toEqual([])
  })

  it("warns on an unreadable discovered file", async () => {
    // exists() true but readText throws — simulate a race / permission error.
    const fs: InstructionFs = {
      async exists() {
        return true
      },
      async readDir() {
        throw new Error("nope")
      },
      async readText() {
        throw new Error("EACCES")
      },
    }
    const r = await loadProjectInstructions({
      ...base,
      cwd: "/proj",
      roots: ["/proj"],
      config: { includeGlobal: false },
      fs,
    })
    expect(r.warnings.some((w) => /could not read/.test(w))).toBe(true)
    expect(r.section).toBe("")
  })

  it("caches within the TTL and re-reads after it expires", async () => {
    let reads = 0
    const fs: InstructionFs = {
      async exists(p) {
        return p.endsWith("CLAUDE.md")
      },
      async readDir() {
        throw new Error("none")
      },
      async readText() {
        reads++
        return "rules"
      },
    }
    let t = 1000
    const input = {
      isTauriEnv: true as const,
      homeDir: null,
      cwd: "/proj",
      roots: ["/proj"],
      config: { includeGlobal: false, loadProjectAgents: false },
      fs,
      now: () => t,
    }
    await loadProjectInstructions(input)
    await loadProjectInstructions(input) // cached
    expect(reads).toBe(1)
    t += 5000 // past TTL
    await loadProjectInstructions(input)
    expect(reads).toBe(2)
  })

  it("uses an explicit global path verbatim", async () => {
    const fs = fakeFs({ "/custom/rules.md": "custom global" })
    const r = await loadProjectInstructions({
      isTauriEnv: true,
      homeDir: "/home",
      now: () => 1,
      roots: ["/proj"],
      config: { globalPath: "/custom/rules.md", loadProjectAgents: false },
      fs,
    })
    expect(r.files.map((f) => f.source)).toContain("global")
    expect(r.section).toContain("custom global")
  })

  it("loads no global when the home dir is unavailable", async () => {
    const fs = fakeFs({ "/proj/CLAUDE.md": "root" })
    const r = await loadProjectInstructions({
      isTauriEnv: true,
      homeDir: null,
      now: () => 1,
      cwd: "/proj",
      roots: ["/proj"],
      config: { loadProjectAgents: false }, // includeGlobal default true, but no home
      fs,
    })
    expect(r.files.map((f) => f.source)).toEqual(["project"])
  })

  it("falls back to empty home resolution when the tauri path API is absent", async () => {
    const fs = fakeFs({ "/proj/CLAUDE.md": "root" })
    // homeDir undefined → resolveHome attempts the @tauri-apps/api/path import,
    // which throws under jest → home resolves to undefined, discovery continues.
    const r = await loadProjectInstructions({
      isTauriEnv: true,
      now: () => 1,
      cwd: "/proj",
      roots: ["/proj"],
      config: { loadProjectAgents: false },
      fs,
    })
    expect(r.section).toContain("root")
  })

  it("builds a real fs adapter when none is injected (off-Tauri → empty)", async () => {
    const r = await loadProjectInstructions({
      isTauriEnv: true,
      homeDir: null,
      now: () => 1,
      cwd: "/proj",
      roots: ["/proj"],
      config: { includeGlobal: false, loadProjectAgents: false },
    })
    expect(r.section).toBe("")
  })

  it("scans the filename precedence list for the global file", async () => {
    // Only CLAUDE.md exists under home → resolveGlobalPath loops past AGENTS/AGENT.
    const fs = fakeFs({ "/home/.cognia/CLAUDE.md": "global via claude" })
    const r = await loadProjectInstructions({
      isTauriEnv: true,
      homeDir: "/home",
      now: () => 1,
      roots: [],
      config: { loadProjectAgents: false },
      fs,
    })
    expect(r.section).toContain("global via claude")
  })

  it("survives a global exists() that throws", async () => {
    const fs: InstructionFs = {
      async exists(p) {
        if (p.includes(".cognia")) throw new Error("EACCES")
        return false
      },
      async readDir() {
        throw new Error("none")
      },
      async readText() {
        return ""
      },
    }
    const r = await loadProjectInstructions({
      isTauriEnv: true,
      homeDir: "/home",
      now: () => 1,
      cwd: "/proj",
      roots: ["/proj"],
      config: { loadProjectAgents: false },
      fs,
    })
    expect(r.section).toBe("")
  })

  it("resolves a global file under the home dir", async () => {
    const fs = fakeFs({
      "/home/.cognia/AGENTS.md": "global rules",
      "/proj/CLAUDE.md": "root",
    })
    const r = await loadProjectInstructions({
      isTauriEnv: true,
      homeDir: "/home",
      now: () => 1,
      cwd: "/proj",
      roots: ["/proj"],
      config: { loadProjectAgents: false },
      fs,
    })
    expect(r.files.map((f) => f.source)).toEqual(["global", "project"])
    expect(r.section).toContain("global rules")
  })
})

describe("discoverProjectInstructionFiles", () => {
  it("lists the files a turn would load, in load order, without reading them", async () => {
    const fs = fakeFs({
      "/home/.cognia/AGENTS.md": "global",
      "/proj/CLAUDE.md": "root rules @shared.md",
      "/proj/shared.md": "SHARED",
      "/proj/sub/AGENT.md": "sub rules",
    })
    const readText = jest.spyOn(fs, "readText")
    const found = await discoverProjectInstructionFiles({
      isTauriEnv: true,
      homeDir: "/home",
      cwd: "/proj/sub",
      roots: ["/proj"],
      fs,
    })
    expect(found.map((file) => [file.source, file.absPath])).toEqual([
      ["global", "/home/.cognia/AGENTS.md"],
      ["project", "/proj/CLAUDE.md"],
      ["project", "/proj/sub/AGENT.md"],
    ])
    expect(readText).not.toHaveBeenCalled()
  })

  it("is empty when loading is off or there is no filesystem", async () => {
    const fs = fakeFs({ "/proj/CLAUDE.md": "x" })
    expect(
      await discoverProjectInstructionFiles({
        isTauriEnv: true,
        homeDir: null,
        roots: ["/proj"],
        config: { enabled: false },
        fs,
      })
    ).toEqual([])
    expect(
      await discoverProjectInstructionFiles({
        roots: ["/proj"],
        isTauriEnv: false,
        isHeadlessEnv: false,
      })
    ).toEqual([])
  })
})

describe("discoverProjectAgentFiles", () => {
  it("lists global then project agent files without reading them", async () => {
    const fs = fakeFs({
      "/home/.cognia/agents/global.md": "g",
      "/proj/.cognia/agents/reviewer.md": "r",
    })
    const readText = jest.spyOn(fs, "readText")
    const found = await discoverProjectAgentFiles({
      isTauriEnv: true,
      homeDir: "/home",
      roots: ["/proj"],
      fs,
    })
    expect(found.map((file) => file.absPath)).toEqual([
      "/home/.cognia/agents/global.md",
      "/proj/.cognia/agents/reviewer.md",
    ])
    expect(readText).not.toHaveBeenCalled()
  })

  it("is empty when project agents are off or there is no filesystem", async () => {
    const fs = fakeFs({ "/proj/.cognia/agents/reviewer.md": "r" })
    expect(
      await discoverProjectAgentFiles({
        isTauriEnv: true,
        homeDir: null,
        roots: ["/proj"],
        config: { loadProjectAgents: false },
        fs,
      })
    ).toEqual([])
    expect(
      await discoverProjectAgentFiles({ roots: ["/proj"], isTauriEnv: false, isHeadlessEnv: false })
    ).toEqual([])
  })
})
