import type { Skill, SkillResource } from "@cognia/agent-config-types"
import { materializeSkillResources, type SkillMaterializeFs } from "./materialize"

function makeSkill(overrides: Partial<Skill> = {}): Skill {
  return {
    id: "skill_1",
    slug: "pdf-helper",
    name: "PDF Helper",
    content: "Run scripts/extract.py",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function makeResource(overrides: Partial<SkillResource> = {}): SkillResource {
  return {
    id: "res_1",
    skillId: "skill_1",
    name: "extract.py",
    path: "scripts/extract.py",
    kind: "script",
    content: "#!/usr/bin/env python3\nprint('ok')\n",
    encoding: "utf-8",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function makeMemoryFs(existingPaths: string[] = []) {
  const dirs = new Set<string>(existingPaths)
  const files = new Map<string, Uint8Array>()
  const modes = new Map<string, number>()
  const fs: SkillMaterializeFs = {
    async exists(p) {
      return dirs.has(p) || files.has(p)
    },
    async mkdir(p) {
      dirs.add(p)
    },
    async writeFile(p, data) {
      files.set(p, data)
    },
    async chmod(p, mode) {
      modes.set(p, mode)
    },
  }
  return { fs, dirs, files, modes }
}

describe("materializeSkillResources", () => {
  it("reuses skill.nativeDirectory directly without copying when present on disk", async () => {
    const mem = makeMemoryFs(["/home/user/.claude/skills/pdf-helper"])
    const result = await materializeSkillResources(
      makeSkill({ nativeDirectory: "/home/user/.claude/skills/pdf-helper" }),
      [makeResource()],
      { fs: mem.fs, runtimeRoot: "/tmp/cognia-test" }
    )
    expect(result).toEqual({
      baseDir: "/home/user/.claude/skills/pdf-helper",
      reusedNativeDirectory: true,
      materializedPaths: ["scripts/extract.py"],
    })
    expect(mem.files.size).toBe(0)
  })

  it("materializes resources into a deterministic content-hashed dir with executable script permissions", async () => {
    const mem = makeMemoryFs()
    const resources = [
      makeResource({ path: "scripts/extract.py", kind: "script" }),
      makeResource({
        id: "res_2",
        path: "references/spec.md",
        kind: "reference",
        content: "# Spec",
      }),
      makeResource({
        id: "res_3",
        path: "../escape.sh",
        kind: "script",
        content: "evil",
      }),
    ]
    const first = await materializeSkillResources(makeSkill(), resources, {
      fs: mem.fs,
      runtimeRoot: "/tmp/cognia-test",
    })
    const second = await materializeSkillResources(makeSkill(), resources, {
      fs: mem.fs,
      runtimeRoot: "/tmp/cognia-test",
    })

    expect(first).toBeDefined()
    expect(first!.reusedNativeDirectory).toBe(false)
    expect(first!.baseDir).toBe(second!.baseDir)
    expect(first!.baseDir).toMatch(/^\/tmp\/cognia-test\/pdf-helper-[0-9a-f]{12}$/)
    expect(first!.materializedPaths).toEqual(["scripts/extract.py", "references/spec.md"])
    expect(mem.modes.get(`${first!.baseDir}/scripts/extract.py`)).toBe(0o555)
    expect(mem.modes.get(`${first!.baseDir}/references/spec.md`)).toBe(0o444)
    expect(mem.files.has(`${first!.baseDir}/../escape.sh`)).toBe(false)
  })

  it("returns undefined when there are no resources and no existing nativeDirectory", async () => {
    const mem = makeMemoryFs()
    const result = await materializeSkillResources(makeSkill(), [], {
      fs: mem.fs,
      runtimeRoot: "/tmp/cognia-test",
    })
    expect(result).toBeUndefined()
  })
})

it("resolves an existing host directory through the real Node adapter without writing", async () => {
  const skill = makeSkill({ nativeDirectory: __dirname })
  expect(await materializeSkillResources(skill, [])).toEqual({
    baseDir: __dirname,
    reusedNativeDirectory: true,
    materializedPaths: [],
  })
})
