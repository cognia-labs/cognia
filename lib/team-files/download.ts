/**
 * Downloading one team-files version (ADR-0262 §5), resumably.
 *
 * A version never changes, so a download names one explicitly and resumes
 * with a byte range from what the sink already holds. The bytes already held
 * are hashed again before the transfer goes on, and the whole file's SHA-256
 * must equal the version's, or the sink is emptied and the download fails:
 * a resumed file is never trusted on its length alone.
 *
 * A broken connection mid-body resumes from the last byte written, a few
 * times; transient answers are retried by the transport.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import { abortError, sleepUnlessAborted, throwIfAborted } from "@/lib/network/http-retry"

import { TeamFilesClient, retryingTransport } from "./client"
import { TeamFilesError } from "./errors"

/** Body interruptions in a row (without a byte of progress) before giving up. */
export const TEAM_FILES_DOWNLOAD_MAX_RESUMES = 4

/** Where the bytes go: a temporary file, memory, a terminal. */
export interface TeamFileByteSink {
  /** How many bytes an earlier attempt already left here. */
  held(): Promise<number>
  /** The held bytes, in order, so they are hashed again. */
  readHeld(): AsyncIterable<Uint8Array>
  append(bytes: Uint8Array): Promise<void>
  /** Drop everything held and start over (or refuse, for a sink that cannot). */
  reset(): Promise<void>
}

/** The bytes did not match the version's SHA-256 or length. */
export class TeamFileIntegrityError extends Error {
  constructor(
    readonly expected: string,
    readonly actual: string
  ) {
    super(`the downloaded bytes do not match the version (expected ${expected}, got ${actual})`)
    this.name = "TeamFileIntegrityError"
  }
}

/** A sink that collects into memory (a browser, a test). */
export function memoryByteSink(): TeamFileByteSink & { bytes(): Uint8Array } {
  let chunks: Uint8Array[] = []
  const bytes = () => {
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    return out
  }
  return {
    held: async () => chunks.reduce((sum, chunk) => sum + chunk.length, 0),
    async *readHeld() {
      yield* chunks
    },
    append: async (chunk) => {
      chunks.push(chunk)
    },
    reset: async () => {
      chunks = []
    },
    bytes,
  }
}

export interface DownloadTeamFileInput {
  client: TeamFilesClient
  workspaceId: string
  entryId: string
  /** The version: required, so a resume can never splice two of them. */
  version: { id: string; byteLength: number; sha256: string }
  sink: TeamFileByteSink
  retryDelayMs?: number
  signal?: AbortSignal
  onProgress?: (done: number, total: number) => void
}

export interface DownloadedTeamFile {
  byteLength: number
  sha256: string
  /** Bytes an earlier attempt had already left in the sink. */
  resumedBytes: number
}

function startOfRange(header: string | null): number | null {
  const match = header ? /^bytes (\d+)-\d+\/\d+$/.exec(header.trim()) : null
  return match ? Number(match[1]) : null
}

/** Download `version` into `sink`, resuming from what it holds, and verify it. */
export async function downloadTeamFile(input: DownloadTeamFileInput): Promise<DownloadedTeamFile> {
  const { sink, signal, version } = input
  const client = new TeamFilesClient({
    transport: retryingTransport(input.client.transport, {
      signal,
      ...(input.retryDelayMs !== undefined ? { retryDelayMs: input.retryDelayMs } : {}),
    }),
    orgId: input.client.orgId,
  })
  let hasher = sha256.create()
  let done = await sink.held()
  if (done > version.byteLength) {
    await sink.reset()
    done = 0
  }
  if (done > 0) {
    let rehashed = 0
    for await (const chunk of sink.readHeld()) {
      throwIfAborted(signal)
      hasher.update(chunk)
      rehashed += chunk.length
    }
    if (rehashed !== done) {
      await sink.reset()
      hasher = sha256.create()
      done = 0
    }
  }
  const resumedBytes = done
  input.onProgress?.(done, version.byteLength)

  let stalls = 0
  while (done < version.byteLength) {
    throwIfAborted(signal)
    let response: Response
    try {
      response = await client.download(input.workspaceId, input.entryId, {
        versionId: version.id,
        fromByte: done,
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (error instanceof TeamFilesError && error.kind === "range" && done > 0) {
        // The server no longer agrees with what is held: start over once.
        await sink.reset()
        hasher = sha256.create()
        done = 0
        if (++stalls > TEAM_FILES_DOWNLOAD_MAX_RESUMES) throw error
        continue
      }
      throw error
    }
    const start = response.status === 206 ? startOfRange(response.headers.get("content-range")) : 0
    if (start !== done) {
      // A whole answer to a ranged request (or a range we did not ask for):
      // take it from the start.
      if (start !== 0) throw new Error("the server answered a range that was not asked for")
      await sink.reset()
      hasher = sha256.create()
      done = 0
    }
    const reader = response.body?.getReader()
    if (!reader) break
    const before = done
    let sinkError: unknown = null
    try {
      for (;;) {
        throwIfAborted(signal)
        const { done: finished, value } = await reader.read()
        if (finished) break
        if (!value?.length) continue
        if (done + value.length > version.byteLength) {
          throw new TeamFileIntegrityError(version.sha256, "a longer body")
        }
        try {
          await sink.append(value)
        } catch (appendError) {
          // A12: isolate local sink write errors so they never double-hash
          // bytes, trigger network-resume retries, or falsely reset the sink.
          sinkError = appendError
          throw appendError
        }
        hasher.update(value)
        done += value.length
        input.onProgress?.(done, version.byteLength)
      }
    } catch (error) {
      if (sinkError !== null) throw sinkError
      if (signal?.aborted) throw abortError()
      if (error instanceof TeamFileIntegrityError) {
        // A sink that cannot take bytes back must not hide why they are bad.
        await sink.reset().catch(() => undefined)
        throw error
      }
      // The connection broke mid-body: resume from the last byte written.
      stalls = done > before ? 0 : stalls + 1
      if (stalls > TEAM_FILES_DOWNLOAD_MAX_RESUMES) throw error
      await sleepUnlessAborted((input.retryDelayMs ?? 500) * 2 ** Math.max(0, stalls - 1), signal)
      continue
    } finally {
      reader.releaseLock()
    }
    if (done === before && done < version.byteLength) {
      if (++stalls > TEAM_FILES_DOWNLOAD_MAX_RESUMES) {
        throw new Error("the server ended the download early, again and again")
      }
    }
  }

  const actual = bytesToHex(hasher.digest())
  if (done !== version.byteLength || actual !== version.sha256) {
    await sink.reset().catch(() => undefined)
    throw new TeamFileIntegrityError(version.sha256, actual)
  }
  return { byteLength: done, sha256: actual, resumedBytes }
}
