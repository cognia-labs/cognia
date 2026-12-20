/** @jest-environment node */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { nodePtyAvailable } from "./node-pty-harness"
import { runConversation, type ConversationSession } from "./conversation-driver"

async function command(session: ConversationSession, text: string) {
  await session.type(text)
  await session.waitFor((screen) =>
    screen.split("\n").some((row) => row.includes(text) && row.includes("█"))
  )
  await session.press("enter")
}

const terminal = nodePtyAvailable() ? describe : describe.skip
terminal("offline extension commands", () => {
  jest.setTimeout(150_000)

  it("refreshes an actual Git review and restores hidden whitespace edits", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-diff-"))
    const name = "example.ts"
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull },
      })
    try {
      git("init", "-q", "--", cwd)
      fs.writeFileSync(path.join(cwd, name), "const alpha = 1\n")
      git("add", "--", name)
      fs.writeFileSync(path.join(cwd, name), "const alpha=1\n")
      const result = await runConversation(
        {
          cwd,
          scenario: { config: { locale: "en", externalSkills: false } },
          geometry: { columns: 138, rows: 34 },
          env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, NO_COLOR: "1" },
        },
        async (session) => {
          await command(session, "/diff")
          await session.waitForText("Git diff")
          await session.waitForText("alpha=1")
          await session.raw("w")
          await session.waitForText("Ignoring whitespace")
          await session.waitForNoText("alpha=1")
          await session.waitForText("alpha = 1")
          await session.raw("w")
          await session.waitForText("alpha=1")
          await session.press("escape")
          await session.waitForNoText("Git diff")
        }
      )
      expect(result.record.prompts).toEqual([])
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it.each([
    {
      locale: "en" as const,
      columns: 100,
      rows: 30,
      tools: "[Tools]",
      skills: "[Skills]",
      registry: "Bundled registry",
      panel: "Companion tools",
      source: "Add a GitHub marketplace source",
      custom: "Another repository…",
      field: "Repository (owner/repo",
    },
    {
      locale: "zh-CN" as const,
      columns: 55,
      rows: 21,
      tools: "[伴生工具]",
      skills: "[技能]",
      registry: "内置目录",
      panel: "伴生工具",
      source: "添加 GitHub 插件市场源",
      custom: "其他仓库…",
      field: "仓库（owner/repo",
    },
  ])(
    "keeps hub focus and routes tools, empty plugin sources and skills at $columns columns ($locale)",
    async ({ locale, columns, rows, tools, skills, registry, panel, source, custom, field }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-extensions-"))
      const home = path.join(root, "cli")
      const guard = path.join(root, "offline.cjs")
      const network = path.join(root, "network-called")
      fs.writeFileSync(
        guard,
        `
      const block = () => {
        require("node:fs").writeFileSync(${JSON.stringify(network)}, "blocked")
        throw new Error("Unexpected network call from offline extensions")
      }
      // Ink's Yoga runtime fetches its embedded WASM from a local data URI.
      const originalFetch = globalThis.fetch
      globalThis.fetch = (url, init) => String(url).startsWith("data:") ? originalFetch(url, init) : block()
      require("node:http").request = require("node:https").request = block
    `
      )
      try {
        const result = await runConversation(
          {
            home,
            env: {
              HOME: root,
              USERPROFILE: root,
              AGENT_SKILLS_HOME: path.join(root, "agent-skills"),
              PATH: root,
              NODE_OPTIONS: `--require="${guard}"`,
            },
            geometry: { columns, rows },
            scenario: { config: { locale, externalSkills: false } },
          },
          async (session) => {
            await command(session, "/extensions")
            await session.waitForText(tools, { timeoutMs: 4500 })
            await session.press("tab")
            await session.waitForText(skills, { timeoutMs: 4500 })
            await session.press("enter")
            await session.waitForText(registry, { timeoutMs: 4500 })
            await session.waitForText("AI Elements")
            await session.press("escape")
            await session.waitForText(skills, { timeoutMs: 4500 })
            await session.press("escape")
            await session.waitForNoText(skills)
            await command(session, "/extensions tools")
            await session.waitForText(panel, { timeoutMs: 4500 })
            await session.waitForText("terminal-browser", { timeoutMs: 4500 })
            await session.press("escape")
            await session.waitForNoText("terminal-browser")
            await command(session, "/extensions plugins")
            await session.waitForText(source, { timeoutMs: 5500 })
            // Next to the recommended catalog, any other repository (A16): its
            // row opens the source form, which takes a pasted repository.
            await session.waitForText(custom)
            await session.press("down")
            await session.press("enter")
            await session.waitForText(field, { timeoutMs: 4500 })
            await session.raw("\u001b[200~acme/plugins\u001b[201~")
            await session.waitForText("acme/plugins")
            await session.press("escape")
            await session.waitForNoText(field)
            await session.waitForNoText(source)
            await command(session, "/skill marketplace")
            await session.waitForText(registry, { timeoutMs: 4500 })
            await session.type("find-skills")
            await session.waitForText("❯ find-skills")
            await session.waitForNoText("AI Elements")
            await session.press("escape")
            await session.waitForText("AI Elements")
            await session.press("escape")
            await session.waitForNoText(registry)
            await session.type("returned")
          }
        )
        expect(result.record.prompts).toEqual([])
        expect(result.modesAtExit.altScreen).toBe(false)
        expect(fs.existsSync(network)).toBe(false)
        expect(fs.existsSync(path.join(home, "skills"))).toBe(false)
        expect(fs.existsSync(path.join(home, ".cognia", "plugin-marketplace-sources.json"))).toBe(
          false
        )
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    }
  )
})
