import { documentContentHash } from "@cognia/document/document-structure"
import type { KnowledgeFile } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ProjectChunk } from "@/types/project-knowledge"
import { createReadingBudget } from "@/lib/retrieval/reading/budget"
import { createProjectFileReader, type ProjectReadingDeps } from "./reading"

const content = "# Setup\nInstall the CLI.\n## Login\nRun cognia login.\n# Usage\nRun it."
function file(over: Partial<KnowledgeFile> = {}): KnowledgeFile {
  return {
    id: "f1",
    name: "guide.md",
    type: "markdown",
    content,
    size: content.length,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  }
}
const scope = { projectId: "ws-1", fileIds: ["f1"], fileNames: { f1: "guide.md" } }
const loginStart = content.indexOf("Run cognia")
const chunk = {
  id: "pc-1",
  projectId: "ws-1",
  fileId: "f1",
  vectorDocId: "vd-1",
  content: "Run cognia login.",
  charStart: loginStart,
  charEnd: loginStart + "Run cognia login.".length,
} as ProjectChunk

function reader(files: KnowledgeFile[] = [file()], over: Partial<ProjectReadingDeps> = {}) {
  const budget = createReadingBudget({
    maxCalls: 10,
    maxReadChars: 1_000,
    totalReadChars: 1_000,
    maxOutlineNodes: 50,
  })
  const deps: ProjectReadingDeps = {
    listFiles: jest.fn(async () => files),
    chunksByHit: jest.fn(async (hits: readonly string[]) => (hits.includes("vd-1") ? [chunk] : [])),
    rankFiles: jest.fn(async () => new Map([["f1", 0.9]])),
    ...over,
  }
  return { reader: createProjectFileReader(scope, budget, { deps }), deps, budget }
}

describe("createProjectFileReader", () => {
  it("lists only the files the scope names, ranked by query when asked", async () => {
    const outside = file({ id: "f2", name: "other.md" })
    const { reader: r, deps } = reader([file(), outside])
    const listed = (await r.listSources({})) as {
      sources: Array<{ source: string }>
      total: number
    }
    expect(listed.sources.map((entry) => entry.source)).toEqual(["f1"])
    expect(listed.total).toBe(1)
    const ranked = (await r.listSources({ query: "login" })) as {
      sources: Array<{ source: string; score: number }>
      candidateStrategy: string
    }
    expect(ranked.candidateStrategy).toBe("retrieval")
    expect(ranked.sources).toMatchObject([{ source: "f1", title: "guide.md", score: 0.9 }])
    expect(deps.rankFiles).toHaveBeenCalledWith("login")
  })

  it("reads a file's outline from its headings and pins its revision", async () => {
    const { reader: r } = reader()
    const outline = (await r.readOutline({ source: "f1" })) as {
      nodes: Array<{ title: string }>
      generationId: string
    }
    expect(outline.nodes.map((node) => node.title)).toEqual(
      expect.arrayContaining(["Setup", "Login", "Usage"])
    )
    expect(outline.generationId).toBe(documentContentHash(content))
    await expect(r.readOutline({ source: "f1", generationId: "stale" })).rejects.toThrow(
      "revision_unavailable"
    )
  })

  it("reads a search hit by its chunk's range, and a section by id", async () => {
    const { reader: r } = reader()
    const hit = (await r.read({ source: "f1", hit: "vd-1" })) as { text: string; charStart: number }
    expect(hit).toMatchObject({ text: "Run cognia login.", charStart: loginStart })
    const outline = (await r.readOutline({ source: "f1" })) as {
      nodes: Array<{ id: string; title: string }>
    }
    const usage = outline.nodes.find((node) => node.title === "Usage")!
    const section = (await r.read({ source: "f1", sectionId: usage.id })) as {
      text: string
      sectionId: string
    }
    expect(section.text).toContain("Run it.")
    expect(section.sectionId).toBe(usage.id)
  })

  it("refuses a hit whose chunk no longer matches the file", async () => {
    const { reader: r } = reader([file({ content: content.replace("login", "logout") })])
    await expect(r.read({ source: "f1", hit: "vd-1" })).rejects.toThrow("chunk_unavailable")
    await expect(r.read({ source: "f1", hit: "missing" })).rejects.toThrow("chunk_unavailable")
  })

  it("locates a range without returning text", async () => {
    const { reader: r } = reader()
    const located = (await r.locate({ source: "f1", hit: "vd-1" })) as Record<string, unknown>
    expect(located).toMatchObject({ source: "f1", charStart: loginStart, format: "markdown" })
    expect(located).not.toHaveProperty("text")
  })

  it("refuses a file out of scope or gone from the workspace", async () => {
    const { reader: r } = reader([])
    await expect(r.read({ source: "f1" })).rejects.toThrow("source_unavailable")
    await expect(r.readOutline({ source: "f2" })).rejects.toThrow("source_unavailable")
  })

  it("draws every call and character from the run's budget", async () => {
    const { reader: r, budget } = reader()
    await r.read({ source: "f1", charStart: 0, charEnd: 7 })
    expect(budget.report()).toMatchObject({ calls: 1, readChars: 7 })
    const capped = (await r.read({ source: "f1", maxChars: 3 })) as {
      text: string
      nextCharStart: number
    }
    expect(capped).toMatchObject({ text: "# S", nextCharStart: 3 })
  })

  it("leaves out a file name that would leak PII", async () => {
    const { reader: r } = reader([file({ name: "alice@example.com.md" })])
    const listed = (await r.listSources({})) as { sources: Array<Record<string, unknown>> }
    expect(listed.sources[0]).not.toHaveProperty("title")
  })
})

it("aborts between listing and ranking files", async () => {
  const ctl = new AbortController()
  const { reader: r, deps } = reader([file()], {
    listFiles: async () => {
      ctl.abort()
      return [file()]
    },
  })
  await expect(r.listSources({ query: "q", signal: ctl.signal })).rejects.toMatchObject({
    name: "AbortError",
  })
  expect(deps.rankFiles).not.toHaveBeenCalled()
})
