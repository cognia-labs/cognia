import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import type { FileHandoffItem } from "@/types/execution/file-handoff"
import {
  formatRunFileInputsSection,
  placeRunFileInputs,
  prependRunFileInputsToPrompt,
  RUN_INPUTS_IGNORE_FILE,
  RunFileInputsError,
  sanitizeRunInputFilename,
  stageRunFileInputs,
  type RunFileUploadIo,
} from "./run-file-inputs"

function makeItem(bytes: Uint8Array, overrides: Partial<FileHandoffItem> = {}): FileHandoffItem {
  return {
    assetId: "asset-1",
    sessionId: "sess-1",
    filename: "report.xlsx",
    mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    byteSize: bytes.byteLength,
    sha256: bytesToHex(sha256(bytes)),
    permission: "read",
    ...overrides,
  }
}

function makeMemoryIo() {
  const files = new Map<string, Uint8Array>()
  const pending = new Map<
    string,
    { relPath: string; chunks: Uint8Array[]; expectedSha256: string }
  >()
  let seq = 0
  const io: RunFileUploadIo = {
    open: jest.fn(async (_root, relPath, opts) => {
      const handleId = `h-${++seq}`
      pending.set(handleId, {
        relPath,
        chunks: [],
        expectedSha256: opts.expectedSha256,
      })
      return {
        handleId,
        path: relPath,
        expectedSize: opts.expectedSize,
        chunkBytes: 4,
      }
    }),
    write: jest.fn(async (handleId, offset, bytes) => {
      const entry = pending.get(handleId)
      if (!entry) throw new Error("missing handle")
      entry.chunks.push(new Uint8Array(bytes))
      return offset + bytes.byteLength
    }),
    commit: jest.fn(async (handleId) => {
      const entry = pending.get(handleId)
      if (!entry) throw new Error("missing handle")
      pending.delete(handleId)
      const total = entry.chunks.reduce((sum, c) => sum + c.byteLength, 0)
      const merged = new Uint8Array(total)
      let pos = 0
      for (const c of entry.chunks) {
        merged.set(c, pos)
        pos += c.byteLength
      }
      files.set(entry.relPath, merged)
      return bytesToHex(sha256(merged))
    }),
    abort: jest.fn(async (handleId) => {
      pending.delete(handleId)
    }),
  }
  return { io, files }
}

describe("lib/execution/run-file-inputs", () => {
  it("sanitizes dangerous filenames and isolates duplicate names per run", () => {
    expect(sanitizeRunInputFilename("../../etc/passwd", 0)).toBe("passwd")
    expect(sanitizeRunInputFilename("CON.xlsx", 0)).toBe("_CON.xlsx")
    expect(sanitizeRunInputFilename("   ", 2)).toBe("file-3")

    const bytes = new TextEncoder().encode("xlsx-bytes")
    const placements = placeRunFileInputs("run:tg/42", [
      makeItem(bytes, { assetId: "a1", filename: "budget.xlsx" }),
      makeItem(bytes, { assetId: "a2", filename: "budget.xlsx" }),
    ])
    expect(placements.map((p) => p.relPath)).toEqual([
      ".cognia/inbound-inputs/run_tg_42/budget.xlsx",
      ".cognia/inbound-inputs/run_tg_42/budget-2.xlsx",
    ])
  })

  it("stages verified bytes in chunks and writes .gitignore", async () => {
    const { io, files } = makeMemoryIo()
    const payload = new TextEncoder().encode("PK\x03\x04workbook-body")
    const item = makeItem(payload, { filename: "q1.xlsx" })

    const staged = await stageRunFileInputs({
      runId: "run-99",
      root: "/tmp/ws",
      inputs: [item],
      loadBytes: async () => payload,
      io,
    })

    expect(staged).toHaveLength(1)
    expect(staged[0].relPath).toBe(".cognia/inbound-inputs/run-99/q1.xlsx")
    expect(files.get(".cognia/inbound-inputs/run-99/q1.xlsx")).toEqual(payload)
    expect(new TextDecoder().decode(files.get(RUN_INPUTS_IGNORE_FILE))).toBe("*\n")

    const section = formatRunFileInputsSection(staged)
    expect(section).toContain(".cognia/inbound-inputs/run-99/q1.xlsx")
    expect(section).toContain("deliver_file")

    const prompt = prependRunFileInputsToPrompt("Please sum column B", staged)
    expect(typeof prompt).toBe("string")
    expect(prompt as string).toContain("<cognia_context_")
    expect(prompt as string).toContain("Please sum column B")
  })

  it("refuses tampered bytes whose SHA-256 does not match the handoff item", async () => {
    const { io } = makeMemoryIo()
    const payload = new TextEncoder().encode("original")
    const tampered = new TextEncoder().encode("tampered")
    const item = makeItem(payload)

    await expect(
      stageRunFileInputs({
        runId: "run-bad",
        root: "/tmp/ws",
        inputs: [item],
        loadBytes: async () => tampered,
        io,
      })
    ).rejects.toMatchObject({ name: "RunFileInputsError", code: "digest_mismatch" })
  })

  it("refuses missing working directory", async () => {
    const payload = new TextEncoder().encode("x")
    await expect(
      stageRunFileInputs({
        runId: "r1",
        root: undefined,
        inputs: [makeItem(payload)],
        loadBytes: async () => payload,
      })
    ).rejects.toBeInstanceOf(RunFileInputsError)
  })
})
