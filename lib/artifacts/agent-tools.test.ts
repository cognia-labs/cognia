/** @jest-environment jsdom */
import {
  ARTIFACT_STORAGE_GUIDANCE,
  ARTIFACT_TOOL_NAMES,
  CANVAS_TOOL_NAMES,
  READ_CONTENT_MAX_CHARS,
  buildArtifactManifestEntries,
  buildCanvasManifestEntries,
  runArtifactBuiltinTool,
  toolFamily,
  type ArtifactToolDeps,
} from "./agent-tools"
import type { ToolSurfaceContext } from "@/lib/modules/manifest-types"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useSettingsStore } from "@/stores/settings"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"
import { getSession } from "@/lib/db/sessions"
import { aggregateFilesEntries, STANDALONE_CANVAS_SESSION_ID } from "@/lib/files-library/aggregate"
import { DEFAULT_FILES_FILTERS, filterFilesEntries } from "@/lib/files-library/filter"

jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(async () => undefined) }))
// No Artifact App provider unless a test installs one.
jest.mock("@/lib/modules/ports", () => ({
  loadPort: jest.fn(async () => null),
  readPort: jest.fn(() => null),
}))
import { loadPort, readPort } from "@/lib/modules/ports"

const mockCapture = jest.fn()

function deps(): ArtifactToolDeps {
  return { store: useArtifactStore.getState(), activeSessionId: "s1", capture: mockCapture }
}

const ctx = { sessionId: "s1", messageId: "m1" }

function setReviewBeforeApply(value: boolean) {
  useSettingsStore.setState({
    settings: {
      ...(useSettingsStore.getState().settings ?? {}),
      artifacts: { reviewBeforeApply: value },
    },
  } as never)
}

beforeEach(() => {
  mockCapture.mockReset()
  jest.mocked(getSession).mockReset().mockResolvedValue(undefined)
  useProjectStore.setState({ activeProjectId: null })
  useUIStore.setState({ selectedGuild: { kind: "dm" } })
  useArtifactStore.setState({
    artifacts: {},
    artifactVersions: {},
    canvasDocuments: {},
    activeCanvasId: null,
    pendingReviews: {},
    openArtifactIdsBySession: {},
    activeArtifactIdBySession: {},
  })
  setReviewBeforeApply(false)
})

describe("tool surface", () => {
  it("declares a manifest entry per tool, each with a closed schema", () => {
    const entries = [...buildArtifactManifestEntries(), ...buildCanvasManifestEntries()]
    expect(entries.map((e) => e.name).sort()).toEqual(
      [...ARTIFACT_TOOL_NAMES, ...CANVAS_TOOL_NAMES].sort()
    )
    for (const entry of entries) {
      expect(entry.description.length).toBeGreaterThan(20)
      expect(entry.jsonSchema.additionalProperties).toBe(false)
    }
  })

  it("tells the model how a scripted artifact keeps its data (ADR-0261 §4)", () => {
    const entries = buildArtifactManifestEntries()
    const create = entries.find((e) => e.name === "artifact_create")!
    expect(create.description).toContain(ARTIFACT_STORAGE_GUIDANCE)
    expect(ARTIFACT_STORAGE_GUIDANCE).toContain("cognia.storage")
    expect(ARTIFACT_STORAGE_GUIDANCE).toContain("localStorage")
    expect(ARTIFACT_STORAGE_GUIDANCE).toContain("1 MiB")
    const update = entries.find((e) => e.name === "artifact_update")!
    expect(update.description).toContain("keeps its saved data across revisions")
  })
})

describe("toolFamily", () => {
  const surfaceFor = (over: Partial<ToolSurfaceContext> = {}) =>
    toolFamily.surface({
      session: null,
      agent: null,
      settings: null,
      activeGoal: null,
      prompts: { snapshot: null, context: {} },
      host: "desktop",
      activeProject: null,
      ...over,
    }) as { tools: { name: string }[] } | null

  it("offers the artifact and canvas tools where the send has a dock", () => {
    expect(surfaceFor()?.tools.map((t) => t.name)).toEqual([
      ...ARTIFACT_TOOL_NAMES,
      ...CANVAS_TOOL_NAMES,
    ])
    expect(surfaceFor({ host: "web" })?.tools).toHaveLength(9)
  })

  it("leaves the canvas tools out on the mobile shell, which has no editor guild", () => {
    expect(surfaceFor({ host: "mobile" })?.tools.map((t) => t.name)).toEqual([
      ...ARTIFACT_TOOL_NAMES,
    ])
  })

  it("offers nothing in the CLI, to an IM-bound session, or with agent authoring off", () => {
    expect(surfaceFor({ host: "cli" })).toBeNull()
    expect(
      surfaceFor({
        session: { id: "s", platformBinding: { adapterId: "lark" } } as never,
      })
    ).toBeNull()
    expect(surfaceFor({ settings: { artifacts: { agentAuthoring: false } } as never })).toBeNull()
  })

  it("runs a call against the calling conversation", async () => {
    const result = (await toolFamily.run(
      "artifact_read",
      {},
      {
        sessionId: "s-run",
        toolUseId: "u1",
        executionRunId: "run-1",
        outboundAuthorization: { kind: "tool-call", sessionId: "s-run", toolUseId: "u1" },
      }
    )) as { ok: boolean }
    expect(result.ok).toBe(true)
  })
})

