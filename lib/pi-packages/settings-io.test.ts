import { WorkspaceFileConflictError } from "@/lib/files/workspace-fs"
import { sha256String } from "@/lib/utils/hash"
import { applyPiMutationToList, setPiPackageAutoload } from "./mutate"
import {
  extractPiPackages,
  projectSettingsPath,
  readProjectPiPackages,
  readUserPiPackages,
  updateProjectPiPackages,
  updateUserPiPackages,
  type PiPackagesChange,
  type PiSettingsIoDeps,
} from "./settings-io"
import type { PiPackageSource } from "./types"

function deps(overrides: Partial<PiSettingsIoDeps> = {}): PiSettingsIoDeps {
  return {
    readAgentConfig: jest.fn(async () => ({
      exists: true,
      parsed: {} as unknown,
      raw: "{}",
    })),
    writeAgentConfig: jest.fn(async () => ({ path: "/s.json" })),
    readTextFile: jest.fn(async () => "{}"),
    writeProjectSettings: jest.fn(async () => {}),
    exists: jest.fn(async () => true),
    ...overrides,
  }
}

describe("extractPiPackages", () => {
  it("accepts both the string and object entry forms", () => {
    const { packages } = extractPiPackages({
      packages: ["npm:a", { source: "npm:b", autoload: false, skills: [] }],
    })
    expect(packages).toEqual(["npm:a", { source: "npm:b", autoload: false, skills: [] }])
  })

  /** The allowlist: nothing outside `packages` may reach a caller. */
  it("returns only packages, never any other settings key", () => {
    const result = extractPiPackages({
      packages: ["npm:a"],
      defaultProvider: "openai-codex",
      customProviderApiKey: "sk-secret",
    })
    expect(result.packages).toEqual(["npm:a"])
    expect(JSON.stringify(result)).not.toContain("sk-secret")
    expect(JSON.stringify(result)).not.toContain("openai-codex")
  })

  it("keeps only the six fields Pi declares, and says what it dropped", () => {
    const { packages, warnings } = extractPiPackages({
      packages: [{ source: "npm:a", autoload: false, themes: ["x"], madeUpField: 1 }],
    })
    expect(packages[0]).toEqual({ source: "npm:a", autoload: false, themes: ["x"] })
    expect(warnings.join(" ")).toContain("madeUpField")
  })

  it("skips entries that are neither string nor { source } object", () => {
    const { packages, warnings } = extractPiPackages({ packages: [42, { nope: true }, "npm:ok"] })
    expect(packages).toEqual(["npm:ok"])
    expect(warnings).toHaveLength(2)
  })

  it("ignores a non-array packages value", () => {
    const { packages, warnings } = extractPiPackages({ packages: "npm:a" })
    expect(packages).toEqual([])
    expect(warnings.join(" ")).toContain("not an array")
  })

  it("is empty for a settings object with no packages key", () => {
    expect(extractPiPackages({ theme: "ocean" })).toEqual({ packages: [], warnings: [] })
  })

  it("is empty for a non-object", () => {
    expect(extractPiPackages(null).packages).toEqual([])
    expect(extractPiPackages(["a"]).packages).toEqual([])
  })

  it("drops a filter array containing non-strings rather than trusting it", () => {
    const { packages } = extractPiPackages({ packages: [{ source: "npm:a", skills: [1, 2] }] })
    expect(packages[0]).toEqual({ source: "npm:a" })
  })
})

describe("readUserPiPackages", () => {
  it("reads the packages array", async () => {
    const result = await readUserPiPackages(
      deps({
        readAgentConfig: jest.fn(async () => ({
          exists: true,
          parsed: { packages: ["npm:a"], theme: "ocean" },
          raw: "",
        })),
      })
    )
    expect(result.packages).toEqual(["npm:a"])
    expect(result.missing).toBe(false)
    expect(result.unparseable).toBe(false)
  })

  it("reports a missing settings file rather than throwing", async () => {
    const result = await readUserPiPackages(
      deps({
        readAgentConfig: jest.fn(async () => ({
          exists: false,
          parsed: null,
          raw: "",
        })),
      })
    )
    expect(result.missing).toBe(true)
    expect(result.packages).toEqual([])
  })

  it("flags an unparseable file so callers refuse to write", async () => {
    const result = await readUserPiPackages(
      deps({
        readAgentConfig: jest.fn(async () => ({
          exists: true,
          parsed: null,
          raw: "{",
          parseError: "bad json",
        })),
      })
    )
    expect(result.unparseable).toBe(true)
  })

  it("turns an IPC failure into a warning, not an exception", async () => {
    const result = await readUserPiPackages(
      deps({
        readAgentConfig: jest.fn(async () => {
          throw new Error("agent directory missing: /x (agent not installed?)")
        }),
      })
    )
    expect(result.missing).toBe(true)
    expect(result.warnings.join(" ")).toContain("agent not installed")
  })
})

