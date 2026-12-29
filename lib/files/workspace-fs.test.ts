import Ajv from "ajv"
import responseSchemas from "@/protocol/companion-response-schemas.json"
import { transport } from "@/lib/tauri"
import {
  abortWorkspaceFileUpload,
  commitWorkspaceFileUpload,
  copyWorkspaceEntry,
  createWorkspaceDir,
  deleteWorkspaceEntry,
  listWorkspaceDir,
  listWorkspaceDirPage,
  listGrantedWorkspaces,
  listWorkspaceRoots,
  isWorkspaceFileConflict,
  openWorkspaceFileUpload,
  readWorkspaceFile,
  readWorkspaceFileBase64,
  readWorkspaceFileChunk,
  readWorkspaceFileVersioned,
  renameWorkspaceEntry,
  restoreWorkspaceTrash,
  searchWorkspaceContent,
  statWorkspaceFile,
  trashWorkspaceEntry,
  writeWorkspaceFile,
  writeWorkspaceFileChecked,
  walkWorkspace,
  writeWorkspaceFileUploadChunk,
  WorkspaceFileConflictError,
} from "./workspace-fs"
import { grantedWorkspaceRoot, GrantedWorkspaceUnsupportedError } from "./granted-workspace"
import { CompanionError } from "@/lib/tauri/transport-companion"

afterEach(() => {
  jest.restoreAllMocks()
})

describe("searchWorkspaceContent", () => {
  it("forwards options and maps raw matches", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce([
      {
        rel_path: "src/a.ts",
        absolute_path: "/repo/src/a.ts",
        line: 2,
        column: 7,
        preview: "const needle = 2",
      },
    ])
    const out = await searchWorkspaceContent("/repo", "needle", {
      isRegex: true,
      caseSensitive: false,
      maxResults: 100,
    })
    expect(callSpy).toHaveBeenCalledWith("fs_search_content_workspace", {
      root: "/repo",
      query: "needle",
      isRegex: true,
      caseSensitive: false,
      maxResults: 100,
    })
    expect(out).toEqual([
      {
        relPath: "src/a.ts",
        absolutePath: "/repo/src/a.ts",
        line: 2,
        column: 7,
        preview: "const needle = 2",
      },
    ])
  })

  it("defaults options to undefined", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce([])
    await searchWorkspaceContent("/repo", "x")
    expect(callSpy).toHaveBeenCalledWith("fs_search_content_workspace", {
      root: "/repo",
      query: "x",
      isRegex: undefined,
      caseSensitive: undefined,
      maxResults: undefined,
    })
  })
})

describe("listWorkspaceDir", () => {
  it("maps raw entries and forwards root/relPath/includeIgnored", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce([
      {
        rel_path: "src",
        absolute_path: "/repo/src",
        is_dir: true,
        size: 0,
        mtime_ms: 111,
      },
      {
        rel_path: "src/a.ts",
        absolute_path: "/repo/src/a.ts",
        is_dir: false,
        size: 12,
      },
    ])
    const out = await listWorkspaceDir("/repo", "src", true)
    expect(callSpy).toHaveBeenCalledWith("fs_list_workspace_dir", {
      root: "/repo",
      relPath: "src",
      includeIgnored: true,
    })
    expect(out).toEqual([
      { relPath: "src", absolutePath: "/repo/src", isDir: true, size: 0, mtimeMs: 111 },
      {
        relPath: "src/a.ts",
        absolutePath: "/repo/src/a.ts",
        isDir: false,
        size: 12,
        mtimeMs: null,
      },
    ])
  })

  it("omits relPath/includeIgnored when not provided", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce([])
    await listWorkspaceDir("/repo")
    expect(callSpy).toHaveBeenCalledWith("fs_list_workspace_dir", {
      root: "/repo",
      relPath: undefined,
      includeIgnored: undefined,
    })
  })
})