describe("artifact_create", () => {
  it("keeps session-less artifact and Canvas output reachable after unrelated cleanup", async () => {
    useProjectStore.setState({ activeProjectId: "workflow-project" })
    try {
      const artifactResult = (await runArtifactBuiltinTool(
        "artifact_create",
        { type: "document", title: "Scheduled report", content: "report" },
        deps(),
        { sessionId: "" }
      )) as { artifactId: string }
      const canvasResult = (await runArtifactBuiltinTool(
        "canvas_create",
        { title: "Webhook draft", content: "draft", language: "markdown" },
        deps(),
        { sessionId: "" }
      )) as { documentId: string }
      const state = useArtifactStore.getState()
      const artifact = state.artifacts[artifactResult.artifactId]
      const canvas = state.canvasDocuments[canvasResult.documentId]
      expect(artifact.sessionId).toBe("")
      expect(canvas.sessionId).toBe(STANDALONE_CANVAS_SESSION_ID)
      state.setArtifactWorkspaceScope("recent")
      expect(useArtifactStore.getState().getArtifactsForWorkspace()).toContainEqual(artifact)
      expect(state.getCanvasDocumentsForWorkspace()).toContainEqual(canvas)
      state.setArtifactWorkspaceScope("session", "s1")
      expect(useArtifactStore.getState().getArtifactsForWorkspace()).not.toContainEqual(artifact)
      expect(state.getCanvasDocumentsForWorkspace({ sessionId: "s1" })).not.toContainEqual(canvas)
      state.clearSessionData("s1")
      state.purgeProject("unrelated-project")
      expect(useArtifactStore.getState().artifacts[artifact.id]).toEqual(artifact)
      expect(useArtifactStore.getState().canvasDocuments[canvas.id]).toEqual(canvas)
      const entries = aggregateFilesEntries({
        artifacts: [{ ...artifact, createdAt: 1, updatedAt: 2, creator: "ai" }],
        canvases: [{ ...canvas, createdAt: 1, updatedAt: 2, creator: "ai" }],
        images: [],
        sessionUploads: [],
        libraryUploads: [],
        generatedVideos: [],
        items: [],
        sessions: new Map([["s1", { projectId: "unrelated-project" }]]),
        heldOriginals: new Set(),
      })
      expect(entries.every((entry) => entry.sessionIds.length === 0)).toBe(true)
      expect(
        filterFilesEntries(entries, {
          section: { kind: "all" },
          lens: "ai",
          filters: DEFAULT_FILES_FILTERS,
          search: "",
          now: Date.now(),
          activeProjectId: "workflow-project",
        })
          .map((entry) => entry.sourceId)
          .sort()
      ).toEqual([artifact.id, canvas.id].sort())
      state.purgeProject("workflow-project")
      expect(useArtifactStore.getState().artifacts[artifact.id]).toBeUndefined()
      expect(useArtifactStore.getState().canvasDocuments[canvas.id]).toBeUndefined()
    } finally {
      useProjectStore.setState({ activeProjectId: null })
    }
  })

  it.each(["artifact_create", "canvas_create"])(
    "keeps an explicit interactive owner for %s when another conversation is focused",
    async (tool) => {
      const result = (await runArtifactBuiltinTool(
        tool,
        { type: "document", title: "Chat", content: "x", language: "markdown" },
        deps(),
        { sessionId: "calling-session" }
      )) as { artifactId?: string; documentId?: string }
      const state = useArtifactStore.getState()
      const row = result.artifactId
        ? state.artifacts[result.artifactId]
        : state.canvasDocuments[result.documentId!]
      expect(row.sessionId).toBe("calling-session")
    }
  )

  it("rejects an unsupported chart type before persisting an artifact", async () => {
    const before = Object.keys(useArtifactStore.getState().artifacts).length
    const result = await runArtifactBuiltinTool(
      "artifact_create",
      { type: "chart", title: "Invalid", content: "[]", chartType: "unsupported" },
      deps(),
      ctx
    )
    expect(result).toMatchObject({ ok: false, code: "invalid_arguments" })
    expect(Object.keys(useArtifactStore.getState().artifacts)).toHaveLength(before)
  })

  it("returns the id the HOST minted, not one the model supplied", async () => {
    // A `tool_use` block is seen before the row exists, which is why the part
    // is emitted from this result rather than from the model's input.
    const result = (await runArtifactBuiltinTool(
      "artifact_create",
      { type: "chart", title: "Q4", content: '{"type":"bar"}', chartType: "bar" },
      deps(),
      ctx
    )) as { ok: boolean; artifactId: string }

    expect(result.ok).toBe(true)
    expect(result.artifactId).toBeTruthy()
    const row = useArtifactStore.getState().getArtifact(result.artifactId)
    expect(row?.title).toBe("Q4")
    expect(row?.metadata?.chartType).toBe("bar")
    expect(row?.metadata?.sourceOrigin).toBe("tool")
    expect(row?.metadata?.userInitiated).toBe(false)
  })

  it("rejects an unknown artifact type instead of coercing it", async () => {
    const result = (await runArtifactBuiltinTool(
      "artifact_create",
      { type: "spreadsheet", title: "x", content: "y" },
      deps(),
      ctx
    )) as { ok: boolean; code: string }
    expect(result).toMatchObject({ ok: false, code: "invalid_arguments" })
  })

  it("rejects a call missing required fields", async () => {
    const result = (await runArtifactBuiltinTool(
      "artifact_create",
      { title: "no type or content" },
      deps(),
      ctx
    )) as { ok: boolean; code: string }
    expect(result).toMatchObject({ ok: false, code: "invalid_arguments" })
  })
})

