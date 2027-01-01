import JSZip from "jszip"
import {
  nameFromFilename,
  parseSkillMarkdown,
  pluginSkillBodyReachable,
  pluginSkillMayHaveResources,
  resolvePluginSkillResources,
  resolveSkillMarkdown,
  serializeSkill,
  skillFilename,
} from "./markdown-io"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isHeadlessHost, isTauri } from "@/lib/platform/detect"
import { readTextFile } from "@tauri-apps/plugin-fs"
import type { PluginSkillDef } from "@cognia/plugin-contract/types/plugin/plugin-skill"

jest.mock("@/lib/platform/detect", () => ({
  isTauri: jest.fn(() => false),
  isHeadlessHost: jest.fn(() => false),
  isCliHost: jest.fn(() => false),
}))
jest.mock("@tauri-apps/plugin-fs", () => ({ readTextFile: jest.fn() }))

describe("serializeSkill", () => {
  it("produces frontmatter with name and content body", () => {
    const md = serializeSkill({
      name: "Cite sources",
      description: "Every claim cites a source.",
      content: "When stating a fact, name the source.",
    })
    expect(md).toMatch(/^---\n/)
    expect(md).toContain("name: cite-sources")
    expect(md).toContain("description: Every claim cites a source.")
    expect(md).toContain("When stating a fact, name the source.")
  })

  it("emits standard space-delimited allowed-tools and Cognia metadata", () => {
    const md = serializeSkill({
      name: "Researcher",
      content: "...",
      allowedTools: ["WebSearch", "Read"],
      tags: ["accuracy", "style"],
    })
    expect(md).toContain("allowed-tools: WebSearch Read")
    expect(md).toContain('cognia.tags: \'["accuracy","style"]\'')
  })

  it("skips empty arrays", () => {
    const md = serializeSkill({
      name: "Plain",
      content: "body",
      allowedTools: [],
      tags: [],
    })
    expect(md).not.toContain("allowed-tools")
    expect(md).not.toContain("tags")
  })
})

describe("parseSkillMarkdown", () => {
  it("roundtrips through serializeSkill", () => {
    const original = {
      name: "Step-by-step reasoning",
      description: "Show numbered reasoning before the answer.",
      content: "Walk through your reasoning as a numbered list.",
      allowedTools: ["Read"],
      tags: ["reasoning"],
    }
    const md = serializeSkill(original)
    const { draft, warnings } = parseSkillMarkdown(md)
    expect(warnings).toEqual([])
    expect(draft.name).toBe(original.name)
    expect(draft.description).toBe(original.description)
    expect(draft.allowedTools).toEqual(original.allowedTools)
    expect(draft.tags).toEqual(original.tags)
    expect(draft.content.trim()).toBe(original.content.trim())
  })

  it("accepts comma-separated lists for allowed-tools and tags", () => {
    const md = `---
name: Comma-list
allowed-tools: WebSearch, Read
tags: a, b, c
---

body content
`
    const { draft } = parseSkillMarkdown(md)
    expect(draft.allowedTools).toEqual(["WebSearch", "Read"])
    expect(draft.tags).toEqual(["a", "b", "c"])
  })

  it("preserves unknown extensions and standard metadata across a roundtrip", () => {
    const md = `---
name: portable-skill
description: Portable.
compatibility: Requires git.
allowed-tools: Read Write
metadata:
  cognia.display-name: 可移植技能
  custom: value
disable-model-invocation: true
future-field:
  nested: true
---

body
`
    const first = parseSkillMarkdown(md).draft
    expect(first).toMatchObject({
      name: "可移植技能",
      slug: "portable-skill",
      compatibility: "Requires git.",
      allowedTools: ["Read", "Write"],
      invocationPolicy: "explicit",
      metadata: { "cognia.display-name": "可移植技能", custom: "value" },
      frontmatterExtensions: { "future-field": { nested: true } },
    })
    expect(parseSkillMarkdown(serializeSkill(first)).draft).toMatchObject(first)
  })

  it("falls back to fallbackName when frontmatter has no name", () => {
    const md = "no frontmatter at all, just a body"
    const { draft, warnings } = parseSkillMarkdown(md, {
      fallbackName: "from-filename",
    })
    expect(draft.name).toBe("from-filename")
    expect(warnings.length).toBeGreaterThan(0)
    expect(draft.content).toBe("no frontmatter at all, just a body")
  })

  it("throws when there is no name and no fallback", () => {
    expect(() => parseSkillMarkdown("body only")).toThrow(/missing a name/i)
  })

  it("throws when content body is empty", () => {
    const md = `---
name: Empty
---

`
    expect(() => parseSkillMarkdown(md)).toThrow(/no content body/i)
  })
})

