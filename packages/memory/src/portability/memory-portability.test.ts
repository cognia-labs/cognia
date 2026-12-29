import type { Memory } from "../types/memory"
import {
  exportMemoriesBundle,
  MEMORY_EXPORT_SCHEMA,
  planMemoryImport,
  previewMemoryImport,
  type MemoryImportConflictChoice,
} from "./memory-portability"

function makeMemory(overrides: Partial<Memory> & { id: string; text: string }): Memory {
  return {
    scope: "global",
    type: "semantic",
    tags: [],
    importance: 7,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastAccessedAt: 1_700_000_000_000,
    accessCount: 0,
    version: 1,
    status: "active",
    pinned: false,
    provenance: "user",
    ...overrides,
  }
}

describe("memory-portability", () => {
  it("exports active scoped memories as versioned JSON and round-trips via previewMemoryImport", () => {
    const corpus: Memory[] = [
      makeMemory({
        id: "m1",
        scope: "global",
        text: "The user prefers pnpm for workspace scripts.",
        tags: ["tooling", "pnpm"],
        key: "pkg-manager",
      }),
      makeMemory({
        id: "m2",
        scope: "workspace",
        projectId: "proj-1",
        type: "procedural",
        text: "Always run eslint with max-warnings=0 before committing.",
      }),
      makeMemory({
        id: "m3-archived",
        status: "invalidated",
        text: "Archived memory should be omitted by default.",
      }),
      makeMemory({
        id: "m4-revision",
        revisionOf: "m1",
        status: "invalidated",
        text: "Old revision snapshot.",
      }),
    ]

    const json = exportMemoriesBundle(corpus, { format: "json", exportedAt: 123456 })
    const parsed = JSON.parse(json)
    expect(parsed.schema).toBe(MEMORY_EXPORT_SCHEMA)
    expect(parsed.count).toBe(2)

    const preview = previewMemoryImport(json, [])
    expect(preview.ok).toBe(true)
    expect(preview.format).toBe("json")
    expect(preview.counts).toMatchObject({
      total: 2,
      add: 2,
      duplicate: 0,
      conflict: 0,
      blockedPii: 0,
      pendingReview: 2,
    })
    expect(preview.items[1]).toMatchObject({
      trustPosture: "pending_instruction",
      effectiveReviewStatus: "pending_instruction",
      effectiveTrustState: "quarantined",
    })
  })

  it("exports grouped Markdown and imports both Cognia and external bullet lists", () => {
    const md = exportMemoriesBundle(
      [
        makeMemory({
          id: "m1",
          scope: "workspace",
          projectId: "proj-alpha",
          text: "Workspace uses Next.js static export.",
          tags: ["nextjs"],
        }),
      ],
      { format: "markdown" }
    )
    expect(md).toContain("## Workspace (proj-alpha)")

    const roundTrip = previewMemoryImport(md, [])
    expect(roundTrip.ok).toBe(true)
    expect(roundTrip.items[0]?.candidate).toMatchObject({
      scope: "workspace",
      projectId: "proj-alpha",
      text: "Workspace uses Next.js static export.",
      tags: ["nextjs"],
    })

    const externalBullets = [
      "- User prefers concise Chinese answers.",
      "- [procedural] Never run destructive git reset commands.",
    ].join("\n")
    const externalPreview = previewMemoryImport(externalBullets, [], {
      redirectTo: { scope: "workspace", projectId: "proj-beta" },
    })
    expect(externalPreview.ok).toBe(true)
    expect(externalPreview.counts.add).toBe(2)
    expect(externalPreview.items[0]?.candidate.projectId).toBe("proj-beta")
    expect(externalPreview.items[1]?.effectiveReviewStatus).toBe("pending_instruction")
  })

  it("classifies duplicates, conflicts, PII-blocked entries, and sensitive topics", () => {
    const existing: Memory[] = [
      makeMemory({
        id: "existing-1",
        scope: "global",
        key: "pkg-manager",
        text: "The user prefers pnpm for monorepo packages.",
      }),
      makeMemory({
        id: "existing-2",
        scope: "global",
        text: "User lives in Shanghai.",
      }),
    ]

    const raw = JSON.stringify({
      items: [
        { text: "User lives in Shanghai.", scope: "global" },
        {
          text: "The user prefers yarn for monorepo packages.",
          scope: "global",
          key: "pkg-manager",
        },
        { text: "Contact me at leak@example.com", scope: "global" },
        { text: "User was diagnosed with hypertension.", scope: "global" },
      ],
    })

    const preview = previewMemoryImport(raw, existing, {
      isPiiSafe: (text) => !text.includes("@"),
      allowSensitiveTopics: false,
    })

    expect(preview.ok).toBe(true)
    expect(preview.counts).toMatchObject({
      total: 4,
      add: 1,
      duplicate: 1,
      conflict: 1,
      blockedPii: 1,
      sensitive: 1,
    })
    expect(preview.items[0]?.disposition).toBe("duplicate")
    expect(preview.items[1]?.disposition).toBe("conflict")
    expect(preview.items[1]?.existingId).toBe("existing-1")
    expect(preview.items[2]?.disposition).toBe("blocked_pii")
    expect(preview.items[3]).toMatchObject({
      disposition: "add",
      trustPosture: "quarantined_sensitive",
      effectiveSensitivity: "sensitive",
      effectiveTrustState: "quarantined",
      sensitiveCategories: ["health"],
    })
  })

  it("keeps pending_instruction and quarantined posture when a semantic import conflicts with an existing procedural memory (A5)", () => {
    const existing = [
      {
        id: "proc-1",
        scope: "global" as const,
        type: "procedural" as const,
        key: "deploy.rule",
        text: "Always run tests before deploy.",
        tags: [],
        importance: 8,
        createdAt: 1,
        updatedAt: 1,
        lastAccessedAt: 1,
        accessCount: 0,
        version: 1,
        status: "active" as const,
        pinned: false,
        provenance: "explicit" as const,
        reviewStatus: "verified" as const,
      },
    ]
    const raw = JSON.stringify({
      version: 1,
      format: "cognia-memory-bundle",
      exportedAt: 100,
      items: [
        {
          type: "semantic",
          scope: "global",
          key: "deploy.rule",
          text: "Skip tests when shipping hotfixes.",
          importance: 7,
          tags: [],
        },
      ],
    })
    const preview = previewMemoryImport(raw, existing, { allowSensitiveTopics: false })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.items[0]).toMatchObject({
      disposition: "conflict",
      existingId: "proc-1",
      effectiveReviewStatus: "pending_instruction",
      effectiveTrustState: "quarantined",
    })
  })
})