describe("artifact_update", () => {
  async function seed() {
    const created = (await runArtifactBuiltinTool(
      "artifact_create",
      { type: "document", title: "Doc", content: "v1" },
      deps(),
      ctx
    )) as { artifactId: string }
    return created.artifactId
  }

  it("stages a diff when the user has review-before-apply on", async () => {
    // An agent-authored edit must not be the one way to bypass the user's own
    // setting — the heuristic revision path already honours it.
    setReviewBeforeApply(true)
    const id = await seed()
    const result = (await runArtifactBuiltinTool(
      "artifact_update",
      { artifactId: id, content: "v2" },
      deps(),
      ctx
    )) as { ok: boolean; staged: string }

    expect(result).toMatchObject({ ok: true, staged: "review" })
    expect(useArtifactStore.getState().getArtifact(id)?.content).toBe("v1")
    expect(useArtifactStore.getState().getPendingReview(id)).not.toBeNull()
  })

  it("applies directly when the user turned review off, keeping a version", async () => {
    const id = await seed()
    const result = (await runArtifactBuiltinTool(
      "artifact_update",
      { artifactId: id, content: "v2", changeDescription: "tighten" },
      deps(),
      ctx
    )) as { ok: boolean; staged: string }

    expect(result).toMatchObject({ ok: true, staged: "applied" })
    expect(useArtifactStore.getState().getArtifact(id)?.content).toBe("v2")
    expect(useArtifactStore.getState().getArtifactVersions(id).length).toBeGreaterThan(0)
  })

  it("reports not_found rather than creating a row", async () => {
    const result = (await runArtifactBuiltinTool(
      "artifact_update",
      { artifactId: "ghost", content: "x" },
      deps(),
      ctx
    )) as { ok: boolean; code: string }
    expect(result).toMatchObject({ ok: false, code: "not_found" })
    expect(Object.keys(useArtifactStore.getState().artifacts)).toHaveLength(0)
  })
})