describe("readProjectPiPackages", () => {
  it("reads <cwd>/.pi/settings.json", async () => {
    const readTextFile = jest.fn(async () => JSON.stringify({ packages: ["npm:p"] }))
    const result = await readProjectPiPackages("/repo", deps({ readTextFile }))
    expect(readTextFile).toHaveBeenCalledWith("/repo/.pi/settings.json")
    expect(result.packages).toEqual(["npm:p"])
  })

  it("is missing when the file is absent", async () => {
    const result = await readProjectPiPackages(
      "/repo",
      deps({ exists: jest.fn(async () => false) })
    )
    expect(result.missing).toBe(true)
  })

  it("flags unparseable JSON", async () => {
    const result = await readProjectPiPackages(
      "/repo",
      deps({ readTextFile: jest.fn(async () => "{ not json") })
    )
    expect(result.unparseable).toBe(true)
  })
})

const add = (spec: string) => (packages: readonly PiPackageSource[]) => [...packages, spec]

describe.each(["user", "project"] as const)("%s package edits", (scope) => {
  function settings(parsed: unknown) {
    const raw = JSON.stringify(parsed)
    const io = deps({
      readAgentConfig: async () => ({ exists: true, parsed, raw }),
      readTextFile: async () => raw,
    })
    const update = (change: PiPackagesChange) =>
      scope === "user"
        ? updateUserPiPackages(change, io)
        : updateProjectPiPackages("/repo", change, io)
    return { io, update, raw }
  }

  it("preserves fields on untouched, re-pinned and toggled packages", async () => {
    const first = { source: "npm:a", customField: { keep: true } }
    const second = { source: "npm:b@1", themes: ["dark"], channel: "nightly" }
    const third = { source: "npm:c", autoload: false, customField: "retain" }
    const { io, update, raw } = settings({ theme: "ocean", packages: [first, second, third] })
    await update((packages) => {
      const pinned = applyPiMutationToList(packages, { kind: "install", spec: "npm:b@2", scope })
      return setPiPackageAutoload(pinned, "npm:c", true)
    })
    const expected = {
      theme: "ocean",
      packages: [
        first,
        { ...second, source: "npm:b@2" },
        { source: "npm:c", customField: "retain" },
      ],
    }
    if (scope === "user") {
      expect(io.writeAgentConfig).toHaveBeenCalledWith("pi", expected, raw)
    } else {
      expect(io.writeProjectSettings).toHaveBeenCalledWith(
        "/repo",
        `${JSON.stringify(expected, null, 2)}\n`,
        { expectedSha256: await sha256String(raw) }
      )
    }
  })

  it.each([
    { invalid: "array root", parsed: [] },
    { invalid: "null root", parsed: null },
    { invalid: "string list", parsed: { packages: "npm:a" } },
    { invalid: "null list", parsed: { packages: null } },
    { invalid: "missing source", parsed: { packages: ["npm:a", { path: "other" }] } },
    { invalid: "filter", parsed: { packages: [{ source: "npm:a", skills: [1] }] } },
    { invalid: "autoload", parsed: { packages: [{ source: "npm:a", autoload: "false" }] } },
  ])("leaves incompatible settings intact ($invalid)", async ({ parsed }) => {
    const { io, update } = settings(parsed)
    const change = jest.fn(add("npm:b"))
    await expect(update(change)).rejects.toThrow(/refusing to overwrite/)
    expect(change).not.toHaveBeenCalled()
    expect(io.writeAgentConfig).not.toHaveBeenCalled()
    expect(io.writeProjectSettings).not.toHaveBeenCalled()
  })
})

