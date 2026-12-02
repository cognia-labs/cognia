import { TeamFilesClient, type TeamFilesTransport } from "./client"
import {
  TEAM_FILES_DOWNLOAD_MAX_RESUMES,
  TeamFileIntegrityError,
  downloadTeamFile,
  memoryByteSink,
} from "./download"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function setup(content = "hello team files") {
  const server = new FakeTeamFilesServer({ orgId: ORG, workspaces: [{ id: WS, name: "Design" }] })
  const entry = server.seed(WS, "a.txt", bytesOf(content))
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  const version = {
    id: entry.currentVersion.id,
    byteLength: entry.currentVersion.byteLength,
    sha256: entry.currentVersion.sha256,
  }
  return { server, client, entry, version }
}

/** A transport whose download bodies break after `cut` bytes, `times` times. */
function breakingBodies(inner: TeamFilesTransport, cut: number, times: number): TeamFilesTransport {
  let left = times
  return {
    ...inner,
    request: async (path, init) => {
      const response = await inner.request(path, init)
      if (!path.includes("/content") || left <= 0 || !response.body) return response
      left -= 1
      const reader = response.body.getReader()
      let sent = 0
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read()
          if (done) return controller.close()
          const room = cut - sent
          if (value.length > room) {
            if (room > 0) controller.enqueue(value.slice(0, room))
            controller.error(new TypeError("connection reset"))
            return
          }
          sent += value.length
          controller.enqueue(value)
        },
      })
      return new Response(body, { status: response.status, headers: response.headers })
    },
  }
}

