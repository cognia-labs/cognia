import type { Skill, SkillResource } from "@cognia/agent-config-types"
import {
  createSkillLoadContext,
  builtInCatalogResources,
  hasLoadableResources,
  loadSkillForSession,
  loadSkillResourceForSession,
  markSkillDelivered,
  registerSkillLoadContext,
  releaseSkillLoadContext,
} from "./runtime-loader"
import { getCatalogSkill, loadBuiltInSkillContent } from "./built-in-catalog"
import { createResource } from "@/lib/db/skill-resources"
import { createSkill, getSkill } from "@/lib/db/skills"
import { createDbTestFixture } from "@/lib/db/test-fixture"

const skill: Skill = {
  id: "skill_allowed",
  slug: "allowed",
  name: "Allowed",
  description: "Allowed skill",
  content: "Follow the allowed instructions.",
  createdAt: 1,
  updatedAt: 1,
}
const resources: SkillResource[] = [
  {
    id: "inline",
    skillId: skill.id,
    kind: "reference",
    name: "inline.txt",
    path: "references/inline.txt",
    content: "inline body",
    encoding: "utf-8",
    inline: true,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "large",
    skillId: skill.id,
    kind: "reference",
    name: "large.txt",
    path: "references/large.txt",
    content: "abcdef",
    encoding: "utf-8",
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "binary",
    skillId: skill.id,
    kind: "asset",
    name: "image.png",
    path: "assets/image.png",
    content: "iVBORw==",
    encoding: "base64",
    mimeType: "image/png",
    size: 4,
    createdAt: 1,
    updatedAt: 1,
  },
]