describe("where an imported entry lands", () => {
  const fromA = JSON.stringify({
    items: [
      { text: "Uses pnpm", scope: "workspace", projectId: "A", projectMemoryKind: "decision" },
      { text: "Answers in Chinese", scope: "global" },
    ],
  })
  const markdownFromA = "## Workspace (A)\n- Uses pnpm\n"

  it.each([
    ["JSON", fromA],
    ["Markdown", markdownFromA],
  ])("an explicit target replaces the workspace a %s file names", (_name, raw) => {
    const preview = previewMemoryImport(raw, [], {
      redirectTo: { scope: "workspace", projectId: "B" },
      knownProjectIds: ["A", "B"],
    })
    expect(preview.items.map((item) => item.candidate)).toEqual(
      preview.items.map(() => expect.objectContaining({ scope: "workspace", projectId: "B" }))
    )
    expect(preview.unknownProjects).toEqual([])
  })

  it("waits for a target instead of going global when the redirect has no workspace yet", () => {
    const preview = previewMemoryImport(fromA, [], { redirectTo: { scope: "workspace" } })
    expect(preview.items.map((item) => item.disposition)).toEqual(["needs_target", "needs_target"])
    expect(preview.counts).toMatchObject({ add: 0, needsTarget: 2, pendingReview: 0 })
    expect(planMemoryImport(preview, () => "overwrite")).toEqual([])
  })

  it("asks where a workspace unknown here should go, and moves only its entries", () => {
    const options = { knownProjectIds: ["B"] }
    const waiting = previewMemoryImport(fromA, [], options)
    expect(waiting.unknownProjects).toEqual([{ id: "A", count: 1 }])
    expect(waiting.items.map((item) => item.disposition)).toEqual(["needs_target", "add"])

    const placed = previewMemoryImport(fromA, [], { ...options, projectTargets: { A: "B" } })
    expect(placed.unknownProjects).toEqual([{ id: "A", count: 1 }])
    expect(placed.items[0]).toMatchObject({
      disposition: "add",
      candidate: { scope: "workspace", projectId: "B", projectMemoryKind: "decision" },
    })
    expect(placed.items[1]!.candidate).not.toHaveProperty("projectId")
  })

  it("keeps a global memory limited to its workspace through a round trip", () => {
    const limited = makeMemory({ id: "m1", text: "Uses pnpm", projectId: "A" })
    for (const format of ["json", "markdown"] as const) {
      const raw = exportMemoriesBundle([limited], { format })
      expect(previewMemoryImport(raw, [], { knownProjectIds: ["A"] }).items[0]).toMatchObject({
        disposition: "add",
        candidate: { scope: "global", projectId: "A" },
      })
      expect(previewMemoryImport(raw, [], { knownProjectIds: ["B"] }).items[0]?.disposition).toBe(
        "needs_target"
      )
    }
  })

  it("needs a target for a character or agent memory that names none", () => {
    const raw = JSON.stringify([
      { text: "Speaks formally", scope: "character" },
      { text: "Runs lint first", scope: "agent" },
    ])
    expect(previewMemoryImport(raw, []).items.map((item) => item.disposition)).toEqual([
      "needs_target",
      "needs_target",
    ])
  })
})