describe("updateUserPiPackages", () => {
  it("changes only packages, over exactly the content it read", async () => {
    const writeAgentConfig = jest.fn(async () => ({ path: "/s.json" }))
    const parsed = {
      packages: ["npm:old"],
      theme: "ocean",
      compaction: { keepRecentTokens: 24000 },
    }
    const raw = JSON.stringify(parsed)
    const readAgentConfig = jest.fn(async () => ({ exists: true, parsed: parsed as unknown, raw }))
    await updateUserPiPackages(add("npm:new"), deps({ writeAgentConfig, readAgentConfig }))
    expect(readAgentConfig).toHaveBeenCalledTimes(1)
    expect(writeAgentConfig).toHaveBeenCalledWith(
      "pi",
      { ...parsed, packages: ["npm:old", "npm:new"] },
      raw
    )
  })

  it("writes nothing when the read fails, even if a second read would succeed", async () => {
    const writeAgentConfig = jest.fn(async () => ({ path: "/s.json" }))
    const readAgentConfig = jest
      .fn()
      .mockRejectedValueOnce(new Error("bridge busy"))
      .mockResolvedValue({ exists: true, parsed: { packages: ["npm:keep"] }, raw: "x" })
    await expect(
      updateUserPiPackages(add("npm:new"), deps({ writeAgentConfig, readAgentConfig }))
    ).rejects.toThrow("bridge busy")
    expect(writeAgentConfig).not.toHaveBeenCalled()
  })

  /** Serializing over a file that merely failed to parse would wipe every preference. */
  it("refuses to write over an existing but unparseable file", async () => {
    const writeAgentConfig = jest.fn(async () => ({ path: "/s.json" }))
    const readAgentConfig = jest.fn(async () => ({
      exists: true,
      parsed: null,
      parseError: "bad",
      raw: "{",
    }))
    await expect(
      updateUserPiPackages(add("npm:new"), deps({ writeAgentConfig, readAgentConfig }))
    ).rejects.toThrow(/refusing to overwrite/)
    expect(writeAgentConfig).not.toHaveBeenCalled()
  })

  it("creates the file only while it is still absent", async () => {
    const writeAgentConfig = jest.fn(async () => ({ path: "/s.json" }))
    const readAgentConfig = jest.fn(async () => ({ exists: false, parsed: null, raw: "" }))
    await updateUserPiPackages(add("npm:new"), deps({ writeAgentConfig, readAgentConfig }))
    expect(writeAgentConfig).toHaveBeenCalledWith("pi", { packages: ["npm:new"] }, undefined, {
      expectAbsent: true,
    })
  })

  it("writes nothing when the change refuses", async () => {
    const writeAgentConfig = jest.fn(async () => ({ path: "/s.json" }))
    await expect(
      updateUserPiPackages(() => {
        throw new Error("not declared")
      }, deps({ writeAgentConfig }))
    ).rejects.toThrow("not declared")
    expect(writeAgentConfig).not.toHaveBeenCalled()
  })
})

describe("updateProjectPiPackages", () => {
  it("preserves other keys, writes pretty JSON, conditional on the text it read", async () => {
    const writeProjectSettings = jest.fn(async () => {})
    const text = JSON.stringify({ packages: ["npm:a"], compaction: { keepRecentTokens: 24000 } })
    await updateProjectPiPackages(
      "/repo",
      add("npm:p"),
      deps({ writeProjectSettings, readTextFile: jest.fn(async () => text) })
    )
    const [cwd, contents, precondition] = writeProjectSettings.mock.calls[0] as unknown as [
      string,
      string,
      unknown,
    ]
    expect(cwd).toBe("/repo")
    expect(JSON.parse(contents)).toEqual({
      compaction: { keepRecentTokens: 24000 },
      packages: ["npm:a", "npm:p"],
    })
    expect(contents.endsWith("\n")).toBe(true)
    expect(precondition).toEqual({ expectedSha256: await sha256String(text) })
  })

  it("reports a file changed since the read instead of overwriting it", async () => {
    const writeProjectSettings = jest.fn(async () => {
      throw new WorkspaceFileConflictError("other")
    })
    await expect(
      updateProjectPiPackages("/repo", add("npm:p"), deps({ writeProjectSettings }))
    ).rejects.toBeInstanceOf(WorkspaceFileConflictError)
  })

  it("does not take a failed existence check for a missing file", async () => {
    const writeProjectSettings = jest.fn(async () => {})
    const exists = jest.fn(async () => {
      throw new Error("denied")
    })
    await expect(
      updateProjectPiPackages("/repo", add("npm:p"), deps({ writeProjectSettings, exists }))
    ).rejects.toThrow("denied")
    expect(writeProjectSettings).not.toHaveBeenCalled()
  })

  it("refuses to overwrite an unparseable project file", async () => {
    await expect(
      updateProjectPiPackages(
        "/repo",
        add("npm:p"),
        deps({ readTextFile: jest.fn(async () => "{ broken") })
      )
    ).rejects.toThrow(/refusing to overwrite/)
  })

  it("creates the file only while the project still has none", async () => {
    const writeProjectSettings = jest.fn(async () => {})
    await updateProjectPiPackages(
      "/repo",
      add("npm:p"),
      deps({ writeProjectSettings, exists: jest.fn(async () => false) })
    )
    expect(writeProjectSettings).toHaveBeenCalledWith(
      "/repo",
      `${JSON.stringify({ packages: ["npm:p"] }, null, 2)}\n`,
      { expectAbsent: true }
    )
  })
})

describe("projectSettingsPath", () => {
  it("is always <cwd>/.pi/settings.json", () => {
    expect(projectSettingsPath("/repo")).toBe("/repo/.pi/settings.json")
    expect(projectSettingsPath("/repo/")).toBe("/repo/.pi/settings.json")
  })
})
