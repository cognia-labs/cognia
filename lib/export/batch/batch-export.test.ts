// Mock jszip with a constructor-style mock
const mockZipFile = jest.fn()
const mockGenerateAsync = jest.fn(async () => new Blob([""]))
jest.mock("jszip", () => {
  return {
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({
      file: mockZipFile,
      generateAsync: mockGenerateAsync,
    })),
  }
})

jest.mock("@/lib/db/messages", () => ({
  listMessages: jest.fn(),
}))
jest.mock("@/lib/twin/export-provenance", () => ({
  resolveSessionTwinProvenance: jest.fn(async () => undefined),
}))
jest.mock("@/lib/export/single", () => ({
  renderSingleExport: jest.fn(() => ({
    content: "x",
    filename: "same.md",
    mimeType: "text/markdown",
  })),
}))
jest.mock("@/lib/db/schema", () => {
  type MsgsChain = { where: jest.Mock; equals: jest.Mock; sortBy: jest.Mock }
  const msgs: MsgsChain = {
    where: jest.fn(() => msgs),
    equals: jest.fn(() => msgs),
    sortBy: jest.fn(),
  }
  return {
    getDb: () => ({ messages: msgs }),
    __msgs: msgs,
  }
})

import { exportBatch } from "./batch-export"
import { listMessages } from "@/lib/db/messages"
import { renderSingleExport } from "@/lib/export/single"
import type { ChatSession } from "@cognia/agent-config-types"
import type { ExportLabels } from "@/lib/export/labels"
import * as schema from "@/lib/db/schema"

// `renderSingleExport` is mocked; the labels only have to reach it.
const labels = { locale: "en" } as ExportLabels

const mockedList = listMessages as unknown as jest.Mock
const mockedRender = renderSingleExport as unknown as jest.Mock
const msgs = (schema as unknown as { __msgs: { sortBy: jest.Mock } }).__msgs

beforeEach(() => {
  jest.clearAllMocks()
})

const session = (id: string, title: string): ChatSession =>
  ({ id, title }) as unknown as ChatSession

describe("exportBatch", () => {
  it("skips sessions with no messages and reports progress and skippedSessions", async () => {
    msgs.sortBy.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "row" }])
    mockedRender.mockReturnValueOnce({
      content: "X",
      filename: "out.md",
      mimeType: "text/markdown",
    })
    const onProgress = jest.fn()
    const result = await exportBatch({
      sessions: [session("a", "A"), session("b", "B")],
      format: "markdown",
      labels,
      onProgress,
    })
    expect(result.exportedCount).toBe(1)
    expect(result.skippedSessions).toEqual([{ id: "a", title: "A", reason: "empty" }])
    expect(mockZipFile).toHaveBeenCalledWith("out.md", "X")
    expect(result.filename).toMatch(/^cognia-batch-export-\d{4}-\d{2}-\d{2}\.zip$/)
    // start + final
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ completed: 0, total: 2 }))
    expect(onProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({ completed: 2, total: 2, currentTitle: "" })
    )
  })

  it("disambiguates duplicate filenames by appending suffix before extension", async () => {
    mockedList.mockResolvedValueOnce([{ id: "u" }]).mockResolvedValueOnce([{ id: "u2" }])
    msgs.sortBy.mockResolvedValue([{ id: "row" }])
    mockedRender.mockReturnValue({
      content: "C",
      filename: "same.md",
      mimeType: "text/markdown",
    })
    await exportBatch({
      sessions: [session("a", "A"), session("b", "B")],
      format: "markdown",
      labels,
    })
    expect(mockZipFile).toHaveBeenCalledTimes(2)
    expect(mockedRender).toHaveBeenCalledWith(expect.objectContaining({ labels }))
    expect(mockZipFile).toHaveBeenNthCalledWith(1, "same.md", "C")
    // Second hit: " (2)" suffix inserted before ".md"
    expect(mockZipFile).toHaveBeenNthCalledWith(2, "same (2).md", "C")
  })

  it("appends suffix at end when filename has no dot", async () => {
    mockedList.mockResolvedValueOnce([{ id: "u" }]).mockResolvedValueOnce([{ id: "u2" }])
    msgs.sortBy.mockResolvedValue([{ id: "row" }])
    mockedRender.mockReturnValue({
      content: "C",
      filename: "noext",
      mimeType: "text/plain",
    })
    await exportBatch({
      sessions: [session("a", "A"), session("b", "B")],
      format: "text",
      labels,
    })
    expect(mockZipFile).toHaveBeenNthCalledWith(2, "noext (2)", "C")
  })

  it("never writes one archive entry over another, whatever the titles are", async () => {
    // A counter per rendered name let "same (2).md" from a third title land on
    // the suffixed copy of the second, and "Same.md" / "same.md" extract to one
    // file on macOS and Windows.
    mockedList.mockResolvedValue([{ id: "u" }])
    msgs.sortBy.mockResolvedValue([{ id: "row" }])
    for (const filename of ["same.md", "same.md", "same (2).md", "Same.md"]) {
      mockedRender.mockReturnValueOnce({ content: filename, filename, mimeType: "text/markdown" })
    }
    await exportBatch({
      sessions: [session("a", "A"), session("b", "B"), session("c", "C"), session("d", "D")],
      format: "markdown",
      labels,
    })
    expect(mockZipFile.mock.calls.map(([name]) => name)).toEqual([
      "same.md",
      "same (2).md",
      "same (2) (2).md",
      "Same (3).md",
    ])
  })

  it("throws BatchExportEmptyError instead of writing an empty ZIP when all selected sessions have 0 messages (F1)", async () => {
    msgs.sortBy.mockResolvedValueOnce([])
    const { BatchExportEmptyError } = await import("./batch-export")
    await expect(
      exportBatch({
        sessions: [session("a", "A")],
        format: "markdown",
        labels,
      })
    ).rejects.toBeInstanceOf(BatchExportEmptyError)
    expect(mockGenerateAsync).not.toHaveBeenCalled()
  })

  it("aborts cleanly with BatchExportCancelledError when shouldContinue returns false (F10 / F25)", async () => {
    const { BatchExportCancelledError } = await import("./batch-export")
    await expect(
      exportBatch({
        sessions: [session("a", "A")],
        format: "markdown",
        labels,
        shouldContinue: () => false,
      })
    ).rejects.toBeInstanceOf(BatchExportCancelledError)
    expect(mockGenerateAsync).not.toHaveBeenCalled()
  })
})