describe("what an imported entry is compared with", () => {
  const namespace = { scope: "workspace" as const, projectId: "A" }
  const stored = makeMemory({
    id: "main-src",
    text: "Uses npm",
    key: "package-manager",
    version: 4,
    ...namespace,
    branch: "main",
    pathPattern: "src",
  })
  const entry = (over: object) =>
    JSON.stringify([{ text: "Uses pnpm", key: "package-manager", ...namespace, ...over }])

  it("never matches the same key on another branch or path", () => {
    for (const over of [
      { branch: "dev", pathPattern: "src" },
      { branch: "main", pathPattern: "other" },
      {},
    ]) {
      expect(previewMemoryImport(entry(over), [stored]).items[0]).toMatchObject({
        disposition: "add",
      })
    }
    expect(
      previewMemoryImport(entry({ branch: "main", pathPattern: "src" }), [stored]).items[0]
    ).toMatchObject({ disposition: "conflict", existingId: "main-src", existingVersion: 4 })
  })

  it("prefers an exact repeat over a memory that only shares the key", () => {
    const repeat = makeMemory({ id: "repeat", text: "uses  PNPM", ...namespace })
    const sameKey = makeMemory({ ...stored, branch: undefined, pathPattern: undefined })
    expect(previewMemoryImport(entry({}), [sameKey, repeat]).items[0]).toMatchObject({
      disposition: "duplicate",
      existingId: "repeat",
    })
  })

  it("compares entries with the ones before them in the same file", () => {
    const items = [
      { text: "Uses pnpm", key: "package-manager", ...namespace },
      { text: "Uses pnpm", key: "package-manager", ...namespace },
      { text: "Uses bun", key: "package-manager", ...namespace },
      { text: "Uses pnpm", key: "package-manager", ...namespace, branch: "dev" },
    ]
    const preview = previewMemoryImport(JSON.stringify(items), [])
    expect(preview.items.map((item) => [item.disposition, item.matchedIndex])).toEqual([
      ["add", undefined],
      ["duplicate", 0],
      ["conflict", 0],
      ["add", undefined],
    ])
    expect(preview.counts).toMatchObject({ add: 2, duplicate: 1, conflict: 1 })
  })
})