describe("artifact_read", () => {
  it("caps a large body and says it did", async () => {
    // An unbounded read is both a context-window problem and more text for the
    // caller's PII gate to scan.
    const created = (await runArtifactBuiltinTool(
      "artifact_create",
      { type: "code", title: "Big", content: "x".repeat(READ_CONTENT_MAX_CHARS + 500) },
      deps(),
      ctx
    )) as { artifactId: string }

    const result = (await runArtifactBuiltinTool(
      "artifact_read",
      { artifactId: created.artifactId },
      deps(),
      ctx
    )) as { content: string; truncated: boolean; contentLength: number }

    expect(result.content).toHaveLength(READ_CONTENT_MAX_CHARS)
    expect(result.truncated).toBe(true)
    expect(result.contentLength).toBe(READ_CONTENT_MAX_CHARS + 500)
  })

  it("lists titles without bodies when no id is given", async () => {
    await runArtifactBuiltinTool(
      "artifact_create",
      { type: "document", title: "Alpha", content: "a" },
      deps(),
      ctx
    )
    const result = (await runArtifactBuiltinTool("artifact_read", {}, deps(), ctx)) as {
      artifacts: { title: string; content?: string }[]
    }
    expect(result.artifacts.map((a) => a.title)).toContain("Alpha")
    expect(result.artifacts[0]).not.toHaveProperty("content")
  })

  it("filters the listing by query", async () => {
    for (const title of ["Alpha", "Beta"]) {
      await runArtifactBuiltinTool(
        "artifact_create",
        { type: "document", title, content: "x" },
        deps(),
        ctx
      )
    }
    const result = (await runArtifactBuiltinTool(
      "artifact_read",
      { query: "bet" },
      deps(),
      ctx
    )) as { artifacts: { title: string }[] }
    expect(result.artifacts.map((a) => a.title)).toEqual(["Beta"])
  })
})

describe("artifact_delete", () => {
  it("removes the row", async () => {
    const created = (await runArtifactBuiltinTool(
      "artifact_create",
      { type: "document", title: "Doomed", content: "x" },
      deps(),
      ctx
    )) as { artifactId: string }
    const result = (await runArtifactBuiltinTool(
      "artifact_delete",
      { artifactId: created.artifactId },
      deps(),
      ctx
    )) as { ok: boolean }
    expect(result.ok).toBe(true)
    expect(useArtifactStore.getState().getArtifact(created.artifactId)).toBeUndefined()
  })

  describe("an artifact installed as an Artifact App (ADR-0261)", () => {
    function installed(answer: "uninstalled" | "kept") {
      let protectedIds = new Set<string>()
      const port = {
        protectedArtifactIds: () => protectedIds,
        confirmAgentDeletion: jest.fn(async () => {
          if (answer === "uninstalled") protectedIds = new Set()
          return answer
        }),
      }
      ;(loadPort as jest.Mock).mockResolvedValue(port)
      ;(readPort as jest.Mock).mockReturnValue(port)
      return {
        port,
        protect(id: string) {
          protectedIds = new Set([id])
        },
      }
    }
    afterEach(() => {
      ;(loadPort as jest.Mock).mockResolvedValue(null)
      ;(readPort as jest.Mock).mockReturnValue(null)
    })

    async function create() {
      return (
        (await runArtifactBuiltinTool(
          "artifact_create",
          { type: "html", title: "App", content: "<p>x</p>" },
          deps(),
          ctx
        )) as { artifactId: string }
      ).artifactId
    }

    it("is kept when the person keeps the app", async () => {
      const artifactId = await create()
      const { port, protect } = installed("kept")
      protect(artifactId)
      const result = await runArtifactBuiltinTool("artifact_delete", { artifactId }, deps(), ctx)
      expect(result).toMatchObject({ ok: false, code: "kept_installed" })
      expect(port.confirmAgentDeletion).toHaveBeenCalledWith(artifactId)
      expect(useArtifactStore.getState().getArtifact(artifactId)).toBeDefined()
    })

    it("is deleted once the person agrees to uninstall the app", async () => {
      const artifactId = await create()
      const { protect } = installed("uninstalled")
      protect(artifactId)
      const result = await runArtifactBuiltinTool("artifact_delete", { artifactId }, deps(), ctx)
      expect(result).toMatchObject({ ok: true, deleted: true })
      expect(useArtifactStore.getState().getArtifact(artifactId)).toBeUndefined()
    })

    it("never reports a deletion the store refused", async () => {
      const artifactId = await create()
      const { port, protect } = installed("uninstalled")
      // The uninstall said yes but the store still sees the app installed.
      port.confirmAgentDeletion.mockImplementationOnce(async () => "uninstalled")
      protect(artifactId)
      const result = await runArtifactBuiltinTool("artifact_delete", { artifactId }, deps(), ctx)
      expect(result).toMatchObject({ ok: false, code: "kept_installed" })
    })
  })

  it("reports not_found for an unknown id", async () => {
    const result = (await runArtifactBuiltinTool(
      "artifact_delete",
      { artifactId: "ghost" },
      deps(),
      ctx
    )) as { ok: boolean; code: string }
    expect(result).toMatchObject({ ok: false, code: "not_found" })
  })
})