describe("statWorkspaceFile", () => {
  it("maps an existing-file stat", async () => {
    const callSpy = jest
      .spyOn(transport, "call")
      .mockResolvedValueOnce({ exists: true, is_dir: false, size: 5, mtime_ms: 999 })
    const out = await statWorkspaceFile("/repo", "a.txt")
    expect(callSpy).toHaveBeenCalledWith("fs_stat_workspace_file", {
      root: "/repo",
      relPath: "a.txt",
    })
    expect(out).toEqual({ exists: true, isDir: false, size: 5, mtimeMs: 999 })
  })

  it("maps a missing path without throwing", async () => {
    jest.spyOn(transport, "call").mockResolvedValueOnce({ exists: false, is_dir: false, size: 0 })
    await expect(statWorkspaceFile("/repo", "nope")).resolves.toEqual({
      exists: false,
      isDir: false,
      size: 0,
      mtimeMs: null,
    })
  })
})

describe("read/write wrappers", () => {
  it("readWorkspaceFile forwards maxBytes and returns the content string", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce("hello")
    await expect(readWorkspaceFile("/repo", "a.txt", 1024)).resolves.toBe("hello")
    expect(callSpy).toHaveBeenCalledWith("fs_read_workspace_file", {
      root: "/repo",
      relPath: "a.txt",
      maxBytes: 1024,
    })
  })

  it("readWorkspaceFileBase64 hits the binary command with the cap", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce("QUJD")
    await expect(readWorkspaceFileBase64("/repo", "img.png", 512)).resolves.toBe("QUJD")
    expect(callSpy).toHaveBeenCalledWith("fs_read_workspace_file_base64", {
      root: "/repo",
      relPath: "img.png",
      maxBytes: 512,
    })
  })

  it("serializes the sensitive-file restriction to the native command", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce("QUJD")
    await readWorkspaceFileBase64("/repo", "img.png", undefined, false)
    expect(callSpy).toHaveBeenCalledWith("fs_read_workspace_file_base64", {
      root: "/repo",
      relPath: "img.png",
      allowSensitive: false,
    })
  })

  it("readWorkspaceFileChunk asks for one slice and returns it as sent", async () => {
    const chunk = { dataBase64: "QUJD", offset: 8, bytesRead: 3, size: 11, eof: true }
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce(chunk)
    await expect(readWorkspaceFileChunk("/repo", "big.bin", 8, 4)).resolves.toEqual(chunk)
    expect(callSpy).toHaveBeenCalledWith("fs_read_workspace_file_chunk", {
      root: "/repo",
      relPath: "big.bin",
      offset: 8,
      length: 4,
    })
    callSpy.mockResolvedValueOnce(chunk)
    await readWorkspaceFileChunk("/repo", "big.bin", 0, 4, false)
    expect(callSpy).toHaveBeenLastCalledWith(
      "fs_read_workspace_file_chunk",
      expect.objectContaining({ allowSensitive: false })
    )
  })

  it("writeWorkspaceFile stays unconditional and discards the host result", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce({
      sha256: "a".repeat(64),
      size: 4,
      mtimeMs: 123,
    })
    const result: Promise<void> = writeWorkspaceFile("/repo", "a.txt", "body")
    await expect(result).resolves.toBeUndefined()
    expect(callSpy).toHaveBeenCalledWith("fs_write_workspace_file", {
      root: "/repo",
      relPath: "a.txt",
      content: "body",
    })
  })

  it("readWorkspaceFileVersioned keeps the content and host version together", async () => {
    const version = { content: "你好", sha256: "a".repeat(64), size: 6, mtimeMs: null }
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce(version)
    await expect(readWorkspaceFileVersioned("/repo", "a.txt", 1024)).resolves.toEqual(version)
    expect(callSpy).toHaveBeenCalledWith("fs_read_workspace_file_versioned", {
      root: "/repo",
      relPath: "a.txt",
      maxBytes: 1024,
    })
  })
})