describe("downloadTeamFile", () => {
  it("downloads a version into the sink and verifies it", async () => {
    const { client, entry, version } = setup()
    const sink = memoryByteSink()
    const progress: number[] = []
    const result = await downloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version,
      sink,
      onProgress: (done) => progress.push(done),
    })
    expect(new TextDecoder().decode(sink.bytes())).toBe("hello team files")
    expect(result).toEqual({ byteLength: 16, sha256: version.sha256, resumedBytes: 0 })
    expect(progress[0]).toBe(0)
    expect(progress.at(-1)).toBe(16)
  })

  it("resumes from what the sink holds, rehashing it first", async () => {
    const { server, client, entry, version } = setup()
    const sink = memoryByteSink()
    await sink.append(bytesOf("hello "))
    const result = await downloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version,
      sink,
    })
    expect(result.resumedBytes).toBe(6)
    expect(new TextDecoder().decode(sink.bytes())).toBe("hello team files")
    expect(server.requests.filter((r) => r.includes("/content"))).toHaveLength(1)
  })

  it("throws away held bytes that do not belong to the version", async () => {
    const { client, entry, version } = setup()
    const sink = memoryByteSink()
    await sink.append(bytesOf("HELLO "))
    await expect(
      downloadTeamFile({ client, workspaceId: WS, entryId: entry.id, version, sink })
    ).rejects.toBeInstanceOf(TeamFileIntegrityError)
    expect(await sink.held()).toBe(0)
    // The next attempt starts clean and succeeds.
    await downloadTeamFile({ client, workspaceId: WS, entryId: entry.id, version, sink })
    expect(new TextDecoder().decode(sink.bytes())).toBe("hello team files")
  })

  it("starts over when the sink holds more than the version", async () => {
    const { client, entry, version } = setup("abc")
    const sink = memoryByteSink()
    await sink.append(bytesOf("abcdef"))
    const result = await downloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version,
      sink,
    })
    expect(result.resumedBytes).toBe(0)
    expect(new TextDecoder().decode(sink.bytes())).toBe("abc")
  })

  it("does not ask the server when the sink already holds the whole version", async () => {
    const { server, client, entry, version } = setup("abc")
    const sink = memoryByteSink()
    await sink.append(bytesOf("abc"))
    const result = await downloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version,
      sink,
    })
    expect(result.resumedBytes).toBe(3)
    expect(server.requests).toHaveLength(0)
  })

  it("resumes a body broken mid-transfer with a range", async () => {
    const { server, entry, version } = setup()
    const client = new TeamFilesClient({
      transport: breakingBodies(server.personTransport(), 5, 2),
      orgId: ORG,
    })
    const sink = memoryByteSink()
    await downloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version,
      sink,
      retryDelayMs: 0,
    })
    expect(new TextDecoder().decode(sink.bytes())).toBe("hello team files")
    expect(server.requests.filter((r) => r.includes("/content"))).toHaveLength(3)
  })

  it("gives up after too many breaks without progress", async () => {
    const { server, entry, version } = setup()
    const client = new TeamFilesClient({
      transport: breakingBodies(server.personTransport(), 0, TEAM_FILES_DOWNLOAD_MAX_RESUMES + 5),
      orgId: ORG,
    })
    await expect(
      downloadTeamFile({
        client,
        workspaceId: WS,
        entryId: entry.id,
        version,
        sink: memoryByteSink(),
        retryDelayMs: 0,
      })
    ).rejects.toThrow("connection reset")
  })

  it("takes a whole answer to a ranged request from the start", async () => {
    const { server, entry, version } = setup()
    const inner = server.personTransport()
    const ignoringRange: TeamFilesTransport = {
      ...inner,
      request: (path, init = {}) => inner.request(path, { ...init, headers: {} }),
    }
    const client = new TeamFilesClient({ transport: ignoringRange, orgId: ORG })
    const sink = memoryByteSink()
    await sink.append(bytesOf("hello "))
    const result = await downloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version,
      sink,
    })
    expect(new TextDecoder().decode(sink.bytes())).toBe("hello team files")
    expect(result.byteLength).toBe(16)
  })

  it("refuses bytes that do not match the version and empties the sink", async () => {
    const { server, client, entry, version } = setup()
    server.blobs.set(version.id, bytesOf("hello team filez"))
    const sink = memoryByteSink()
    await expect(
      downloadTeamFile({ client, workspaceId: WS, entryId: entry.id, version, sink })
    ).rejects.toBeInstanceOf(TeamFileIntegrityError)
    expect(await sink.held()).toBe(0)
    server.blobs.set(version.id, bytesOf("hello team files and more"))
    await expect(
      downloadTeamFile({ client, workspaceId: WS, entryId: entry.id, version, sink })
    ).rejects.toThrow("a longer body")
  })

  it("reports bad bytes even through a sink that cannot take them back", async () => {
    const { server, client, entry, version } = setup()
    server.blobs.set(version.id, bytesOf("hello team filez"))
    const written: Uint8Array[] = []
    const sink = {
      held: async () => 0,
      readHeld: async function* () {},
      append: async (bytes: Uint8Array) => {
        written.push(bytes)
      },
      reset: async () => {
        throw new Error("cannot restart")
      },
    }
    await expect(
      downloadTeamFile({ client, workspaceId: WS, entryId: entry.id, version, sink })
    ).rejects.toBeInstanceOf(TeamFileIntegrityError)
    expect(written.length).toBeGreaterThan(0)
  })

  it("surfaces a refusal and an abort", async () => {
    const { server, client, entry, version } = setup()
    server.failNext(1, 404)
    await expect(
      downloadTeamFile({
        client,
        workspaceId: WS,
        entryId: entry.id,
        version,
        sink: memoryByteSink(),
      })
    ).rejects.toMatchObject({ kind: "not_found" })
    const controller = new AbortController()
    controller.abort()
    await expect(
      downloadTeamFile({
        client,
        workspaceId: WS,
        entryId: entry.id,
        version,
        sink: memoryByteSink(),
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
  })

  it("downloads an empty version without a request", async () => {
    const { server, client, entry, version } = setup("")
    const sink = memoryByteSink()
    expect(
      await downloadTeamFile({ client, workspaceId: WS, entryId: entry.id, version, sink })
    ).toMatchObject({ byteLength: 0 })
    expect(server.requests).toHaveLength(0)
  })

  it("propagates sink append failure directly without double-hashing or falsely resetting (A12)", async () => {
    const { client, entry, version } = setup("hello team files")
    const reset = jest.fn(async () => {})
    const sink = {
      held: async () => 0,
      readHeld: async function* () {},
      append: jest.fn(async () => {
        throw new Error("ENOSPC: disk full")
      }),
      reset,
    }
    await expect(
      downloadTeamFile({
        client,
        workspaceId: WS,
        entryId: entry.id,
        version,
        sink,
        retryDelayMs: 0,
      })
    ).rejects.toThrow("ENOSPC: disk full")
    expect(sink.append).toHaveBeenCalledTimes(1)
    expect(reset).not.toHaveBeenCalled()
  })
})
