import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import { placeTeamFileInputs, TEAM_INPUTS_IGNORE_FILE } from "@/lib/chat/team-file-inputs"
import {
  isTeamFileRunInputsFailure,
  type TeamFileRunInputsRequest,
} from "@/types/modules/ports/team-file-run-inputs"
import type { TeamFileEntry, TeamFileRunInput } from "@/types/team-files"

import { TeamFilesClient } from "./client"
import {
  __resetRunInputsForTesting,
  checkRunInputs,
  heldRunInputRuns,
  prepareRunInputs,
  releaseRunInputs,
  RUN_INPUT_CHECK_EVERY_MS,
  RUN_INPUT_RENEW_EVERY_MS,
  type RunInputsDeps,
} from "./run-inputs"
import type { TeamFilesSession } from "./session"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"
import type { WorkspaceIoDeps } from "./workspace-io"

const hex = (bytes: Uint8Array) => bytesToHex(sha256(bytes))

/** A Host that keeps one upload's temp file in memory, as the Rust transfer does. */
function fakeHost(chunkBytes = 8) {
  const published = new Map<string, Uint8Array>()
  const temps = new Map<string, { relPath: string; bytes: number[]; size: number; hash: string }>()
  let next = 0
  const io: WorkspaceIoDeps = {
    open: jest.fn(async (_root, relPath, options) => {
      if (published.has(relPath) && !options.replace) throw new Error("exists")
      const handleId = `h${++next}`
      temps.set(handleId, {
        relPath,
        bytes: [],
        size: options.expectedSize,
        hash: options.expectedSha256,
      })
      return { handleId, path: relPath, expectedSize: options.expectedSize, chunkBytes }
    }),
    write: jest.fn(async (handleId, offset, bytes) => {
      const temp = temps.get(handleId)
      if (!temp) throw new Error("unknown or expired upload handle")
      if (offset !== temp.bytes.length) throw new Error("offset mismatch")
      temp.bytes.push(...bytes)
      return temp.bytes.length
    }),
    commit: jest.fn(async (handleId) => {
      const temp = temps.get(handleId)!
      temps.delete(handleId)
      const bytes = Uint8Array.from(temp.bytes)
      if (bytes.length !== temp.size || hex(bytes) !== temp.hash) throw new Error("hash mismatch")
      published.set(temp.relPath, bytes)
      return hex(bytes)
    }),
    abort: jest.fn(async (handleId) => {
      temps.delete(handleId)
    }),
    readChunk: jest.fn(),
    stat: jest.fn(),
  }
  return { io, published, temps }
}

function inputFor(entry: TeamFileEntry, workspaceName = "Design"): TeamFileRunInput {
  return {
    workspaceId: entry.workspaceId,
    workspaceName,
    entryId: entry.id,
    versionId: entry.currentVersion.id,
    path: entry.path,
    byteLength: entry.currentVersion.byteLength,
    sha256: entry.currentVersion.sha256,
    mediaType: entry.currentVersion.mediaType,
  }
}

function setup() {
  const server = new FakeTeamFilesServer({
    orgId: "org_1",
    workspaces: [{ id: "ws_1", name: "Design" }],
  })
  const host = fakeHost()
  const session: TeamFilesSession = {
    client: new TeamFilesClient({ transport: server.personTransport(), orgId: "org_1" }),
    orgId: "org_1",
    userId: server.userId,
    scope: "test",
  }
  let live = true
  let now = 1_000
  const errors: string[] = []
  const deps: RunInputsDeps = {
    resolveSession: async () => ({ session }),
    isRunLive: jest.fn(async () => live),
    io: host.io,
    retryDelayMs: 0,
    now: () => now,
    onError: (message) => errors.push(message),
  }
  const request = (inputs: TeamFileRunInput[], runId = "run_1"): TeamFileRunInputsRequest => ({
    runId,
    root: "/run",
    placements: placeTeamFileInputs(inputs),
    ignoreFile: TEAM_INPUTS_IGNORE_FILE,
  })
  return {
    server,
    host,
    deps,
    request,
    errors,
    end: () => {
      live = false
    },
    advance: (ms: number) => {
      now += ms
    },
  }
}

async function failureOf(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    if (!isTeamFileRunInputsFailure(error)) throw error
    return error
  }
  throw new Error("expected a failure")
}

beforeEach(() => {
  jest.useFakeTimers()
  __resetRunInputsForTesting()
})

afterEach(() => {
  __resetRunInputsForTesting()
  jest.useRealTimers()
})