describe("writeWorkspaceFileChecked", () => {
  const hash = "a".repeat(64)
  const conflictMessage = `workspace_file_conflict:${JSON.stringify({ currentSha256: hash })}`

  it.each([{ expectedSha256: hash }, { expectAbsent: true as const }])(
    "passes the precondition and returns the written version: %j",
    async (precondition) => {
      const version = { sha256: "b".repeat(64), size: 4, mtimeMs: 123 }
      const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce(version)
      await expect(
        writeWorkspaceFileChecked("/repo", "a.txt", "body", precondition)
      ).resolves.toEqual(version)
      expect(callSpy).toHaveBeenCalledWith("fs_write_workspace_file", {
        root: "/repo",
        relPath: "a.txt",
        content: "body",
        ...precondition,
      })
    }
  )

  it.each([
    ["Tauri structured error", { code: "workspace_file_conflict", currentSha256: hash }],
    ["Tauri legacy string", conflictMessage],
    [
      "companion transport error",
      new CompanionError({
        code: "workspace_file_conflict",
        message: conflictMessage,
        retryable: false,
      }),
    ],
    [
      "companion problem document",
      {
        type: "https://cognia.dev/problems/workspace_file_conflict",
        title: "Conflict",
        status: 409,
        detail: conflictMessage,
        code: "workspace_file_conflict",
        requestId: "test-request",
        retryable: false,
        details: {},
      },
    ],
  ])("normalizes %s with the current hash", async (_name, rejection) => {
    jest.spyOn(transport, "call").mockRejectedValueOnce(rejection)
    const error = await writeWorkspaceFileChecked("/repo", "a.txt", "draft", {
      expectedSha256: "b".repeat(64),
    }).catch((caught: unknown) => caught)
    expect(isWorkspaceFileConflict(error)).toBe(true)
    expect(error).toBeInstanceOf(WorkspaceFileConflictError)
    expect(error).toMatchObject({ code: "workspace_file_conflict", currentSha256: hash })
  })

  it.each([
    { code: "workspace_file_conflict", currentSha256: null },
    'workspace_file_conflict:{"currentSha256":null}',
  ])("preserves a missing-file conflict: %j", async (rejection) => {
    jest.spyOn(transport, "call").mockRejectedValueOnce(rejection)
    await expect(
      writeWorkspaceFileChecked("/repo", "a.txt", "draft", { expectedSha256: hash })
    ).rejects.toMatchObject({ currentSha256: null })
  })

  it("preserves a conflict already normalized by a transport adapter", async () => {
    const conflict = new WorkspaceFileConflictError(hash)
    jest.spyOn(transport, "call").mockRejectedValueOnce(conflict)
    await expect(
      writeWorkspaceFileChecked("/repo", "a.txt", "draft", { expectedSha256: hash })
    ).rejects.toBe(conflict)
  })

  it.each([
    new Error("permission denied"),
    "workspace_file_conflict:invalid-json",
    "workspace_file_conflict:{}",
    'workspace_file_conflict:{"currentSha256":17}',
    { code: "workspace_file_conflict" },
  ])("preserves unknown or malformed errors without assuming absence: %j", async (rejection) => {
    jest.spyOn(transport, "call").mockRejectedValueOnce(rejection)
    const error = await writeWorkspaceFileChecked("/repo", "a.txt", "draft", {
      expectAbsent: true,
    }).catch((caught: unknown) => caught)
    expect(error).toBe(rejection)
    expect(isWorkspaceFileConflict(error)).toBe(false)
  })
})