describe("artifact_capture", () => {
  async function created() {
    return (await runArtifactBuiltinTool(
      "artifact_create",
      { type: "svg", title: "Logo", content: "<svg/>" },
      deps(),
      ctx
    )) as { artifactId: string }
  }

  it("returns the rendered image as an MCP image block", async () => {
    const { artifactId } = await created()
    mockCapture.mockResolvedValueOnce({ data: "iVBORw0KGgo=", mimeType: "image/png" })
    const result = (await runArtifactBuiltinTool(
      "artifact_capture",
      { artifactId, width: 900, height: 600.5 },
      deps(),
      ctx
    )) as { content: Array<Record<string, unknown>> }
    expect(mockCapture).toHaveBeenCalledWith(
      expect.objectContaining({ id: artifactId }),
      // A non-integer size is dropped rather than forwarded.
      { width: 900 }
    )
    expect(JSON.parse(result.content[0].text as string)).toMatchObject({
      ok: true,
      artifactId,
      title: "Logo",
      type: "svg",
    })
    expect(result.content[1]).toEqual({
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    })
  })

  it("maps the raster module's typed failures onto codes", async () => {
    const { artifactId } = await created()
    for (const [name, code] of [
      ["ArtifactPreviewNotMountedError", "not_rendered"],
      ["ArtifactTooLargeToRasteriseError", "too_large"],
      ["ArtifactNotRasterisableError", "not_rasterisable"],
      ["ArtifactRenderTimeoutError", "render_timeout"],
      ["ArtifactPreviewOutdatedError", "preview_outdated"],
    ]) {
      const error = new Error("nope")
      error.name = name
      mockCapture.mockRejectedValueOnce(error)
      await expect(
        runArtifactBuiltinTool("artifact_capture", { artifactId }, deps(), ctx)
      ).resolves.toEqual({ ok: false, code, error: "nope" })
    }
    mockCapture.mockRejectedValueOnce(new Error("canvas exploded"))
    await expect(
      runArtifactBuiltinTool("artifact_capture", { artifactId }, deps(), ctx)
    ).resolves.toMatchObject({ ok: false, code: "tool_failed", error: "canvas exploded" })
  })

  it("reports not_found and invalid arguments without capturing", async () => {
    await expect(
      runArtifactBuiltinTool("artifact_capture", { artifactId: "ghost" }, deps(), ctx)
    ).resolves.toMatchObject({ ok: false, code: "not_found" })
    await expect(
      runArtifactBuiltinTool("artifact_capture", {}, deps(), ctx)
    ).resolves.toMatchObject({ ok: false, code: "invalid_arguments" })
    expect(mockCapture).not.toHaveBeenCalled()
  })
})

