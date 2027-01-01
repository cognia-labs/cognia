import { readTextFile } from "@tauri-apps/plugin-fs"
import { isTauri } from "@/lib/platform/detect"
import { __resetSkillsForTesting, registerSkill } from "@/lib/plugin/registries/skill-registry"
import type { PluginSkillDef } from "@cognia/plugin-contract/types/plugin/plugin-skill"
import { resolvePluginSkills } from "./character-skills"

jest.mock("@/lib/platform/detect", () => ({
  isTauri: jest.fn(() => false),
  isHeadlessHost: jest.fn(() => false),
  isCliHost: jest.fn(() => false),
}))
jest.mock("@tauri-apps/plugin-fs", () => ({ readTextFile: jest.fn() }))

function register(id: string, overrides: Partial<PluginSkillDef> = {}): void {
  registerSkill(
    id,
    {
      id,
      name: `Plugin ${id}`,
      description: `desc ${id}`,
      source: { kind: "inline", markdown: `  body of ${id}  ` },
      ...overrides,
    },
    { pluginId: "plug" }
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  __resetSkillsForTesting()
  jest.mocked(isTauri).mockReturnValue(false)
})

describe("resolvePluginSkills", () => {
  it("describes the skills a plugin contributes and reads a body only when asked", async () => {
    register("p:inline", { allowedTools: ["Read"] })
    const { usable, managed, unreachable } = resolvePluginSkills(["p:inline", "p:inline", "gone"])
    expect(managed).toEqual([])
    expect(unreachable).toEqual([])
    expect(usable).toHaveLength(1)
    expect(usable[0]).toMatchObject({
      id: "p:inline",
      name: "Plugin p:inline",
      description: "desc p:inline",
      allowedTools: ["Read"],
      mayHaveResources: false,
    })
    expect(usable[0]).not.toHaveProperty("content")
    await expect(usable[0]!.readContent()).resolves.toBe("body of p:inline")
  })

  it("lists a folder skill without opening its files", async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    jest.mocked(readTextFile).mockResolvedValue("FOLDER BODY")
    register("p:folder", { source: { kind: "local-folder", path: "/plugins/p/skills/f" } })
    const [skill] = resolvePluginSkills(["p:folder"]).usable
    expect(readTextFile).not.toHaveBeenCalled()
    expect(skill).toMatchObject({ mayHaveResources: true, nativeDirectory: "/plugins/p/skills/f" })
    await expect(skill!.readContent()).resolves.toBe("FOLDER BODY")
  })

  it("offers an explicit-only skill only to a run that chose it", () => {
    register("p:explicit", { invocationPolicy: "explicit" })
    expect(resolvePluginSkills(["p:explicit"]).usable).toEqual([])
    expect(
      resolvePluginSkills(["p:explicit"], (id) => id === "p:explicit").usable.map(({ id }) => id)
    ).toEqual(["p:explicit"])
  })

  it("says which skills exist but cannot be used here", () => {
    register("p:hosted", { source: { kind: "anthropic-managed", containerSkillId: "skill_01" } })
    register("p:elsewhere", { source: { kind: "archive", path: "/plugins/p/skill.zip" } })
    expect(resolvePluginSkills(["p:hosted", "p:elsewhere"])).toEqual({
      usable: [],
      managed: [{ id: "p:hosted", name: "Plugin p:hosted" }],
      unreachable: [{ id: "p:elsewhere", name: "Plugin p:elsewhere" }],
    })
  })
})