describe("mutating wrappers", () => {
  it("createWorkspaceDir forwards root/relPath", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce(null)
    await createWorkspaceDir("/repo", "a/b")
    expect(callSpy).toHaveBeenCalledWith("fs_create_workspace_dir", {
      root: "/repo",
      relPath: "a/b",
    })
  })

  it("deleteWorkspaceEntry forwards recursive", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce(null)
    await deleteWorkspaceEntry("/repo", "a/b", true)
    expect(callSpy).toHaveBeenCalledWith("fs_delete_workspace_entry", {
      root: "/repo",
      relPath: "a/b",
      recursive: true,
    })
  })

  it("renameWorkspaceEntry forwards from/to", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce(null)
    await renameWorkspaceEntry("/repo", "a.txt", "b.txt")
    expect(callSpy).toHaveBeenCalledWith("fs_rename_workspace_entry", {
      root: "/repo",
      fromRelPath: "a.txt",
      toRelPath: "b.txt",
    })
  })

  it("copyWorkspaceEntry forwards from/to/recursive and normalizes skipped symlink metadata", async () => {
    const callSpy = jest
      .spyOn(transport, "call")
      .mockResolvedValueOnce({ skippedSymlinks: 2, skippedPaths: ["d/link1", "d/link2"] })
    await expect(copyWorkspaceEntry("/repo", "d", "d-copy", true)).resolves.toEqual({
      skippedSymlinks: 2,
      skippedPaths: ["d/link1", "d/link2"],
    })
    expect(callSpy).toHaveBeenCalledWith("fs_copy_workspace_entry", {
      root: "/repo",
      fromRelPath: "d",
      toRelPath: "d-copy",
      recursive: true,
    })
  })

  it("propagates transport rejections", async () => {
    jest.spyOn(transport, "call").mockRejectedValueOnce(new Error("path escapes workspace"))
    await expect(deleteWorkspaceEntry("/repo", "../evil")).rejects.toThrow("path escapes workspace")
  })
})

describe("verified workspace uploads (ADR-0262 S6)", () => {
  it("opens with the expected length and hash, and the options only when given", async () => {
    const callSpy = jest
      .spyOn(transport, "call")
      .mockResolvedValue({ handleId: "h1", path: "a.bin", expectedSize: 3, chunkBytes: 65536 })
    await openWorkspaceFileUpload("/repo", "a.bin", { expectedSize: 3, expectedSha256: "ab" })
    expect(callSpy).toHaveBeenLastCalledWith("fs_workspace_file_upload_open", {
      root: "/repo",
      relPath: "a.bin",
      expectedSize: 3,
      expectedHash: "ab",
    })
    await openWorkspaceFileUpload("/repo", ".env", {
      expectedSize: 3,
      expectedSha256: "ab",
      allowSensitive: true,
      replace: false,
    })
    expect(callSpy).toHaveBeenLastCalledWith("fs_workspace_file_upload_open", {
      root: "/repo",
      relPath: ".env",
      expectedSize: 3,
      expectedHash: "ab",
      allowSensitive: true,
      replace: false,
    })
  })

  it("sends each slice as base64 with its own SHA-256", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce(3)
    await expect(
      writeWorkspaceFileUploadChunk("h1", 0, new TextEncoder().encode("abc"))
    ).resolves.toBe(3)
    expect(callSpy).toHaveBeenCalledWith("fs_workspace_file_upload_write_chunk", {
      handleId: "h1",
      offset: 0,
      dataBase64: "YWJj",
      chunkHash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    })
  })

  it("commits to the verified hash and aborts by handle", async () => {
    const callSpy = jest
      .spyOn(transport, "call")
      .mockResolvedValueOnce("ba78")
      .mockResolvedValueOnce(null)
    await expect(commitWorkspaceFileUpload("h1")).resolves.toBe("ba78")
    await abortWorkspaceFileUpload("h1")
    expect(callSpy.mock.calls).toEqual([
      ["fs_workspace_file_upload_commit", { handleId: "h1" }],
      ["fs_workspace_file_upload_abort", { handleId: "h1" }],
    ])
  })
})

describe("listWorkspaceRoots", () => {
  it("returns the roots the Host reports", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce({
      roots: [{ path: "/srv/workspaces", source: "headless-workspaces-dir" }],
    })
    await expect(listWorkspaceRoots()).resolves.toEqual([
      { path: "/srv/workspaces", source: "headless-workspaces-dir" },
    ])
    expect(callSpy).toHaveBeenCalledWith("fs_workspace_roots")
  })

  it("resolves empty instead of throwing when the Host does not know the command", async () => {
    // A Host predating this command answers `unknown_command`. That is "this
    // Host did not say", not "nothing is browsable", and the picker still has a
    // fallback starting path to fall back to, so a throw here would turn an old
    // Host into a dead dialog.
    jest.spyOn(transport, "call").mockRejectedValueOnce(
      Object.assign(new Error("unknown command"), {
        code: "unknown_command",
        retryable: false,
      })
    )
    await expect(listWorkspaceRoots()).resolves.toEqual([])
  })

  it("drops entries that are not a usable root", async () => {
    jest.spyOn(transport, "call").mockResolvedValueOnce({
      roots: [
        { path: "/srv/ok", source: "desktop-project" },
        { path: "", source: "desktop-project" },
        { path: "/srv/unknown", source: "something-else" },
        null,
      ],
    })
    await expect(listWorkspaceRoots()).resolves.toEqual([
      { path: "/srv/ok", source: "desktop-project" },
    ])
  })

  it("tolerates a response that is not the report shape", async () => {
    jest.spyOn(transport, "call").mockResolvedValueOnce(null)
    await expect(listWorkspaceRoots()).resolves.toEqual([])
  })
})

