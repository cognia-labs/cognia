import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import { encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import { __resetDeliverableScopesForTesting, openDeliverableTurnScope } from "./deliverables"
import {
  buildDeliverableManifestEntries,
  DELIVER_FILE_TOOL_NAME,
  isDeliverableBuiltinTool,
  runDeliverableBuiltinTool,
} from "./deliverable-agent-tool"

describe("lib/execution/deliverable-agent-tool", () => {
  afterEach(() => __resetDeliverableScopesForTesting())

  it("advertises deliver_file schema and dispatches into the open turn scope", async () => {
    expect(isDeliverableBuiltinTool(DELIVER_FILE_TOOL_NAME)).toBe(true)
    expect(isDeliverableBuiltinTool("other")).toBe(false)
    expect(buildDeliverableManifestEntries()).toHaveLength(1)

    const bytes = new TextEncoder().encode("a,b\n1,2\n")
    openDeliverableTurnScope({
      sessionId: "s-tool",
      executionRunId: "r-tool",
      cwd: "/tmp/ws",
      io: {
        stat: async () => ({
          exists: true,
          isDir: false,
          isSymlink: false,
          size: bytes.byteLength,
          mtimeMs: 1,
        }),
        readChunk: async () => ({
          dataBase64: encodeBase64(bytes),
          offset: 0,
          bytesRead: bytes.byteLength,
          size: bytes.byteLength,
          eof: true,
          version: "v1",
        }),
      },
      putAsset: async (input) => ({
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
      }),
    })

    const res = await runDeliverableBuiltinTool(
      { path: "result.csv", caption: "CSV export" },
      { sessionId: "s-tool", executionRunId: "r-tool" }
    )
    expect(res).toMatchObject({
      ok: true,
      deliverable: {
        filename: "result.csv",
        mediaType: "text/csv",
        caption: "CSV export",
      },
    })
  })

  it("fails closed when no scope is open or unexpected arguments are passed", async () => {
    expect(
      await runDeliverableBuiltinTool({ path: "a.csv" }, { sessionId: "no-scope" })
    ).toMatchObject({ ok: false, code: "scope_unavailable" })

    openDeliverableTurnScope({ sessionId: "s-args", executionRunId: "r-args" })
    expect(
      await runDeliverableBuiltinTool({ path: "a.csv", extra: true }, { sessionId: "s-args" })
    ).toMatchObject({ ok: false, code: "invalid_arguments" })
  })
})