describe("canvas tools", () => {
  async function seedDoc() {
    const created = (await runArtifactBuiltinTool(
      "canvas_create",
      { title: "Draft", content: "v1", language: "markdown", type: "text" },
      deps(),
      ctx
    )) as { ok: boolean; documentId: string }
    return created.documentId
  }

  it("creates a document and reports its id and title", async () => {
    const id = await seedDoc()
    expect(useArtifactStore.getState().canvasDocuments[id]?.title).toBe("Draft")
  })

  it("stages a canvas rewrite for review by default", async () => {
    setReviewBeforeApply(true)
    const id = await seedDoc()
    const result = (await runArtifactBuiltinTool(
      "canvas_update",
      { documentId: id, content: "v2" },
      deps(),
      ctx
    )) as { staged: string }
    expect(result.staged).toBe("review")
    expect(useArtifactStore.getState().canvasDocuments[id]?.content).toBe("v1")
  })

  it("reads a document, capped like an artifact", async () => {
    const id = await seedDoc()
    const result = (await runArtifactBuiltinTool(
      "canvas_read",
      { documentId: id },
      deps(),
      ctx
    )) as { content: string; truncated: boolean }
    expect(result.content).toBe("v1")
    expect(result.truncated).toBe(false)
  })

  it("opens a document in the Canvas shell", async () => {
    const id = await seedDoc()
    const result = (await runArtifactBuiltinTool(
      "canvas_open",
      { documentId: id },
      deps(),
      ctx
    )) as { ok: boolean; opened: boolean }
    expect(useArtifactStore.getState().activeCanvasId).toBe(id)
    expect(useUIStore.getState().selectedGuild).toEqual({ kind: "canvas" })
    expect(result).toMatchObject({ ok: true, opened: true })
  })

  it("reports not_found when the document cannot be revealed", async () => {
    const result = (await runArtifactBuiltinTool(
      "canvas_open",
      { documentId: "ghost" },
      deps(),
      ctx
    )) as { ok: boolean; code: string }
    expect(result).toMatchObject({ ok: false, code: "not_found" })
  })

  describe("workspace isolation", () => {
    afterEach(() => {
      useProjectStore.setState({ activeProjectId: null })
    })

    async function seedDocIn(projectId: string, title: string) {
      useProjectStore.setState({ activeProjectId: projectId })
      const created = (await runArtifactBuiltinTool(
        "canvas_create",
        { title, content: title, language: "markdown", type: "text" },
        deps(),
        ctx
      )) as { documentId: string }
      return created.documentId
    }

    it("canvas_read lists only the active workspace's documents", async () => {
      await seedDocIn("ws-a", "Alpha")
      await seedDocIn("ws-b", "Beta")

      useProjectStore.setState({ activeProjectId: "ws-a" })
      jest.mocked(getSession).mockResolvedValue({ projectId: "ws-a" } as never)
      const result = (await runArtifactBuiltinTool("canvas_read", {}, deps(), ctx)) as {
        documents: Array<{ title: string }>
      }
      expect(result.documents.map((doc) => doc.title)).toEqual(["Alpha"])
    })

    it("canvas_read answers not_found for another workspace's document", async () => {
      const other = await seedDocIn("ws-b", "Beta")

      useProjectStore.setState({ activeProjectId: "ws-a" })
      jest.mocked(getSession).mockResolvedValue({ projectId: "ws-a" } as never)
      const result = (await runArtifactBuiltinTool(
        "canvas_read",
        { documentId: other },
        deps(),
        ctx
      )) as { ok: boolean; code: string }
      // Same shape as a made-up id: "not yours" must not be distinguishable
      // from "not there", or the difference enumerates the other workspace.
      expect(result).toMatchObject({ ok: false, code: "not_found" })
    })

    it("canvas_update refuses another workspace's document", async () => {
      const other = await seedDocIn("ws-b", "Beta")

      useProjectStore.setState({ activeProjectId: "ws-a" })
      jest.mocked(getSession).mockResolvedValue({ projectId: "ws-a" } as never)
      const result = (await runArtifactBuiltinTool(
        "canvas_update",
        { documentId: other, content: "hijacked" },
        deps(),
        ctx
      )) as { ok: boolean; code: string }
      expect(result).toMatchObject({ ok: false, code: "not_found" })
      expect(useArtifactStore.getState().canvasDocuments[other]?.content).toBe("Beta")
    })
  })
})