// ADR-0245: a restricted paired device names a granted workspace by id; the
// Host refuses any request from it that names a `root`.
describe("granted workspace roots", () => {
  const granted = grantedWorkspaceRoot("ws-a")

  it("sends every workspace file command the id instead of a root", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValue({
      items: [],
      total: 0,
      truncated: false,
      exists: false,
      is_dir: false,
      size: 0,
      skippedSymlinks: 0,
      skippedPaths: [],
    })
    callSpy.mockResolvedValueOnce([])
    await listWorkspaceDir(granted, "src")
    await listWorkspaceDirPage(granted, { relPath: "src" })
    await statWorkspaceFile(granted, "a.ts")
    callSpy.mockResolvedValueOnce([])
    await searchWorkspaceContent(granted, "needle")
    await readWorkspaceFile(granted, "a.ts")
    await readWorkspaceFileVersioned(granted, "a.ts")
    await readWorkspaceFileBase64(granted, "a.png")
    await readWorkspaceFileChunk(granted, "a.bin", 0, 10)
    await writeWorkspaceFile(granted, "a.ts", "x")
    await writeWorkspaceFileChecked(granted, "a.ts", "x", { expectAbsent: true })
    await createWorkspaceDir(granted, "dir")
    await deleteWorkspaceEntry(granted, "dir", true)
    await trashWorkspaceEntry(granted, "a.ts")
    await restoreWorkspaceTrash(granted, "wstrash_1")
    await renameWorkspaceEntry(granted, "a.ts", "b.ts")
    await copyWorkspaceEntry(granted, "b.ts", "c.ts")

    expect(callSpy).toHaveBeenCalledTimes(16)
    for (const [command, args] of callSpy.mock.calls) {
      expect([command, args]).toEqual([command, expect.objectContaining({ workspaceId: "ws-a" })])
      expect(args).not.toHaveProperty("root")
    }
  })

  it("refuses the walk and uploads before anything is sent", async () => {
    const callSpy = jest.spyOn(transport, "call")
    await expect(walkWorkspace(granted)).rejects.toBeInstanceOf(GrantedWorkspaceUnsupportedError)
    await expect(
      openWorkspaceFileUpload(granted, "a.bin", { expectedSize: 1, expectedSha256: "a" })
    ).rejects.toBeInstanceOf(GrantedWorkspaceUnsupportedError)
    expect(callSpy).not.toHaveBeenCalled()
  })
})

describe("listGrantedWorkspaces", () => {
  const validate = new Ajv({ strict: false }).compile({
    ...responseSchemas.commands.fs_workspace_roots,
    $defs: responseSchemas.$defs,
  })

  it("reads a restricted device's grants from the roots report", async () => {
    const report = {
      roots: [],
      grantedWorkspaces: [
        { workspaceId: "ws-a", displayName: "Alpha", capabilities: ["files.read", "files.write"] },
        { workspaceId: "ws-b", displayName: "Beta", capabilities: ["sessions.read"] },
      ],
    }
    // The published contract accepts it off desktop.
    expect(validate(report)).toBe(true)
    expect(validate({ roots: [], grantedWorkspaces: [{ workspaceId: "ws-a" }] })).toBe(false)
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce(report)
    await expect(listGrantedWorkspaces()).resolves.toEqual(report.grantedWorkspaces)
    expect(callSpy).toHaveBeenCalledWith("fs_workspace_roots")
  })

  it("is null for a device that browses by root", async () => {
    const report = { roots: [{ path: "/srv/w", source: "headless-workspaces-dir" }] }
    expect(validate(report)).toBe(true)
    jest.spyOn(transport, "call").mockResolvedValueOnce(report)
    await expect(listGrantedWorkspaces()).resolves.toBeNull()
  })

  it("throws when the Host cannot be asked: a restricted device has no fallback", async () => {
    jest.spyOn(transport, "call").mockRejectedValueOnce(new Error("offline"))
    await expect(listGrantedWorkspaces()).rejects.toThrow("offline")
  })
})