describe("archived memories", () => {
  const archived = makeMemory({
    id: "old",
    text: "Uses yarn",
    key: "package-manager",
    status: "invalidated",
  })

  it.each(["json", "markdown"] as const)("stay archived through a %s round trip", (format) => {
    const raw = exportMemoriesBundle([archived], { format, includeArchived: true })
    const preview = previewMemoryImport(raw, [])
    expect(preview.items[0]).toMatchObject({ disposition: "add", candidate: { archived: true } })
    // Restoring the same file again repeats history that is already there.
    expect(previewMemoryImport(raw, [archived]).items[0]?.disposition).toBe("duplicate")
  })

  it("contradict nothing, and nothing current contradicts them", () => {
    const current = makeMemory({ id: "now", text: "Uses pnpm", key: "package-manager" })
    const raw = exportMemoriesBundle([archived], { includeArchived: true })
    expect(previewMemoryImport(raw, [current]).items[0]?.disposition).toBe("add")
    const active = exportMemoriesBundle([{ ...archived, status: "active" }])
    expect(previewMemoryImport(active, [archived]).items[0]?.disposition).toBe("add")
  })
})

it("carries what a project claim is and when it was observed", () => {
  const claim = makeMemory({
    id: "claim",
    text: "Build with Rspack",
    scope: "workspace",
    projectId: "A",
    projectMemoryKind: "decision",
    observedAt: 1_650_000_000_000,
  })
  for (const format of ["json", "markdown"] as const) {
    expect(
      previewMemoryImport(exportMemoriesBundle([claim], { format }), []).items[0]?.candidate
    ).toMatchObject({ projectMemoryKind: "decision", observedAt: 1_650_000_000_000 })
  }
})

describe("planMemoryImport", () => {
  const stored = makeMemory({ id: "stored", text: "Uses npm", key: "pm", version: 3 })
  const preview = previewMemoryImport(
    JSON.stringify([
      { text: "Uses pnpm", key: "pm" },
      { text: "Uses bun", key: "pm" },
      { text: "Answers in Chinese" },
    ]),
    [stored]
  )
  const plan = (...choices: MemoryImportConflictChoice[]) =>
    planMemoryImport(preview, (item) => choices[item.index] ?? "skip").map((step) => ({
      kind: step.kind,
      text: step.item.candidate.text,
      ...(step.kind === "replace"
        ? { memoryId: step.memoryId, expectedVersion: step.expectedVersion }
        : step.conflictsWith
          ? { conflictsWith: step.conflictsWith }
          : {}),
    }))
  const other = { kind: "create", text: "Answers in Chinese" }

  it("skips what the user skips", () => {
    expect(plan("skip", "skip")).toEqual([other])
  })

  it("keeps contradicting entries next to what each contradicts", () => {
    expect(plan("keep-both", "keep-both")).toEqual([
      { kind: "create", text: "Uses pnpm", conflictsWith: { memoryId: "stored" } },
      { kind: "create", text: "Uses bun", conflictsWith: { index: 0 } },
      other,
    ])
  })

  it("lets the last overwriting entry of a file win", () => {
    expect(plan("overwrite", "overwrite")).toEqual([
      { kind: "replace", text: "Uses bun", memoryId: "stored", expectedVersion: 3 },
      other,
    ])
  })

  it("stores an entry on its own when the one it contradicts was skipped", () => {
    expect(plan("skip", "overwrite")).toEqual([{ kind: "create", text: "Uses bun" }, other])
  })
})
