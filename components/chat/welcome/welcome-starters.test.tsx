/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"

import type { ModuleWelcomeStarter, UiModuleManifest } from "@/lib/modules/manifest-types"
import {
  CODING_STARTERS,
  GENERAL_STARTERS,
  moduleWelcomeStarterCandidates,
  useWelcomeStarters,
  welcomeStarterSettingPaths,
} from "./welcome-starters"

// The global next-intl mock resolves keys against en.json, so titles read as
// the user sees them.
const starter = (overrides: Partial<ModuleWelcomeStarter> = {}): ModuleWelcomeStarter => ({
  id: "tool",
  icon: "Wrench",
  title: "artifacts.welcomeStarters.tool.title",
  prompt: "artifacts.welcomeStarters.tool.prompt",
  context: "any",
  order: 35,
  ...overrides,
})

const manifest = (id: string, welcomeStarters: ModuleWelcomeStarter[]): UiModuleManifest => ({
  id,
  welcomeStarters,
})

const keys = (workspace: boolean, settingsOff?: readonly string[], modules = NO_MODULES) =>
  renderHook(() => useWelcomeStarters(workspace, settingsOff, modules)).result.current.map(
    (entry) => entry.key
  )

const NO_MODULES: readonly UiModuleManifest[] = []

describe("useWelcomeStarters", () => {
  it("offers the coding set with a working directory and the general set without one", () => {
    expect(keys(true)).toEqual(CODING_STARTERS.map(({ id }) => id))
    expect(keys(false)).toEqual(GENERAL_STARTERS.map(({ id }) => id))
  })

  it("translates each starter's title and prompt", () => {
    const { result } = renderHook(() => useWelcomeStarters(true, undefined, NO_MODULES))
    expect(result.current[0]).toMatchObject({
      key: "explore",
      icon: CODING_STARTERS[0].icon,
      title: "Explore the project",
    })
    expect(result.current[0]?.prompt).toMatch(/top-level files/)
  })

  it("places a module's starter by its order in each context it fits, keyed by module", () => {
    const modules = [manifest("artifact", [starter()])]
    expect(keys(true, undefined, modules)).toEqual([
      "explore",
      "review",
      "draft",
      "artifact:tool",
      "tests",
    ])
    expect(keys(false, undefined, modules)).toEqual([
      "write",
      "organize",
      "research",
      "artifact:tool",
      "plan",
    ])
    const { result } = renderHook(() => useWelcomeStarters(false, undefined, modules))
    expect(result.current[3]).toMatchObject({
      title: "Build a small tool",
      prompt: expect.stringMatching(/Pomodoro/),
    })
  })

  it("lists modules in id order, each in manifest order, and keeps a context to its own row", () => {
    const modules = [
      manifest("zeta", [starter({ id: "last", order: 50 })]),
      manifest("alpha", [
        starter({ id: "first", order: 50 }),
        starter({ id: "split", order: 5, context: "workspace" }),
      ]),
    ]
    expect(keys(true, undefined, modules)).toEqual([
      "alpha:split",
      "explore",
      "review",
      "draft",
      "tests",
      "alpha:first",
      "zeta:last",
    ])
    expect(keys(false, undefined, modules)).not.toContain("alpha:split")
  })

  it("leaves out a starter while its setting reads off", () => {
    const modules = [manifest("artifact", [starter({ setting: "artifacts.agentAuthoring" })])]
    expect(keys(true, ["artifacts.agentAuthoring"], modules)).not.toContain("artifact:tool")
    expect(keys(true, [], modules)).toContain("artifact:tool")
  })

  it("reads the active modules by default: the artifacts starter sits fourth", () => {
    const { result } = renderHook(() => useWelcomeStarters(true))
    expect(result.current.map((entry) => entry.key).slice(0, 5)).toEqual([
      "explore",
      "review",
      "draft",
      "artifact:tool",
      "tests",
    ])
    const off = renderHook(() => useWelcomeStarters(true, ["artifacts.agentAuthoring"]))
    expect(off.result.current.map((entry) => entry.key)).not.toContain("artifact:tool")
  })
})

describe("moduleWelcomeStarterCandidates", () => {
  it("resolves the icon from the catalog and carries the setting", () => {
    const [candidate] = moduleWelcomeStarterCandidates([
      manifest("artifact", [starter({ setting: "artifacts.agentAuthoring" })]),
    ])
    expect(candidate).toMatchObject({
      context: "any",
      order: 35,
      builtIn: false,
      setting: "artifacts.agentAuthoring",
      value: { key: "artifact:tool", title: "artifacts.welcomeStarters.tool.title" },
    })
    expect(typeof candidate?.value.icon).toBe("object")
  })

  it("refuses an icon the catalog cannot draw, naming the manifest", () => {
    expect(() =>
      moduleWelcomeStarterCandidates([manifest("artifact", [starter({ icon: "NoSuchIcon" })])])
    ).toThrow(
      'components/artifact/module.ui.ts: welcome starter "tool" names icon "NoSuchIcon", which the Lucide catalog cannot draw'
    )
  })
})

describe("welcomeStarterSettingPaths", () => {
  it("lists each setting the starters depend on once, sorted", () => {
    expect(
      welcomeStarterSettingPaths([
        manifest("b", [starter({ setting: "zeta.on" }), starter({ id: "plain" })]),
        manifest("a", [
          starter({ setting: "artifacts.agentAuthoring" }),
          starter({ id: "again", setting: "zeta.on" }),
        ]),
      ])
    ).toEqual(["artifacts.agentAuthoring", "zeta.on"])
  })

  it("reads the active modules by default", () => {
    expect(welcomeStarterSettingPaths()).toContain("artifacts.agentAuthoring")
  })
})