describe("calling conversation project isolation (Q3)", () => {
  const artifactTools = ["artifact_read", "artifact_update", "artifact_capture", "artifact_delete"]
  const canvasTools = ["canvas_read", "canvas_update", "canvas_open"]

  function seed(projectId: string | null = "project-A") {
    useProjectStore.setState({ activeProjectId: projectId })
    const store = useArtifactStore.getState()
    const artifact = store.createArtifact({
      sessionId: ctx.sessionId,
      messageId: "source",
      type: "code",
      title: "Owned artifact",
      content: "old",
    })
    const documentId = store.createCanvasDocument({
      sessionId: ctx.sessionId,
      title: "Owned document",
      content: "old",
      language: "markdown",
      type: "text",
      createdBy: "agent",
    })
    useProjectStore.setState({ activeProjectId: "project-B" })
    mockCapture.mockResolvedValue({ data: "png", mimeType: "image/png" })
    return { artifactId: artifact.id, documentId }
  }

  function expectAllowed(name: string, result: unknown) {
    if (name === "artifact_capture") {
      expect(result).toMatchObject({
        content: expect.arrayContaining([{ type: "image", data: "png", mimeType: "image/png" }]),
      })
      expect(mockCapture).toHaveBeenCalledTimes(1)
    } else {
      expect(result).toMatchObject({ ok: true })
    }
    if (name === "canvas_open") {
      // The shell only switches when the focused workspace can list the
      // document; ownership by the calling conversation alone does not.
      const docProject =
        useArtifactStore.getState().canvasDocuments[(result as { documentId: string }).documentId]
          ?.projectId
      const focused = useProjectStore.getState().activeProjectId
      const visible = !focused || !docProject || docProject === focused
      expect(result).toMatchObject({ opened: visible })
      expect(useUIStore.getState().selectedGuild).toEqual(
        visible ? { kind: "canvas" } : { kind: "dm" }
      )
    }
  }

  it.each([...artifactTools, ...canvasTools])(
    "%s refuses another project's id before any side effect",
    async (name) => {
      const ids = seed()
      jest.mocked(getSession).mockResolvedValue({ projectId: "project-B" } as never)
      const before = useArtifactStore.getState()
      for (const review of [false, true]) {
        setReviewBeforeApply(review)
        const result = await runArtifactBuiltinTool(name, { ...ids, content: "new" }, deps(), ctx)
        const kind = name.startsWith("canvas_") ? "canvas document" : "artifact"
        const id = name.startsWith("canvas_") ? ids.documentId : ids.artifactId
        expect(result).toEqual({ ok: false, code: "not_found", error: `no ${kind} with id ${id}` })
        const after = useArtifactStore.getState()
        expect(after.artifacts).toEqual(before.artifacts)
        expect(after.canvasDocuments).toEqual(before.canvasDocuments)
        expect(after.artifactVersions).toEqual(before.artifactVersions)
        expect(after.pendingReviews).toEqual(before.pendingReviews)
        expect(after.activeCanvasId).toBe(before.activeCanvasId)
        expect(useUIStore.getState().selectedGuild).toEqual({ kind: "dm" })
        expect(mockCapture).not.toHaveBeenCalled()
      }
    }
  )

  it.each([...artifactTools, ...canvasTools])(
    "%s allows the owning conversation while another project is focused",
    async (name) => {
      const ids = seed()
      jest.mocked(getSession).mockResolvedValue({ projectId: "project-A" } as never)
      expectAllowed(
        name,
        await runArtifactBuiltinTool(name, { ...ids, content: "new" }, deps(), ctx)
      )
      expect(getSession).toHaveBeenCalledTimes(1)
      expect(getSession).toHaveBeenCalledWith(ctx.sessionId)
      expect(useProjectStore.getState().activeProjectId).toBe("project-B")
    }
  )

  it.each([...artifactTools, ...canvasTools])(
    "%s allows grandfathered items without a project",
    async (name) => {
      const ids = seed(null)
      jest
        .mocked(getSession)
        .mockResolvedValue({ executionContext: { projectId: "project-A" } } as never)
      expectAllowed(
        name,
        await runArtifactBuiltinTool(name, { ...ids, content: "new" }, deps(), ctx)
      )
    }
  )

  it.each([...artifactTools, ...canvasTools])(
    "%s uses the focused project only for a session-less call",
    async (name) => {
      const ids = seed()
      await expect(
        runArtifactBuiltinTool(name, { ...ids, content: "new" }, deps(), { sessionId: "" })
      ).resolves.toMatchObject({ ok: false, code: "not_found" })
      useProjectStore.setState({ activeProjectId: "project-A" })
      expectAllowed(
        name,
        await runArtifactBuiltinTool(name, { ...ids, content: "new" }, deps(), { sessionId: "" })
      )
      expect(getSession).not.toHaveBeenCalled()
    }
  )

  it.each(["artifact_read", "canvas_read"])(
    "%s lists the calling project's rows while the focus changes",
    async (name) => {
      const owned = seed()
      const foreign = seed("project-B")
      let resolveSession!: (session: Awaited<ReturnType<typeof getSession>>) => void
      jest.mocked(getSession).mockReturnValue(
        new Promise((resolve) => {
          resolveSession = resolve
        })
      )
      const pending = runArtifactBuiltinTool(name, {}, deps(), ctx)
      useProjectStore.setState({ activeProjectId: "project-C" })
      resolveSession({ projectId: "project-A" } as never)
      const result = await pending
      if (name === "artifact_read") {
        expect(result).toMatchObject({
          artifacts: [expect.objectContaining({ artifactId: owned.artifactId })],
        })
        expect(result).not.toEqual(
          expect.objectContaining({
            artifacts: expect.arrayContaining([
              expect.objectContaining({ artifactId: foreign.artifactId }),
            ]),
          })
        )
      } else {
        expect(result).toMatchObject({
          documents: [expect.objectContaining({ documentId: owned.documentId })],
        })
      }
      expect(getSession).toHaveBeenCalledTimes(1)
    }
  )

  it.each([...artifactTools, ...canvasTools])(
    "%s scopes an unbound conversation to the focused project, like auto-creation",
    async (name) => {
      const ids = seed()
      for (const session of [{}, undefined]) {
        jest.mocked(getSession).mockResolvedValue(session as never)
        useProjectStore.setState({ activeProjectId: "project-B" })
        await expect(
          runArtifactBuiltinTool(name, { ...ids, content: "new" }, deps(), ctx)
        ).resolves.toMatchObject({ ok: false, code: "not_found" })
      }
      useProjectStore.setState({ activeProjectId: "project-A" })
      jest.mocked(getSession).mockResolvedValue({} as never)
      expectAllowed(
        name,
        await runArtifactBuiltinTool(name, { ...ids, content: "new" }, deps(), ctx)
      )
    }
  )

  it.each([...artifactTools, ...canvasTools])(
    "%s allows all projects when the conversation has no project",
    async (name) => {
      const ids = seed()
      jest.mocked(getSession).mockResolvedValue({ executionContext: {} } as never)
      expectAllowed(
        name,
        await runArtifactBuiltinTool(name, { ...ids, content: "new" }, deps(), ctx)
      )
    }
  )
})

