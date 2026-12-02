import { FilesBackendError } from "@/lib/files-library/ops"

import { TeamFilesClient } from "./client"
import {
  freeTeamPath,
  numberedTeamName,
  saveToTeamFiles,
  TEAM_FILES_SAVE_MAX_BYTES,
  teamSavePath,
} from "./save"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"
const bytesOf = (text: string) => new TextEncoder().encode(text)
const text = (bytes: Uint8Array | null) => new TextDecoder().decode(bytes!)

function setup() {
  const server = new FakeTeamFilesServer({ orgId: ORG, workspaces: [{ id: WS, name: "Design" }] })
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  return { server, client }
}

const codeOf = async (call: () => unknown) => {
  const error = await Promise.resolve()
    .then(call)
    .catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(FilesBackendError)
  return (error as FilesBackendError).code
}

describe("teamSavePath", () => {
  it("joins a trimmed name onto the folder", () => {
    expect(teamSavePath("Docs", "  plan.pdf ")).toBe("Docs/plan.pdf")
    expect(teamSavePath("", "plan.pdf")).toBe("plan.pdf")
  })

  it("refuses an empty name, a slash, a backslash and a dot segment", async () => {
    for (const name of ["", "   ", "a/b", "a\\b", ".."]) {
      expect(await codeOf(() => teamSavePath("Docs", name))).toBe("team_files_bad_name")
    }
  })
})

describe("numberedTeamName", () => {
  it("numbers before the extension, or at the end without one", () => {
    expect(numberedTeamName("report.pdf", 2)).toBe("report (2).pdf")
    expect(numberedTeamName("archive.tar.gz", 1)).toBe("archive.tar (1).gz")
    expect(numberedTeamName("README", 3)).toBe("README (3)")
    expect(numberedTeamName(".env", 1)).toBe(".env (1)")
  })
})

describe("freeTeamPath", () => {
  it("finds the first numbered name that holds nothing", async () => {
    const { server, client } = setup()
    server.seed(WS, "Docs/a.txt", bytesOf("0"))
    server.seed(WS, "Docs/a (1).txt", bytesOf("1"))
    await expect(freeTeamPath(client, WS, "Docs/a.txt")).resolves.toBe("Docs/a (2).txt")
    await expect(freeTeamPath(client, WS, "b.txt")).resolves.toBe("b (1).txt")
  })
})

describe("saveToTeamFiles", () => {
  const read =
    (content: string, type = "text/plain") =>
    async () =>
      new Blob([content], { type })

  it("saves a new file and reports progress", async () => {
    const { server, client } = setup()
    const progress: number[] = []
    const saved = await saveToTeamFiles({
      client,
      workspaceId: WS,
      path: "Docs/a.txt",
      read: read("hello"),
      choice: "new-file",
      signal: new AbortController().signal,
      onProgress: ({ loadedBytes }) => progress.push(loadedBytes),
    })
    expect(saved).toEqual({
      path: "Docs/a.txt",
      versionId: server.live(WS, "Docs/a.txt")!.currentVersion.id,
      newVersion: false,
    })
    expect(text(server.read(WS, "Docs/a.txt"))).toBe("hello")
    expect(server.live(WS, "Docs/a.txt")!.currentVersion.mediaType).toBe("text/plain")
    expect(progress.at(-1)).toBe(5)
  })

  it("refuses to put a new file over one that appeared in the meantime", async () => {
    const { server, client } = setup()
    server.seed(WS, "a.txt", bytesOf("theirs"))
    const code = await codeOf(() =>
      saveToTeamFiles({
        client,
        workspaceId: WS,
        path: "a.txt",
        read: read("mine"),
        choice: "new-file",
        signal: new AbortController().signal,
      })
    )
    expect(code).toBe("team_files_path_taken")
    expect(text(server.read(WS, "a.txt"))).toBe("theirs")
  })

  it("saves a new version on top of the current one", async () => {
    const { server, client } = setup()
    const first = server.seed(WS, "a.txt", bytesOf("one"))
    const saved = await saveToTeamFiles({
      client,
      workspaceId: WS,
      path: "a.txt",
      read: read("two"),
      mediaType: "text/markdown",
      choice: "new-version",
      signal: new AbortController().signal,
    })
    expect(saved.newVersion).toBe(true)
    const live = server.live(WS, "a.txt")!
    expect(live.id).toBe(first.id)
    expect(live.currentVersion.mediaType).toBe("text/markdown")
    expect(text(server.read(WS, "a.txt"))).toBe("two")
  })

  it("falls back to the name's media type when the bytes carry none", async () => {
    const { server, client } = setup()
    await saveToTeamFiles({
      client,
      workspaceId: WS,
      path: "page.html",
      read: async () => new Blob(["<p/>"]),
      choice: "new-file",
      signal: new AbortController().signal,
    })
    expect(server.live(WS, "page.html")!.currentVersion.mediaType).toBe("text/html")
  })

  it("refuses bytes above the in-memory ceiling before any upload", async () => {
    const { server, client } = setup()
    const huge = { size: TEAM_FILES_SAVE_MAX_BYTES + 1, type: "" } as Blob
    const code = await codeOf(() =>
      saveToTeamFiles({
        client,
        workspaceId: WS,
        path: "big.bin",
        read: async () => huge,
        choice: "new-file",
        signal: new AbortController().signal,
      })
    )
    expect(code).toBe("team_files_page_too_large")
    expect(server.requests).toEqual([])
  })

  it("passes the signal to the source", async () => {
    const { client } = setup()
    const controller = new AbortController()
    const source = jest.fn(async (signal: AbortSignal) => {
      expect(signal).toBe(controller.signal)
      throw new DOMException("stop", "AbortError")
    })
    await expect(
      saveToTeamFiles({
        client,
        workspaceId: WS,
        path: "a.txt",
        read: source,
        choice: "new-file",
        signal: controller.signal,
      })
    ).rejects.toThrow("stop")
    expect(source).toHaveBeenCalledTimes(1)
  })

  it("pins expectedBaseVersionId so a concurrent update before confirmation conflicts (F08)", async () => {
    const { server, client } = setup()
    const v1 = server.seed(WS, "spec.md", bytesOf("v1"))
    // Teammate saves v2 while the user is looking at the conflict dialog.
    server.seed(WS, "spec.md", bytesOf("v2"))
    const code = await codeOf(() =>
      saveToTeamFiles({
        client,
        workspaceId: WS,
        path: "spec.md",
        read: read("my-edit"),
        choice: "new-version",
        expectedBaseVersionId: v1.currentVersion.id,
        signal: new AbortController().signal,
      })
    )
    expect(code).toBe("team_files_conflict")
    expect(text(server.read(WS, "spec.md"))).toBe("v2")
  })
})
