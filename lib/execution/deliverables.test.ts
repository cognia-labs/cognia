import * as XLSX from "xlsx"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import { encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import {
  __resetDeliverableScopesForTesting,
  findDeliverableTurnScope,
  openDeliverableTurnScope,
  validateDeliverableContainer,
  type DeliverableWorkspaceIo,
} from "./deliverables"

function makeRealXlsxBytes(
  rows: unknown[][] = [
    ["Item", "Total"],
    ["Widget", 100],
  ]
): Uint8Array<ArrayBuffer> {
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Sheet1")
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer
  return new Uint8Array(buf)
}

function makeWorkspaceIo(
  files: Record<string, { bytes: Uint8Array; isSymlink?: boolean; isDir?: boolean }>
): DeliverableWorkspaceIo {
  return {
    stat: jest.fn(async (_root, relPath) => {
      const entry = files[relPath]
      if (!entry) return { exists: false, isDir: false, isSymlink: false, size: 0, mtimeMs: null }
      return {
        exists: true,
        isDir: Boolean(entry.isDir),
        isSymlink: Boolean(entry.isSymlink),
        size: entry.bytes.byteLength,
        mtimeMs: 1,
      }
    }),
    readChunk: jest.fn(async (_root, relPath, offset, length) => {
      const entry = files[relPath]
      if (!entry) throw new Error("ENOENT")
      const slice = entry.bytes.subarray(offset, offset + length)
      return {
        dataBase64: encodeBase64(slice),
        offset,
        bytesRead: slice.byteLength,
        size: entry.bytes.byteLength,
        eof: offset + slice.byteLength >= entry.bytes.byteLength,
        version: "v1",
      }
    }),
  }
}

describe("lib/execution/deliverables", () => {
  afterEach(() => __resetDeliverableScopesForTesting())

  it("freezes a verified workspace xlsx into SessionAsset and deduplicates identical calls", async () => {
    const zipBytes = makeRealXlsxBytes()
    const stored = new Map<string, Uint8Array>()
    const scope = openDeliverableTurnScope({
      sessionId: "sess-1",
      executionRunId: "run-1",
      cwd: "/tmp/ws",
      originConversationKey: "telegram:bot:42",
      io: makeWorkspaceIo({ "out/summary.xlsx": { bytes: zipBytes } }),
      extractText: async () => ({ text: "Sheet1\nItem,Total\nWidget,100" }),
      putAsset: jest.fn(async (input) => {
        const bytes = new Uint8Array(await input.blob.arrayBuffer())
        stored.set(input.assetId, bytes)
        return {
          assetId: input.assetId,
          sessionId: input.sessionId,
          filename: input.filename,
          mediaType: input.mediaType,
          byteSize: bytes.byteLength,
          contentHash: bytesToHex(sha256(bytes)),
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
          temporary: false,
        }
      }),
    })

    expect(findDeliverableTurnScope("sess-1", "run-1")).toBe(scope)

    const first = await scope.register({ path: "out/summary.xlsx", caption: "Updated Q1 sheet" })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("expected ok")
    expect(first.deliverable).toMatchObject({
      sessionId: "sess-1",
      filename: "summary.xlsx",
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      byteSize: zipBytes.byteLength,
      sha256: bytesToHex(sha256(zipBytes)),
      permission: "deliver",
      caption: "Updated Q1 sheet",
      provenance: {
        sourceRunId: "run-1",
        originConversationKey: "telegram:bot:42",
      },
    })
    expect(stored.get(first.deliverable.assetId)).toEqual(zipBytes)

    const dup = await scope.register({ path: "out/summary.xlsx" })
    expect(dup).toMatchObject({ ok: true, deduplicated: true })
    expect(scope.deliverables()).toHaveLength(1)

    scope.close()
    expect(findDeliverableTurnScope("sess-1", "run-1")).toBeUndefined()
  })

  it("refuses path traversal, sensitive paths, symlinks, invalid xlsx stubs, and PII leaks", async () => {
    const fakeTextAsXlsx = new TextEncoder().encode("/tmp/ws/output.xlsx")
    const fakeZipStub = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9])
    const validXlsx = makeRealXlsxBytes()
    const scope = openDeliverableTurnScope({
      sessionId: "sess-2",
      executionRunId: "run-2",
      cwd: "/tmp/ws",
      io: makeWorkspaceIo({
        "link.xlsx": { bytes: validXlsx, isSymlink: true },
        "stub.xlsx": { bytes: fakeTextAsXlsx },
        "fake-zip.xlsx": { bytes: fakeZipStub },
        "leaking.xlsx": { bytes: validXlsx },
      }),
      extractText: async (_bytes, filename) =>
        filename === "leaking.xlsx"
          ? { text: "Contact me at 13812345678 or secret@example.com" }
          : { text: "safe" },
    })

    expect(await scope.register({ path: "../escape.xlsx" })).toMatchObject({
      ok: false,
      code: "invalid_path",
    })
    expect(await scope.register({ path: ".env.local" })).toMatchObject({
      ok: false,
      code: "sensitive_path",
    })
    expect(await scope.register({ path: "link.xlsx" })).toMatchObject({
      ok: false,
      code: "symlink_refused",
    })
    expect(await scope.register({ path: "stub.xlsx" })).toMatchObject({
      ok: false,
      code: "invalid_file_format",
    })
    expect(await scope.register({ path: "fake-zip.xlsx" })).toMatchObject({
      ok: false,
      code: "invalid_file_format",
    })
    expect(await scope.register({ path: "leaking.xlsx" })).toMatchObject({
      ok: false,
      code: "pii_blocked",
    })
    expect(scope.deliverables()).toEqual([])
  })

  it("allows relaying an explicitly authorized child assetId and rejects unauthorized ones", async () => {
    const zipBytes = makeRealXlsxBytes([["Col"], [42]])
    const digest = bytesToHex(sha256(zipBytes))
    const scope = openDeliverableTurnScope({
      sessionId: "parent-sess",
      executionRunId: "parent-run",
      getAsset: jest.fn(async (_sid, assetId) =>
        assetId === "child-asset-1"
          ? {
              assetId,
              sessionId: "parent-sess",
              filename: "child-out.xlsx",
              mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              byteSize: zipBytes.byteLength,
              contentHash: digest,
              revision: 1,
              createdAt: 1,
              updatedAt: 1,
              temporary: false,
              blob: new Blob([zipBytes]),
            }
          : undefined
      ),
    })

    expect(await scope.register({ assetId: "child-asset-1" })).toMatchObject({
      ok: false,
      code: "unauthorized_asset",
    })

    scope.allowRelayAsset("child-asset-1")
    const relayed = await scope.register({ assetId: "child-asset-1" })
    expect(relayed).toMatchObject({
      ok: true,
      deliverable: {
        assetId: "child-asset-1",
        filename: "child-out.xlsx",
        sha256: digest,
        permission: "deliver",
      },
    })
  })

  it("validates container headers for PDF and PNG as well", () => {
    expect(validateDeliverableContainer("a.pdf", new TextEncoder().encode("not a pdf"))).toContain(
      "type_mismatch"
    )
    expect(validateDeliverableContainer("a.pdf", new TextEncoder().encode("%PDF-1.7"))).toBeNull()
    expect(validateDeliverableContainer("a.png", new Uint8Array([1, 2, 3]))).toContain("PNG")
  })
})