describe("published workspace version response contracts", () => {
  it.each([
    ["fs_write_workspace_file", { sha256: "a".repeat(64), size: 4, mtimeMs: null }],
    [
      "fs_read_workspace_file_versioned",
      { content: "text", sha256: "a".repeat(64), size: 4, mtimeMs: 123 },
    ],
  ] as const)("accepts the complete %s result off desktop", (command, result) => {
    const validate = new Ajv({ strict: false }).compile({
      ...responseSchemas.commands[command],
      $defs: responseSchemas.$defs,
    })
    expect(validate(result)).toBe(true)
    expect(validate(null)).toBe(false)
    expect(validate({ ...result, mtimeMs: undefined })).toBe(false)
    expect(validate({ ...result, mtime_ms: result.mtimeMs })).toBe(false)
  })
})

describe("pinned callTransport override", () => {
  it("routes readWorkspaceFile and statWorkspaceFile through an explicit transport", async () => {
    const defaultSpy = jest.spyOn(transport, "call")
    const pinnedCall = jest
      .fn()
      .mockResolvedValueOnce("pinned-content")
      .mockResolvedValueOnce({ exists: true, is_dir: false, size: 14, mtime_ms: 9 })
    const pinned = { call: pinnedCall }

    await expect(readWorkspaceFile("/repo", "pnpm-lock.yaml", undefined, pinned)).resolves.toBe(
      "pinned-content"
    )
    await expect(statWorkspaceFile("/repo", "pnpm-lock.yaml", pinned)).resolves.toEqual({
      exists: true,
      isDir: false,
      size: 14,
      mtimeMs: 9,
    })
    expect(pinnedCall).toHaveBeenCalledTimes(2)
    expect(defaultSpy).not.toHaveBeenCalled()
  })
})

describe("managed workspace trash wrappers and schemas (G07)", () => {
  it("stages into workspace trash, restores by trashId, and validates published response schemas", async () => {
    const receipt = {
      trashId: "wstrash_1000_1_1",
      root: "/repo",
      relPath: "src/old.ts",
      isDir: false,
      trashedAtMs: 1_000,
    }
    const restored = { relPath: "src/old.ts", isDir: false }
    const callSpy = jest
      .spyOn(transport, "call")
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(restored)

    await expect(trashWorkspaceEntry("/repo", "src/old.ts")).resolves.toEqual(receipt)
    expect(callSpy).toHaveBeenNthCalledWith(1, "fs_trash_workspace_entry", {
      root: "/repo",
      relPath: "src/old.ts",
    })

    await expect(restoreWorkspaceTrash("/repo", receipt.trashId)).resolves.toEqual(restored)
    expect(callSpy).toHaveBeenNthCalledWith(2, "fs_restore_workspace_trash", {
      root: "/repo",
      trashId: "wstrash_1000_1_1",
    })

    const validateTrash = new Ajv({ strict: false }).compile({
      ...responseSchemas.commands.fs_trash_workspace_entry,
      $defs: responseSchemas.$defs,
    })
    const validateRestore = new Ajv({ strict: false }).compile({
      ...responseSchemas.commands.fs_restore_workspace_trash,
      $defs: responseSchemas.$defs,
    })
    expect(validateTrash(receipt)).toBe(true)
    expect(validateTrash({ ...receipt, trashId: "short" })).toBe(false)
    expect(validateRestore(restored)).toBe(true)
  })
})