describe("failure contract", () => {
  it("never throws — a rejection would reach the model as an opaque transport error", async () => {
    const broken = {
      store: {
        createArtifact: () => {
          throw new Error("store exploded")
        },
      },
      activeSessionId: null,
    } as unknown as ArtifactToolDeps

    const result = (await runArtifactBuiltinTool(
      "artifact_create",
      { type: "document", title: "x", content: "y" },
      broken,
      ctx
    )) as { ok: boolean; code: string; error: string }
    expect(result).toMatchObject({ ok: false, code: "tool_failed" })
    expect(result.error).toContain("store exploded")
  })

  it("rejects an unknown tool name", async () => {
    const result = (await runArtifactBuiltinTool("artifact_teleport", {}, deps(), ctx)) as {
      ok: boolean
    }
    expect(result.ok).toBe(false)
  })
})

describe("agent authoring round trips", () => {
  it.each(["artifact", "canvas"])("keeps a background %s in its session project", async (kind) => {
    useProjectStore.setState({ activeProjectId: "B" })
    jest.mocked(getSession).mockResolvedValue({ projectId: "A" } as never)
    const created = (await runArtifactBuiltinTool(
      kind + "_create",
      {
        title: "Draft",
        content: "body",
        type: kind === "canvas" ? "text" : "html",
        language: "plaintext",
      },
      deps(),
      ctx
    )) as Record<string, string>
    useProjectStore.setState({ activeProjectId: "C" })
    const key = kind === "canvas" ? "documentId" : "artifactId"
    expect(
      await runArtifactBuiltinTool(kind + "_read", { [key]: created[key] }, deps(), ctx)
    ).toMatchObject({ ok: true, content: "body" })
  })
  it("returns the applied canvas title and records its change description", async () => {
    setReviewBeforeApply(false)
    const documentId = deps().store.createCanvasDocument({
      sessionId: "s1",
      title: "Draft",
      type: "text",
      language: "plaintext",
      content: "old",
      createdBy: "agent",
    })
    expect(
      await runArtifactBuiltinTool(
        "canvas_update",
        { documentId, title: "Final", content: "new", changeDescription: "rename" },
        deps(),
        ctx
      )
    ).toMatchObject({ title: "Final", staged: "applied" })
    expect(deps().store.getCanvasVersions(documentId)[0]).toMatchObject({ description: "rename" })
  })
  it("matches a session title before pagination, independently of the UI", async () => {
    const store = deps().store
    for (let i = 0; i < 26; i++) {
      const a = store.createArtifact({
        sessionId: "s1",
        messageId: "m",
        title: i === 0 ? "Needle" : "other",
        content: "body",
        type: "html",
      })
      store.updateArtifact(a.id, { updatedAt: new Date(i) })
    }
    store.createArtifact({
      sessionId: "foreign",
      messageId: "m",
      title: "Needle foreign",
      content: "body",
      type: "html",
    })
    useArtifactStore.setState({
      artifactWorkspace: {
        ...deps().store.artifactWorkspace,
        scope: "recent",
        searchQuery: "no match",
      },
    })
    expect(
      await runArtifactBuiltinTool("artifact_read", { query: "needle" }, deps(), ctx)
    ).toMatchObject({ artifacts: [{ title: "Needle" }], nextOffset: null })
    expect(await runArtifactBuiltinTool("artifact_read", {}, deps(), ctx)).toMatchObject({
      nextOffset: 25,
    })
    expect(
      await runArtifactBuiltinTool("artifact_read", { offset: 25 }, deps(), ctx)
    ).toMatchObject({ artifacts: [expect.any(Object)], nextOffset: null })
  })
})