describe("session-scoped skill runtime loader", () => {
  const getSkill = jest.fn(async (id: string) => (id === skill.id ? skill : undefined))
  const listResources = jest.fn(async () => resources)
  const recordUsage = jest.fn(async () => undefined)

  beforeEach(() => {
    jest.clearAllMocks()
    releaseSkillLoadContext("session")
    createSkillLoadContext({
      sessionId: "session",
      allowedSkillIds: [skill.id],
      getSkill,
      listResources,
      recordUsage,
    })
  })

  it("loads only catalog-scoped skills, includes a manifest and inline text, and counts once", async () => {
    const loaded = await loadSkillForSession("session", skill.id)
    expect(loaded).toMatchObject({
      ok: true,
      skill: { id: skill.id },
      content: expect.stringContaining("inline body"),
      resources: expect.any(Array),
    })
    await loadSkillForSession("session", skill.id)
    expect(recordUsage).toHaveBeenCalledTimes(1)
    await expect(loadSkillForSession("session", "skill_guessed")).resolves.toMatchObject({
      ok: false,
      code: "out_of_scope",
    })
  })

  it("keeps a successful load usable when best-effort usage persistence fails", async () => {
    const failingUsage = jest.fn(async () => {
      throw new Error("database unavailable")
    })
    createSkillLoadContext({
      sessionId: "session",
      allowedSkillIds: [skill.id],
      getSkill,
      listResources,
      recordUsage: failingUsage,
    })

    await expect(loadSkillForSession("session", skill.id)).resolves.toMatchObject({ ok: true })
    await expect(loadSkillForSession("session", skill.id)).resolves.toMatchObject({ ok: true })
    expect(failingUsage).toHaveBeenCalledTimes(1)
  })

  it("counts no use for a skill the prompt carries, one it cannot read, or one it refuses", async () => {
    createSkillLoadContext({
      sessionId: "session",
      allowedSkillIds: ["in-prompt", "missing", "off"],
      deliveredSkillIds: ["in-prompt"],
      getSkill: async (id) =>
        id === "missing"
          ? undefined
          : { ...skill, id, ...(id === "off" ? { status: "disabled" as const } : {}) },
      listResources,
      recordUsage,
    })
    await expect(loadSkillForSession("session", "in-prompt")).resolves.toMatchObject({ ok: true })
    await expect(loadSkillForSession("session", "missing")).resolves.toMatchObject({
      ok: false,
      code: "not_found",
    })
    await expect(loadSkillForSession("session", "off")).resolves.toMatchObject({
      ok: false,
      code: "out_of_scope",
    })
    await loadSkillResourceForSession("session", "in-prompt", "references/large.txt")
    expect(recordUsage).not.toHaveBeenCalled()
  })

  it("leaves a forked skill to be counted once its run has its body", async () => {
    createSkillLoadContext({
      sessionId: "session",
      allowedSkillIds: [skill.id],
      getSkill: async () => ({ ...skill, context: "fork" }),
      listResources,
      recordUsage,
    })
    await expect(loadSkillForSession("session", skill.id)).resolves.toMatchObject({ ok: true })
    expect(recordUsage).not.toHaveBeenCalled()
    await markSkillDelivered("session", skill.id)
    await markSkillDelivered("session", skill.id)
    await markSkillDelivered("another session", skill.id)
    expect(recordUsage.mock.calls).toEqual([[[skill.id]]])
  })

  it("delivers the instructions and says so when the bundled files cannot be read", async () => {
    createSkillLoadContext({
      sessionId: "session",
      allowedSkillIds: [skill.id],
      getSkill,
      listResources: async () => {
        throw new Error("archive is damaged")
      },
      recordUsage,
    })
    await expect(loadSkillForSession("session", skill.id)).resolves.toMatchObject({
      ok: true,
      resources: [],
      content: expect.stringMatching(
        /Follow the allowed instructions\.[\s\S]*cannot be read: archive is damaged/
      ),
    })
    await expect(
      loadSkillResourceForSession("session", skill.id, "references/large.txt")
    ).resolves.toEqual({ ok: false, code: "unreadable", error: "archive is damaged" })
  })

  it("knows which files only the resource loader can open", () => {
    expect(hasLoadableResources([resources[0]!])).toBe(false)
    expect(hasLoadableResources([resources[1]!])).toBe(true)
    expect(hasLoadableResources([{ ...resources[2]!, inline: true }])).toBe(true)
  })

  it("pages UTF-8 resources and never returns base64 bytes to the model", async () => {
    await expect(
      loadSkillResourceForSession("session", skill.id, "references/large.txt", 2, 3)
    ).resolves.toMatchObject({ content: "cde", nextOffset: 5 })
    await expect(
      loadSkillResourceForSession("session", skill.id, "assets/image.png")
    ).resolves.toMatchObject({ binary: true, mimeType: "image/png", size: 4 })
  })

  it("keeps UTF-8 code points intact across byte-page boundaries", async () => {
    createSkillLoadContext({
      sessionId: "session",
      allowedSkillIds: [skill.id],
      getSkill,
      listResources: async () => [
        {
          ...resources[1],
          path: "references/unicode.txt",
          content: "你a",
          size: 4,
        },
      ],
      recordUsage,
    })
    const first = await loadSkillResourceForSession(
      "session",
      skill.id,
      "references/unicode.txt",
      0,
      2
    )
    expect(first).toMatchObject({ content: "你", nextOffset: 3 })
    await expect(
      loadSkillResourceForSession("session", skill.id, "references\\unicode.txt", 3, 1)
    ).resolves.toMatchObject({ content: "a", nextOffset: undefined })
  })

  it("rejects traversal and released contexts", async () => {
    await expect(
      loadSkillResourceForSession("session", skill.id, "../secret.txt")
    ).resolves.toMatchObject({ ok: false, code: "invalid_path" })
    releaseSkillLoadContext("session")
    await expect(loadSkillForSession("session", skill.id)).resolves.toMatchObject({
      ok: false,
      code: "missing_context",
    })
  })

  it("normalizes built-in aliases inside a scoped context", async () => {
    const diagram = getCatalogSkill("diagram-design")!
    const diagramBody = await loadBuiltInSkillContent(diagram.id)
    const diagramSkill: Skill = {
      id: "skill_builtin_diagram_design",
      slug: "diagram-design",
      canonicalId: "builtin:diagram-design",
      name: diagram.name,
      description: diagram.description,
      content: diagramBody,
      createdAt: 1,
      updatedAt: 1,
    }
    createSkillLoadContext({
      sessionId: "aliases",
      allowedSkillIds: [diagramSkill.canonicalId!],
      getSkill: async (id) => (id === diagramSkill.id ? diagramSkill : undefined),
      listResources: async () => [],
      recordUsage,
    })

    await expect(loadSkillForSession("aliases", "diagram-design")).resolves.toMatchObject({
      ok: true,
      skill: { id: diagramSkill.id },
    })
    releaseSkillLoadContext("aliases")
  })

  it("rejects missing and stale attempt identity for an attempt-scoped context", async () => {
    createSkillLoadContext({
      sessionId: "attempt-session",
      turnId: "turn-1",
      attemptId: "attempt-2",
      allowedSkillIds: [skill.id],
      getSkill,
      listResources,
      recordUsage,
    })

    await expect(loadSkillForSession("attempt-session", skill.id)).resolves.toMatchObject({
      ok: false,
      code: "stale_context",
    })
    await expect(
      loadSkillForSession(
        { sessionId: "attempt-session", turnId: "turn-1", attemptId: "attempt-1" },
        skill.id
      )
    ).resolves.toMatchObject({ ok: false, code: "stale_context" })
    await expect(
      loadSkillForSession(
        { sessionId: "attempt-session", turnId: "turn-1", attemptId: "attempt-2" },
        skill.id
      )
    ).resolves.toMatchObject({ ok: true })
    releaseSkillLoadContext("attempt-session")
  })

  it("loads a disabled Skill only when the request scope explicitly authorizes it", async () => {
    const disabled = { ...skill, status: "disabled" as const }
    createSkillLoadContext({
      sessionId: "request-scope",
      allowedSkillIds: [disabled.id],
      getSkill: async () => disabled,
      listResources,
      recordUsage,
    })
    await expect(loadSkillForSession("request-scope", disabled.id)).resolves.toMatchObject({
      ok: false,
      code: "out_of_scope",
    })
    createSkillLoadContext({
      sessionId: "request-scope",
      allowedSkillIds: [disabled.id],
      allowDisabledSkillIds: [disabled.id],
      getSkill: async () => disabled,
      listResources,
      recordUsage,
    })
    await expect(loadSkillForSession("request-scope", disabled.id)).resolves.toMatchObject({
      ok: true,
    })
    releaseSkillLoadContext("request-scope")
  })

  it("loads the curated diagram skill progressively, including paged references", async () => {
    const diagram = getCatalogSkill("diagram-design")!
    const diagramBody = await loadBuiltInSkillContent(diagram.id)
    const diagramSkill: Skill = {
      id: "skill_builtin_diagram_design",
      slug: "diagram-design",
      name: diagram.name,
      description: diagram.description,
      content: diagramBody,
      createdAt: 1,
      updatedAt: 1,
    }
    const diagramResources: SkillResource[] = await builtInCatalogResources(diagramSkill.id)
    createSkillLoadContext({
      sessionId: "diagram-session",
      allowedSkillIds: [diagramSkill.id],
      getSkill: async () => diagramSkill,
      listResources: async () => diagramResources,
      recordUsage,
    })

    const loaded = await loadSkillForSession("diagram-session", diagramSkill.id)
    expect(loaded).toMatchObject({ ok: true, skill: { id: diagramSkill.id } })
    // Renamed when the skill gained its Mermaid route: the HTML document is now
    // one of two contracts, not "the" output contract.
    expect(loaded.ok && loaded.content).toContain("The HTML + SVG contract")
    expect(loaded.ok && loaded.resources).toHaveLength(
      (await builtInCatalogResources(diagramSkill.id)).length
    )
    expect(loaded.ok && loaded.content).not.toContain("# Architecture\n\n**Best for:**")

    const page = await loadSkillResourceForSession(
      "diagram-session",
      diagramSkill.id,
      "references/type-architecture.md",
      0,
      64
    )
    expect(page).toMatchObject({ ok: true, binary: false, nextOffset: expect.any(Number) })
    expect(page.ok && page.content).toContain("# Architecture")
    releaseSkillLoadContext("diagram-session")
  })

  it("keeps compliance-only catalog resources out of model-readable runtime scope", async () => {
    const paths = (await builtInCatalogResources("builtin:diagram-design")).map(
      (resource) => resource.path
    )
    expect(paths).toContain("references/type-architecture.md")
    expect(paths).not.toContain("references/THIRD_PARTY_LICENSES.md")
    expect(paths).not.toContain("references/UPSTREAM_LICENSE.txt")
  })

  it("filters compliance roles from seeded rows before manifests, inline text, or payload reads", async () => {
    const diagram = getCatalogSkill("diagram-design")!
    const diagramBody = await loadBuiltInSkillContent(diagram.id)
    const diagramSkill: Skill = {
      id: "skill_builtin_diagram_design",
      slug: "diagram-design",
      canonicalId: diagram.canonicalId,
      name: diagram.name,
      content: diagramBody,
      status: "enabled",
      createdAt: 1,
      updatedAt: 1,
    }
    const storedRows: SkillResource[] = [
      {
        id: "runtime-ref",
        skillId: diagramSkill.id,
        kind: "reference",
        name: "type-architecture.md",
        path: "references/type-architecture.md",
        content: "runtime guidance",
        encoding: "utf-8",
        inline: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "license",
        skillId: diagramSkill.id,
        kind: "reference",
        name: "THIRD_PARTY_LICENSES.md",
        path: "references/THIRD_PARTY_LICENSES.md",
        content: "license text must stay out of the model",
        encoding: "utf-8",
        inline: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    createSkillLoadContext({
      sessionId: "seeded-diagram",
      allowedSkillIds: [diagramSkill.id],
      getSkill: async () => diagramSkill,
      listResources: async () => storedRows,
      recordUsage,
    })

    const loaded = await loadSkillForSession("seeded-diagram", diagramSkill.id)
    expect(loaded).toMatchObject({
      ok: true,
      resources: [{ path: "references/type-architecture.md" }],
    })
    expect(loaded.ok && loaded.content).toContain("runtime guidance")
    expect(loaded.ok && loaded.content).not.toContain("license text")
    await expect(
      loadSkillResourceForSession(
        "seeded-diagram",
        diagramSkill.id,
        "references/THIRD_PARTY_LICENSES.md"
      )
    ).resolves.toMatchObject({ ok: false, code: "not_found" })
    releaseSkillLoadContext("seeded-diagram")
  })
})

describe("registerSkillLoadContext with in-memory resources (ADR-0237)", () => {
  const overlay: Skill = {
    id: "harness:snap-1:csv-report",
    slug: "csv-report",
    name: "csv-report",
    description: "Probe-only skill",
    content: "Run `scripts/summarize.py`.",
    status: "enabled",
    createdAt: 1,
    updatedAt: 1,
  }
  const overlayResources: SkillResource[] = [
    {
      id: "harness:snap-1:csv-report:r0",
      skillId: overlay.id,
      kind: "script",
      name: "summarize.py",
      path: "scripts/summarize.py",
      content: "print('hi')",
      encoding: "utf-8",
      inline: false,
      createdAt: 1,
      updatedAt: 1,
    },
  ]

  afterEach(() => releaseSkillLoadContext("probe-session"))

  it("serves a probe skill's resources without touching the library, by id or slug", async () => {
    registerSkillLoadContext("probe-session", {
      skills: [overlay],
      resourcesBySkillId: new Map([[overlay.id, overlayResources]]),
    })
    await expect(
      loadSkillResourceForSession("probe-session", "csv-report", "scripts/summarize.py")
    ).resolves.toMatchObject({ ok: true, content: "print('hi')" })
    await expect(
      loadSkillResourceForSession("probe-session", overlay.id, "scripts/summarize.py")
    ).resolves.toMatchObject({ ok: true })
    await expect(loadSkillForSession("probe-session", "csv-report")).resolves.toMatchObject({
      ok: true,
      resources: [{ path: "scripts/summarize.py" }],
    })
  })

  it("lazily materializes bundled scripts and appends baseDir only when allowScriptMaterialization is enabled (Q10)", async () => {
    const materializeSkill = jest.fn(async () => ({
      baseDir: "/tmp/cognia-skills/csv-report-abc123",
      reusedNative: false,
      writtenFiles: ["scripts/summarize.py"],
    }))
    createSkillLoadContext({
      sessionId: "mat-disabled",
      allowedSkillIds: [overlay.id],
      allowScriptMaterialization: false,
      getSkill: async () => overlay,
      listResources: async () => overlayResources,
      materializeSkill,
    })
    const noMat = await loadSkillForSession("mat-disabled", overlay.id)
    expect(noMat.ok && noMat.baseDir).toBeUndefined()
    expect(noMat.ok && noMat.content).not.toContain("Base directory for scripts")
    expect(materializeSkill).not.toHaveBeenCalled()
    releaseSkillLoadContext("mat-disabled")

    createSkillLoadContext({
      sessionId: "mat-enabled",
      allowedSkillIds: [overlay.id],
      allowScriptMaterialization: true,
      getSkill: async () => overlay,
      listResources: async () => overlayResources,
      materializeSkill,
    })
    const withMat = await loadSkillForSession("mat-enabled", overlay.id)
    expect(materializeSkill).toHaveBeenCalledTimes(1)
    expect(withMat).toMatchObject({
      ok: true,
      baseDir: "/tmp/cognia-skills/csv-report-abc123",
      content: expect.stringContaining(
        "Base directory for scripts and bundled files: /tmp/cognia-skills/csv-report-abc123"
      ),
    })
    releaseSkillLoadContext("mat-enabled")
  })
})

describe("one skill, whatever name the model uses for it", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(dbFixture.initialize)
  beforeEach(dbFixture.restore)
  afterEach(() => releaseSkillLoadContext("canonical"))
  afterAll(dbFixture.dispose)

  it("loads the same files and counts one use by row id, slug and canonical id", async () => {
    const row = await createSkill({
      name: "Release notes",
      content: "Draft the notes.",
      canonicalId: "team:release-notes",
    })
    await createResource({
      skillId: row.id,
      kind: "reference",
      name: "style.md",
      path: "references/style.md",
      content: "STYLE",
    })
    registerSkillLoadContext("canonical", { skills: [row], turnId: "t1" })
    const scope = { sessionId: "canonical", turnId: "t1" }
    const names = [row.slug!, row.id, "team:release-notes"]
    expect(new Set(names).size).toBe(3)
    const loaded = []
    for (const name of names) loaded.push(await loadSkillForSession(scope, name))
    expect(loaded[0]).toMatchObject({ ok: true, resources: [{ path: "references/style.md" }] })
    expect(loaded[1]).toEqual(loaded[0])
    expect(loaded[2]).toEqual(loaded[0])
    for (const name of names) {
      await expect(
        loadSkillResourceForSession(scope, name, "references/style.md")
      ).resolves.toMatchObject({ ok: true, content: "STYLE" })
    }
    expect((await getSkill(row.id))?.usageCount).toBe(1)
  })

  it("never lets one skill's slug shadow another skill's id", async () => {
    registerSkillLoadContext("canonical", {
      skills: [
        { ...skill, id: "first", slug: "second", content: "FIRST" },
        { ...skill, id: "second", slug: "shared", content: "SECOND" },
        { ...skill, id: "third", slug: "shared", content: "THIRD" },
      ],
    })
    const body = async (name: string) => {
      const loaded = await loadSkillForSession("canonical", name)
      return loaded.ok && loaded.skill.content
    }
    await expect(body("second")).resolves.toBe("SECOND")
    await expect(body("shared")).resolves.toBe("SECOND")
    await expect(body("third")).resolves.toBe("THIRD")
  })

  it("opens a body only when the skill is loaded", async () => {
    const readContent = jest.fn(async (): Promise<string | undefined> => "READ LATE")
    const { content: _content, ...row } = skill
    registerSkillLoadContext("canonical", { skills: [{ ...row, readContent }] })
    expect(readContent).not.toHaveBeenCalled()
    await expect(loadSkillForSession("canonical", skill.id)).resolves.toMatchObject({
      ok: true,
      content: expect.stringContaining("READ LATE"),
    })
    readContent.mockResolvedValue(undefined)
    await expect(loadSkillForSession("canonical", skill.id)).resolves.toMatchObject({
      ok: false,
      code: "not_found",
    })
  })
})