describe("prepareRunInputs", () => {
  it("pins, checks and lands each input, verified, with a .gitignore beside them", async () => {
    const t = setup()
    const csv = new TextEncoder().encode("rows,1\nrows,2\n")
    const env = new TextEncoder().encode("TOKEN=team\n")
    const first = t.server.seed("ws_1", "data/input.csv", csv, "text/csv")
    const second = t.server.seed("ws_1", "config/.env", env)

    await prepareRunInputs(t.request([inputFor(first), inputFor(second)]), t.deps)

    expect(t.host.published.get(".cognia/team-inputs/Design/data/input.csv")).toEqual(csv)
    // A person picked it, so a sensitive name lands too.
    expect(t.host.published.get(".cognia/team-inputs/Design/config/.env")).toEqual(env)
    expect(new TextDecoder().decode(t.host.published.get(TEAM_INPUTS_IGNORE_FILE))).toBe("*\n")
    expect(t.server.livePins(first.currentVersion.id).map((pin) => pin.holderId)).toEqual(["run_1"])
    expect(t.server.livePins(second.currentVersion.id)).toHaveLength(1)
    expect(heldRunInputRuns()).toEqual(["run_1"])
    for (const call of jest.mocked(t.host.io.open).mock.calls) {
      expect(call[2]).toMatchObject({ allowSensitive: true, replace: true })
    }
  })

  it("replaces a copy an earlier turn left at the path", async () => {
    const t = setup()
    const entry = t.server.seed("ws_1", "notes.md", new TextEncoder().encode("v2"))
    t.host.published.set(".cognia/team-inputs/Design/notes.md", new TextEncoder().encode("old"))
    await prepareRunInputs(t.request([inputFor(entry)]), t.deps)
    expect(
      new TextDecoder().decode(t.host.published.get(".cognia/team-inputs/Design/notes.md"))
    ).toBe("v2")
  })

  it("renews a live run's pins when due and removes them once the run ends", async () => {
    const t = setup()
    const entry = t.server.seed("ws_1", "a.txt", new TextEncoder().encode("a"))
    await prepareRunInputs(t.request([inputFor(entry)]), t.deps)
    const leased = t.server.livePins(entry.currentVersion.id)[0]!.expiresAt

    // A tick before the renewal is due changes nothing.
    await jest.advanceTimersByTimeAsync(RUN_INPUT_CHECK_EVERY_MS)
    expect(
      t.server.requests.filter((line) => line.startsWith("POST") && line.includes("/pins"))
    ).toHaveLength(1)

    t.advance(RUN_INPUT_RENEW_EVERY_MS)
    await jest.advanceTimersByTimeAsync(RUN_INPUT_CHECK_EVERY_MS)
    expect(
      t.server.requests.filter((line) => line.startsWith("POST") && line.includes("/pins"))
    ).toHaveLength(2)
    expect(t.server.livePins(entry.currentVersion.id)[0]!.expiresAt).toBeGreaterThan(leased)

    t.end()
    await jest.advanceTimersByTimeAsync(RUN_INPUT_CHECK_EVERY_MS)
    expect(t.server.livePins(entry.currentVersion.id)).toEqual([])
    expect(heldRunInputRuns()).toEqual([])
  })

  it("keeps the pins when the run cannot be read, and tries again", async () => {
    const t = setup()
    const entry = t.server.seed("ws_1", "a.txt", new TextEncoder().encode("a"))
    await prepareRunInputs(t.request([inputFor(entry)]), t.deps)
    jest.mocked(t.deps.isRunLive).mockRejectedValueOnce(new Error("db closed"))
    await checkRunInputs("run_1")
    expect(t.server.livePins(entry.currentVersion.id)).toHaveLength(1)
    expect(t.errors).toEqual(["reading a run with team file inputs failed"])
  })

  it("refuses a version the server describes differently, and leaves nothing pinned", async () => {
    const t = setup()
    const entry = t.server.seed("ws_1", "a.txt", new TextEncoder().encode("a"))
    const failure = await failureOf(
      prepareRunInputs(t.request([{ ...inputFor(entry), sha256: "0".repeat(64) }]), t.deps)
    )
    expect(failure.code).toBe("digest_mismatch")
    expect(failure.path).toBe("a.txt")
    expect(t.server.livePins(entry.currentVersion.id)).toEqual([])
    expect(t.host.published.size).toBe(0)
    expect(heldRunInputRuns()).toEqual([])
  })

  it("names a missing version, and a version that is not the file's", async () => {
    const t = setup()
    const entry = t.server.seed("ws_1", "a.txt", new TextEncoder().encode("a"))
    const other = t.server.seed("ws_1", "b.txt", new TextEncoder().encode("b"))
    expect(
      (
        await failureOf(
          prepareRunInputs(t.request([{ ...inputFor(entry), versionId: "tfv_gone" }]), t.deps)
        )
      ).code
    ).toBe("not_found")
    const mixed = { ...inputFor(entry), versionId: other.currentVersion.id }
    expect((await failureOf(prepareRunInputs(t.request([mixed]), t.deps))).code).toBe("not_found")
    // The pin taken before the check found the mismatch is gone again.
    expect(t.server.livePins(other.currentVersion.id)).toEqual([])
  })

  it("names a permission the person no longer has", async () => {
    const t = setup()
    const entry = t.server.seed("ws_1", "a.txt", new TextEncoder().encode("a"))
    t.server.failNext(1, 403, /\/pins$/)
    const failure = await failureOf(prepareRunInputs(t.request([inputFor(entry)]), t.deps))
    expect(failure.code).toBe("forbidden")
    expect(t.host.published.size).toBe(0)
  })

  it("names a Host without a collaboration session", async () => {
    const t = setup()
    const entry = t.server.seed("ws_1", "a.txt", new TextEncoder().encode("a"))
    const failure = await failureOf(
      prepareRunInputs(t.request([inputFor(entry)]), {
        ...t.deps,
        resolveSession: async () => null,
      })
    )
    expect(failure.code).toBe("signed_out")
  })

  it("drops a half-written copy when the Host loses it, and a fresh attempt lands it", async () => {
    const t = setup()
    const bytes = new TextEncoder().encode("a fairly long body that takes several slices")
    const first = t.server.seed("ws_1", "keep.txt", new TextEncoder().encode("kept"))
    const entry = t.server.seed("ws_1", "big.txt", bytes)
    // The Host restarts mid-download: the handle it gave out is gone.
    let writes = 0
    const write = t.host.io.write
    jest.mocked(write).mockImplementation(async (handleId, offset, slice) => {
      writes += 1
      if (writes === 3) {
        t.host.temps.clear()
        throw new Error("unknown or expired upload handle")
      }
      const temp = t.host.temps.get(handleId)
      if (!temp) throw new Error("unknown or expired upload handle")
      if (offset !== temp.bytes.length) throw new Error("offset mismatch")
      temp.bytes.push(...slice)
      return temp.bytes.length
    })
    const failure = await failureOf(
      prepareRunInputs(t.request([inputFor(first), inputFor(entry)]), t.deps)
    )
    expect(failure.code).toBe("write_failed")
    expect(failure.path).toBe("big.txt")
    expect(t.host.published.has(".cognia/team-inputs/Design/big.txt")).toBe(false)
    expect(t.server.livePins(first.currentVersion.id)).toEqual([])
    expect(t.server.livePins(entry.currentVersion.id)).toEqual([])

    // After the restart nothing is held, and the turn's retry starts clean.
    __resetRunInputsForTesting()
    const fresh = fakeHost()
    await prepareRunInputs(t.request([inputFor(first), inputFor(entry)]), {
      ...t.deps,
      io: fresh.io,
    })
    expect(fresh.published.get(".cognia/team-inputs/Design/big.txt")).toEqual(bytes)
  })

  it("keeps the pins it holds when the same run prepares again", async () => {
    const t = setup()
    const entry = t.server.seed("ws_1", "a.txt", new TextEncoder().encode("a"))
    await prepareRunInputs(t.request([inputFor(entry)]), t.deps)
    await prepareRunInputs(t.request([inputFor(entry)]), t.deps)
    expect(
      t.server.requests.filter((line) => line.startsWith("POST") && line.includes("/pins"))
    ).toHaveLength(1)
    await releaseRunInputs("run_1")
    expect(t.server.livePins(entry.currentVersion.id)).toEqual([])
    // Releasing a run that holds nothing is a no-op.
    await releaseRunInputs("run_1")
  })

  it("does nothing for a run without inputs", async () => {
    const t = setup()
    await prepareRunInputs(t.request([]), t.deps)
    expect(t.server.requests).toEqual([])
    expect(heldRunInputRuns()).toEqual([])
  })

  it("prepares multiple inputs concurrently and deduplicates version reads (F07)", async () => {
    const t = setup()
    const inputs = Array.from({ length: 6 }, (_, index) => {
      const seeded = t.server.seed(
        "ws_1",
        `batch/file-${index}.txt`,
        new TextEncoder().encode(`content-${index}`)
      )
      return inputFor(seeded)
    })
    await prepareRunInputs(t.request(inputs), t.deps)
    for (let index = 0; index < 6; index++) {
      expect(
        new TextDecoder().decode(
          t.host.published.get(`.cognia/team-inputs/Design/batch/file-${index}.txt`)
        )
      ).toBe(`content-${index}`)
    }
    await releaseRunInputs("run_1")
  })
})