describe("filename helpers", () => {
  it("converts skill names to kebab-case .md filenames", () => {
    expect(skillFilename("Cite Sources")).toBe("cite-sources.md")
    expect(skillFilename("Step / by / step")).toBe("step-by-step.md")
    expect(skillFilename("  edge??!! case  ")).toBe("edge-case.md")
  })

  it("recovers a name from a filename", () => {
    expect(nameFromFilename("cite-sources.md")).toBe("cite sources")
    expect(nameFromFilename("step_by_step.markdown")).toBe("step by step")
  })
})

describe("resolveSkillMarkdown (M4)", () => {
  const mIsTauri = isTauri as jest.Mock

  beforeEach(() => {
    mIsTauri.mockReturnValue(false)
    jest.mocked(isHeadlessHost).mockReturnValue(false)
    jest.mocked(readTextFile).mockReset()
  })

  it("returns the inline body verbatim for inline source", async () => {
    const def: PluginSkillDef = {
      id: "code-review",
      name: "Code Review",
      description: "Review code.",
      source: {
        kind: "inline",
        markdown: "# Code Review\n\nDo it carefully.",
      },
    }
    const body = await resolveSkillMarkdown(def)
    expect(body).toBe("# Code Review\n\nDo it carefully.")
  })

  it("binds plugin-root tokens in inline skill bodies", async () => {
    const def: PluginSkillDef = {
      id: "plugin-script",
      name: "Plugin Script",
      description: "Run a bundled script.",
      source: {
        kind: "inline",
        markdown: "Run `${CLAUDE_PLUGIN_ROOT}/scripts/check.ts`.",
      },
      runtimePluginRoot: "/plugins/acme",
    }

    await expect(resolveSkillMarkdown(def)).resolves.toBe("Run `/plugins/acme/scripts/check.ts`.")
  })

  it("returns undefined for anthropic-managed source", async () => {
    const def: PluginSkillDef = {
      id: "managed",
      name: "Managed",
      description: "Anthropic managed.",
      source: {
        kind: "anthropic-managed",
        containerSkillId: "container-1",
        version: "1.0.0",
      },
    }
    const body = await resolveSkillMarkdown(def)
    expect(body).toBeUndefined()
  })

  it("drops local-folder in browser mode and warns instead of polluting the prompt", async () => {
    const def: PluginSkillDef = {
      id: "local-test",
      name: "Local Test",
      description: "Local folder skill.",
      source: { kind: "local-folder", path: "/tmp/skills/local-test" },
    }
    mIsTauri.mockReturnValue(false)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const body = await resolveSkillMarkdown(def)
    expect(body).toBeUndefined()
    expect(warn).toHaveBeenCalled()
    expect((warn.mock.calls[0]?.[0] as string).includes("local-test")).toBe(true)
    expect(readTextFile).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("drops the skill with a warning when the local-folder read fails in Tauri", async () => {
    const def: PluginSkillDef = {
      id: "broken",
      name: "Broken",
      description: "Local folder skill that fails to read.",
      source: { kind: "local-folder", path: "/no/such/path" },
    }
    mIsTauri.mockReturnValue(true)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    jest.mocked(readTextFile).mockRejectedValueOnce(new Error("fixture read refused"))
    const body = await resolveSkillMarkdown(def)
    expect(body).toBeUndefined()
    expect(readTextFile).toHaveBeenCalledWith("/no/such/path/SKILL.md")
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("fixture read refused"))
    warn.mockRestore()
  })

  it("reads a Tauri skill and binds its root without loading the transport barrel", async () => {
    mIsTauri.mockReturnValue(true)
    jest.mocked(readTextFile).mockResolvedValueOnce("Run ${CLAUDE_PLUGIN_ROOT}/scripts/check.ts")
    await expect(
      resolveSkillMarkdown({
        id: "local",
        name: "Local",
        description: "Fixture",
        runtimePluginRoot: "/plugins/local",
        source: { kind: "local-folder", path: "/plugins/local/" },
      })
    ).resolves.toBe("Run /plugins/local/scripts/check.ts")
    expect(readTextFile).toHaveBeenCalledWith("/plugins/local/SKILL.md")
  })

  it("reads a plugin's skill from a headless Host's own disk", async () => {
    jest.mocked(isHeadlessHost).mockReturnValue(true)
    const root = await mkdtemp(join(tmpdir(), "cognia-plugin-skill-"))
    try {
      await mkdir(join(root, "skills"))
      await writeFile(join(root, "skills", "SKILL.md"), "Run ${CLAUDE_PLUGIN_ROOT}/check.sh")
      await expect(
        resolveSkillMarkdown({
          id: "on-host",
          name: "On host",
          description: "Fixture",
          runtimePluginRoot: root,
          source: { kind: "local-bundle", path: join(root, "skills") },
        })
      ).resolves.toBe(`Run ${root}/check.sh`)
      expect(readTextFile).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("treats local-bundle the same as local-folder for body purposes", async () => {
    const def: PluginSkillDef = {
      id: "bundle",
      name: "Bundle",
      description: "Resource-bearing bundle.",
      source: { kind: "local-bundle", path: "/tmp/skills/bundle" },
    }
    mIsTauri.mockReturnValue(false)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const body = await resolveSkillMarkdown(def)
    expect(body).toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("drops archive sources in browser mode and warns", async () => {
    const def: PluginSkillDef = {
      id: "zipped",
      name: "Zipped",
      description: "Archive bundle.",
      source: { kind: "archive", path: "/tmp/skills/zipped.zip" },
    }
    mIsTauri.mockReturnValue(false)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const body = await resolveSkillMarkdown(def)
    expect(body).toBeUndefined()
    expect(warn).toHaveBeenCalled()
    expect((warn.mock.calls[0]?.[0] as string).includes("zipped")).toBe(true)
    warn.mockRestore()
  })

  it("dynamic-imports the bundle loader for archive sources in Tauri (and warns on failure)", async () => {
    const def: PluginSkillDef = {
      id: "zipped",
      name: "Zipped",
      description: "Archive bundle.",
      source: { kind: "archive", path: "/no/such/archive.zip" },
    }
    mIsTauri.mockReturnValue(true)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    // In jsdom the `@tauri-apps/plugin-fs` lazy import inside the loader
    // throws, which the resolver catches and reports via console.warn.
    const body = await resolveSkillMarkdown(def)
    expect(body).toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe("a plugin skill's own files", () => {
  const SKILL_MD = "---\nname: guide\ndescription: d\n---\nRead references/guide.md"
  const def = (source: PluginSkillDef["source"]): PluginSkillDef => ({
    id: "plug:guide",
    name: "Guide",
    description: "d",
    source,
  })
  let root: string

  beforeEach(async () => {
    jest.mocked(isTauri).mockReturnValue(false)
    jest.mocked(isHeadlessHost).mockReturnValue(true)
    root = await mkdtemp(join(tmpdir(), "cognia-plugin-files-"))
  })
  afterEach(async () => {
    jest.mocked(isHeadlessHost).mockReturnValue(false)
    await rm(root, { recursive: true, force: true })
  })

  const expected = [
    expect.objectContaining({
      skillId: "plug:guide",
      path: "references/guide.md",
      content: "GUIDE",
      kind: "reference",
    }),
    expect.objectContaining({ path: "scripts/run.sh", content: "echo", kind: "script" }),
  ]

  it.each(["local-folder", "local-bundle"] as const)("reads them from a %s", async (kind) => {
    await mkdir(join(root, "references"))
    await mkdir(join(root, "scripts"))
    await writeFile(join(root, "SKILL.md"), SKILL_MD)
    await writeFile(join(root, "references", "guide.md"), "GUIDE")
    await writeFile(join(root, "scripts", "run.sh"), "echo")
    const skill = def({ kind, path: `${root}/` })
    expect(pluginSkillMayHaveResources(skill)).toBe(true)
    await expect(resolvePluginSkillResources(skill)).resolves.toEqual(expected)
  })

  it("reads them from an archive", async () => {
    const zip = new JSZip()
    zip.file("guide/SKILL.md", SKILL_MD)
    zip.file("guide/scripts/run.sh", "echo")
    zip.file("guide/references/guide.md", "GUIDE")
    const path = join(root, "guide.zip")
    await writeFile(path, await zip.generateAsync({ type: "uint8array" }))
    await expect(resolvePluginSkillResources(def({ kind: "archive", path }))).resolves.toEqual(
      expected
    )
  })

  it("fails instead of claiming there are none when the package is gone", async () => {
    await expect(
      resolvePluginSkillResources(def({ kind: "local-folder", path: join(root, "missing") }))
    ).rejects.toThrow()
  })

  it("has none for an inline or an Anthropic-hosted skill", async () => {
    const inline = def({ kind: "inline", markdown: "body" })
    const hosted = def({ kind: "anthropic-managed", containerSkillId: "skill_01" })
    for (const skill of [inline, hosted]) {
      expect(pluginSkillMayHaveResources(skill)).toBe(false)
      await expect(resolvePluginSkillResources(skill)).resolves.toEqual([])
    }
    expect(pluginSkillBodyReachable(inline)).toBe(true)
    expect(pluginSkillBodyReachable(def({ kind: "inline", markdown: "  " }))).toBe(false)
    expect(pluginSkillBodyReachable(hosted)).toBe(false)
  })

  it("knows a browser cannot reach a plugin's disk", () => {
    jest.mocked(isHeadlessHost).mockReturnValue(false)
    expect(pluginSkillBodyReachable(def({ kind: "local-folder", path: root }))).toBe(false)
    expect(pluginSkillMayHaveResources(def({ kind: "archive", path: root }))).toBe(false)
  })
})

describe("parseSkillMarkdown — frontmatter warnings", () => {
  it("warns on unknown frontmatter keys", () => {
    const { warnings } = parseSkillMarkdown("---\nname: A\nfoo: bar\nbaz: qux\n---\nBody.")
    const joined = warnings.join("\n")
    expect(joined).toMatch(/"foo"/)
    expect(joined).toMatch(/"baz"/)
  })

  it("flags Claude Code dynamic-trigger keys (priority, promptSignals, etc.) as known-but-unmodelled", () => {
    const { warnings } = parseSkillMarkdown(
      "---\nname: A\npriority: 10\npromptSignals:\n  phrases: [x]\n---\nBody."
    )
    const joined = warnings.join("\n")
    expect(joined).toMatch(/priority/)
    expect(joined).toMatch(/promptSignals/)
    expect(joined).toMatch(/dynamic-activation/i)
  })

  it("does not warn for known keys including the allowedTools camelCase alias", () => {
    const { warnings } = parseSkillMarkdown(
      "---\nname: A\nallowedTools: [Read]\nversion: '1.0'\nauthor: Jane\nlicense: MIT\n---\nBody."
    )
    expect(warnings).toEqual([])
  })

  it("parses and round-trips context: fork and agent frontmatter without warnings (Q9)", () => {
    const { draft, warnings } = parseSkillMarkdown(
      "---\nname: deep-audit\ncontext: fork\nagent: Explore\nallowed-tools: [Read, Grep]\n---\nAudit the codebase."
    )
    expect(warnings).toEqual([])
    expect(draft.context).toBe("fork")
    expect(draft.agent).toBe("Explore")
    const serialized = serializeSkill({
      name: draft.name,
      slug: draft.slug,
      content: draft.content,
      context: draft.context,
      agent: draft.agent,
      allowedTools: draft.allowedTools,
    })
    const reparsed = parseSkillMarkdown(serialized)
    expect(reparsed.draft.context).toBe("fork")
    expect(reparsed.draft.agent).toBe("Explore")
  })
})
