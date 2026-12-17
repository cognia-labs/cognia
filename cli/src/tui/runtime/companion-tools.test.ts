import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  companionCatalog,
  inspectCompanions,
  isCompanionTool,
  probeCompanionBinary,
  runCompanionInstall,
} from "./companion-tools"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"

it("admits only the curated tools and detects versions without trusting a plugin's command", async () => {
  const probe = jest.fn(async () => "gh version 2.45.1 (2026-01-01)")
  const deps = { exists: async () => true, executable: () => "/tools/gh", probe }
  expect(isCompanionTool("ast-grep")).toBe(false)
  for (const input of ["unknown", "./gh", "toString", "gh --version"])
    expect(await probeCompanionBinary(input, undefined, deps)).toBeUndefined()
  expect(probe).not.toHaveBeenCalled()
  expect(await probeCompanionBinary("gh", "2.46.0", deps)).toMatchObject({
    available: true,
    version: "2.45.1",
    satisfiesMin: false,
  })
  expect(await probeCompanionBinary("gh", "2.2.0", deps)).toMatchObject({ satisfiesMin: true })
  expect(
    await probeCompanionBinary("gh", "1.0.0", {
      ...deps,
      probe: async () => {
        throw Error()
      },
    })
  ).toMatchObject({ available: true, version: null, satisfiesMin: false })
  expect(
    await probeCompanionBinary("gh", undefined, { ...deps, exists: async () => false })
  ).toMatchObject({ available: false })
})

it("uses independent confirmed post-install actions and no automatic setup in inventory", async () => {
  const catalog = companionCatalog("darwin")
  expect(catalog.map((t) => t.name)).toEqual(["terminal-browser", "agent-browser", "gh"])
  expect(catalog.flatMap((t) => t.methods).every((m) => m.ownership === "user-managed")).toBe(true)
  expect(catalog[0].methods.map((m) => m.display)).toEqual([
    "brew install --cask terminal-browser",
    "curl -fsSL https://terminal-browser.sh/install | bash",
  ])
  expect(companionCatalog("win32")[0].methods).toHaveLength(0)
  const probe = jest.fn(async () => "terminal-browser v0.19.0")
  const rows = await inspectCompanions(
    {
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" },
      home: "/tmp/nonexistent-home",
      osHome: "/tmp/nonexistent-home",
      platform: "darwin",
      tty: true,
      env: { TERM_PROGRAM: "vscode" },
    },
    {
      exists: async (name) => name === "terminal-browser" || name === "brew",
      executable: () => "/tools/terminal-browser",
      probe,
    }
  )
  expect(probe).toHaveBeenCalledTimes(1)
  expect(rows[0].compatibility?.level).toBe("display")
  expect(rows[0].methods.map((m) => m.command)).toEqual(["brew"])
  expect(rows[1].methods).toEqual([])
})

it("reuses marketplace Skills for both browsers while reporting only actual setup destinations", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "companion-local-"))
  const home = path.join(root, "cli")
  const cwd = path.join(root, "project")
  const shared = path.join(root, "shared")
  const context = {
    config: { ...DEFAULT_RESOLVED_CONFIG, cwd, externalSkills: false },
    home,
    osHome: root,
    env: { AGENT_SKILLS_HOME: "shared" },
    tty: true,
    platform: "darwin" as const,
  }
  const inspect = () =>
    inspectCompanions(context, {
      exists: async () => true,
      executable: () => null,
    })
  async function install(dir: string, slug: string) {
    const target = path.join(dir, slug)
    await mkdir(target, { recursive: true })
    await writeFile(
      path.join(target, "SKILL.md"),
      "---\nname: " + slug + "\ndescription: Local browser\n---\nOpen a preview."
    )
    return target
  }
  try {
    const external = await install(shared, "terminal-browser")
    const local = path.join(home, "skills")
    const terminal = await install(local, "terminal-browser")
    const agent = await install(local, "agent-browser")
    const [first, second] = await inspect()
    expect(first).toMatchObject({ skill: "unimported", skillDir: terminal, conflicts: [external] })
    expect(second).toMatchObject({ skill: "unimported", skillDir: agent })
    const project = await install(path.join(cwd, ".cognia", "skills"), "terminal-browser")
    expect((await inspect())[0]).toMatchObject({
      skill: "shadowed",
      skillDir: terminal,
      skillInfo: { dir: project },
      conflicts: [external],
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("serializes installs of the same tool and frees the lock after failure", async () => {
  const method = companionCatalog()[1].methods[0]
  let release!: () => void
  const block = jest.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
  )
  const first = runCompanionInstall("agent-browser", method, {
    run: async () => {
      await block()
      return { ok: false, exitCode: 1, signal: null }
    },
  })
  await expect(runCompanionInstall("agent-browser", method, { run: jest.fn() })).rejects.toThrow(
    "busy"
  )
  release()
  expect((await first).ok).toBe(false)
  expect(
    (
      await runCompanionInstall("agent-browser", method, {
        run: async () => ({ ok: true, exitCode: 0, signal: null }),
      })
    ).ok
  ).toBe(true)
})
