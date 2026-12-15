import * as XLSX from "xlsx"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import {
  __resetDeliverableScopesForTesting,
  openDeliverableTurnScope,
} from "@/lib/execution/deliverables"
import type { RunFileUploadIo } from "@/lib/execution/run-file-inputs"
import { authorizeAndStageChildFileInputs, promoteChildDeliverablesToParent } from "./file-handoff"

function makeMemoryIo() {
  const files = new Map<string, Uint8Array>()
  const pending = new Map<string, { relPath: string; chunks: Uint8Array[] }>()
  let seq = 0
  const io: RunFileUploadIo = {
    open: async (_root, relPath, opts) => {
      const handleId = `h-${++seq}`
      pending.set(handleId, { relPath, chunks: [] })
      return { handleId, path: relPath, expectedSize: opts.expectedSize, chunkBytes: 64 }
    },
    write: async (handleId, offset, bytes) => {
      pending.get(handleId)!.chunks.push(new Uint8Array(bytes))
      return offset + bytes.byteLength
    },
    commit: async (handleId) => {
      const entry = pending.get(handleId)!
      pending.delete(handleId)
      const total = entry.chunks.reduce((s, c) => s + c.byteLength, 0)
      const merged = new Uint8Array(total)
      let pos = 0
      for (const c of entry.chunks) {
        merged.set(c, pos)
        pos += c.byteLength
      }
      files.set(entry.relPath, merged)
      return bytesToHex(sha256(merged))
    },
    abort: async () => undefined,
  }
  return { io, files }
}

describe("lib/ai/agent/execution/delegation/file-handoff", () => {
  afterEach(() => __resetDeliverableScopesForTesting())

  it("stages authorized inputFiles into the child run directory and clamps permission under plan ceiling", async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])
    const hash = bytesToHex(sha256(bytes))
    const { io, files } = makeMemoryIo()

    const res = await authorizeAndStageChildFileInputs({
      parentSessionId: "parent-1",
      parentExecutionRunId: "exec-parent-1",
      childRunId: "child-run-9",
      cwd: "/tmp/ws",
      prompt: "Analyze workbook",
      inputFiles: [{ assetId: "asset-xlsx", permission: "deliver" }],
      parentCeiling: { permissionMode: "plan" },
      deps: {
        getMetadata: async () => ({
          assetId: "asset-xlsx",
          sessionId: "parent-1",
          filename: "q1.xlsx",
          mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          byteSize: bytes.byteLength,
          contentHash: hash,
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
          temporary: false,
          sourceAvailable: true,
        }),
        listMessages: async () => [],
        authorizeRead: async () => true,
        loadBytes: async () => bytes,
        io,
      },
    })

    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error("expected ok")
    // Clamped from deliver -> read because parent ceiling is plan mode.
    expect(res.items[0].permission).toBe("read")
    expect(res.allowChildRelayIds).toEqual([])
    expect(files.get(".cognia/inbound-inputs/child-run-9/q1.xlsx")).toEqual(bytes)
    expect(res.prompt).toContain(".cognia/inbound-inputs/child-run-9/q1.xlsx")
    expect(res.prompt).toContain("Analyze workbook")
  })

  it("refuses withheld or missing assets before launching the child", async () => {
    const denied = await authorizeAndStageChildFileInputs({
      parentSessionId: "parent-1",
      childRunId: "child-1",
      cwd: "/tmp/ws",
      prompt: "Do work",
      inputFiles: [{ assetId: "secret-asset" }],
      deps: {
        getMetadata: async () => ({
          assetId: "secret-asset",
          sessionId: "parent-1",
          filename: "private.xlsx",
          mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          byteSize: 4,
          contentHash: "a".repeat(64),
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
          temporary: false,
          sourceAvailable: true,
        }),
        listMessages: async () => [],
        authorizeRead: async () => false,
      },
    })
    expect(denied).toMatchObject({ ok: false })
  })

  it("promotes child deliverables onto the parent's open deliverable scope for explicit relay", async () => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["A"], [1]]), "Sheet1")
    const rawBuf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer
    const bytes = new Uint8Array(rawBuf)
    const hash = bytesToHex(sha256(bytes))
    const parentScope = openDeliverableTurnScope({
      sessionId: "parent-1",
      executionRunId: "exec-parent-1",
      getAsset: async (_sid, assetId) => ({
        assetId,
        sessionId: "parent-1",
        filename: "out.xlsx",
        mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        byteSize: bytes.byteLength,
        contentHash: hash,
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        temporary: false,
        blob: new Blob([bytes]),
      }),
    })

    promoteChildDeliverablesToParent("parent-1", "exec-parent-1", [
      {
        assetId: "child-deliv-1",
        sessionId: "parent-1",
        filename: "out.xlsx",
        mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        byteSize: bytes.byteLength,
        sha256: hash,
        permission: "deliver",
      },
    ])

    const relayed = await parentScope.register({ assetId: "child-deliv-1" })
    expect(relayed).toMatchObject({ ok: true, deliverable: { assetId: "child-deliv-1" } })
  })
})