describe("listWorkspaceDirPage (G09)", () => {
  it("pages bounded workspace directory listings and validates WorkspaceDirPage schema", async () => {
    const rawPage = {
      items: [
        {
          rel_path: "a.ts",
          absolute_path: "/repo/a.ts",
          is_dir: false,
          size: 10,
          mtime_ms: 5,
        },
      ],
      total: 5_200,
      truncated: true,
      nextPageToken: "o5000",
    }
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce(rawPage)
    const page = await listWorkspaceDirPage("/repo", {
      relPath: "pkg",
      pageSize: 5_000,
      pageToken: "o0",
    })
    expect(callSpy).toHaveBeenCalledWith("fs_list_workspace_dir_page", {
      root: "/repo",
      relPath: "pkg",
      includeIgnored: undefined,
      pageSize: 5_000,
      pageToken: "o0",
    })
    expect(page).toEqual({
      items: [{ relPath: "a.ts", absolutePath: "/repo/a.ts", isDir: false, size: 10, mtimeMs: 5 }],
      total: 5_200,
      truncated: true,
      nextPageToken: "o5000",
    })

    const validate = new Ajv({ strict: false }).compile({
      ...responseSchemas.commands.fs_list_workspace_dir_page,
      $defs: responseSchemas.$defs,
    })
    expect(validate(rawPage)).toBe(true)
  })
})

describe("uploadWorkspaceFileVerified and readWorkspaceFileVerified", () => {
  it("uploads verified chunks and aborts the handle on write failure", async () => {
    const { uploadWorkspaceFileVerified } = await import("./workspace-fs")
    const chunks: Uint8Array[] = []
    const abort = jest.fn(async () => undefined)
    const digest = "a".repeat(64)

    const verified = await uploadWorkspaceFileVerified({
      root: "/repo",
      relPath: "out.bin",
      bytes: new Uint8Array([1, 2, 3, 4, 5]),
      expectedSha256: digest,
      io: {
        open: async () => ({ handleId: "h-1", path: "out.bin", expectedSize: 5, chunkBytes: 2 }),
        write: async (_h, offset, slice) => {
          chunks.push(new Uint8Array(slice))
          return offset + slice.byteLength
        },
        commit: async () => digest.toUpperCase(),
        abort,
      },
    })
    expect(verified).toBe(digest)
    expect(chunks).toHaveLength(3)
    expect(abort).not.toHaveBeenCalled()

    await expect(
      uploadWorkspaceFileVerified({
        root: "/repo",
        relPath: "out.bin",
        bytes: new Uint8Array([1, 2]),
        expectedSha256: digest,
        io: {
          open: async () => ({ handleId: "h-2", path: "out.bin", expectedSize: 2, chunkBytes: 2 }),
          write: async () => 1,
          commit: async () => digest,
          abort,
        },
      })
    ).rejects.toThrow("different byte count")
    expect(abort).toHaveBeenCalledWith("h-2")
  })

  it("reads chunks and throws WorkspaceFileSourceChangedError if the file version drifts", async () => {
    const { readWorkspaceFileVerified, WorkspaceFileSourceChangedError } =
      await import("./workspace-fs")
    const { encodeBase64 } = await import("@cognia/plugin-contract/lib/share/encoding")

    const ok = await readWorkspaceFileVerified({
      root: "/repo",
      relPath: "a.bin",
      expectedSize: 4,
      readChunk: async () => ({
        dataBase64: encodeBase64(new Uint8Array([10, 20, 30, 40])),
        offset: 0,
        bytesRead: 4,
        size: 4,
        eof: true,
        version: "v1",
      }),
    })
    expect(ok).toEqual(new Uint8Array([10, 20, 30, 40]))

    await expect(
      readWorkspaceFileVerified({
        root: "/repo",
        relPath: "a.bin",
        expectedSize: 4,
        readChunk: async () => ({
          dataBase64: encodeBase64(new Uint8Array([10, 20])),
          offset: 0,
          bytesRead: 2,
          size: 2,
          eof: true,
          version: "v2",
        }),
      })
    ).rejects.toBeInstanceOf(WorkspaceFileSourceChangedError)
  })
})
