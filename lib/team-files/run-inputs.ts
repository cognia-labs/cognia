/**
 * A chat run's team file inputs, on the Host that runs it (ADR-0262 S6).
 *
 * {@link prepareRunInputs} makes every input ready before the agent starts:
 *
 * 1. **Pin** the version for the run (holder `run`/`<runId>`), a lease of a
 *    day, so retention and purge leave it alone while the run uses it.
 * 2. **Check** it against the server: the version must still belong to the
 *    entry and be the size and SHA-256 the pick named. The Host acts on the
 *    server's description, never on what a client sent.
 * 3. **Fetch** it into the run directory through the Host's verified upload
 *    (`workspaceFileSink`): the bytes collect in a temp file and appear at
 *    the path only with the version's length and hash. A copy an earlier turn
 *    left there is replaced.
 * 4. **Ignore** the folder: a `.gitignore` of `*` keeps the copies out of
 *    the repository.
 *
 * Any failure removes the run's pins and rejects with a
 * `TeamFileRunInputsFailure`; the send path then refuses the turn.
 *
 * Once ready, a timer checks the run every {@link RUN_INPUT_CHECK_EVERY_MS}:
 * while it is live the pins are renewed every {@link RUN_INPUT_RENEW_EVERY_MS},
 * and once it has ended (or its record is gone) they are removed. The check
 * reads the run record, so every way a run ends (finished, failed, stopped,
 * recovered after a restart) releases its pins the same way. A Host that
 * stops before then leaves the leases to lapse; the server sweeps them.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import type {
  TeamFileRunInputsFailure,
  TeamFileRunInputsFailureCode,
  TeamFileRunInputsRequest,
} from "@/types/modules/ports/team-file-run-inputs"

import { retryingTransport, TeamFilesClient } from "./client"
import { downloadTeamFile, TeamFileIntegrityError, type TeamFileByteSink } from "./download"
import { isTeamFilesError } from "./errors"
import type { TeamFilesSession } from "./session"
import { workspaceFileSink, type WorkspaceFileSink, type WorkspaceIoDeps } from "./workspace-io"

/** How long a pin lasts unless renewed: the server's default lease. */
export const RUN_INPUT_PIN_TTL_MS = 24 * 60 * 60 * 1000

/** How often a live run's pins are renewed, well inside the lease. */
export const RUN_INPUT_RENEW_EVERY_MS = 6 * 60 * 60 * 1000

/** How often a run with inputs is checked for having ended. */
export const RUN_INPUT_CHECK_EVERY_MS = 30 * 1000

/** Bounded parallel downloads when preparing a run's team file inputs (F07). */
export const RUN_INPUT_PREPARE_CONCURRENCY = 4

/** The `.gitignore` written beside the inputs. */
const IGNORE_ALL = new TextEncoder().encode("*\n")
const IGNORE_ALL_SHA256 = bytesToHex(sha256(IGNORE_ALL))

export interface RunInputsDeps {
  /** This Host's person's team files session, or null without one. */
  resolveSession(): Promise<{ session: TeamFilesSession } | null>
  /** Whether the run still goes on; false once it ended or its record is gone. */
  isRunLive(runId: string): Promise<boolean>
  io?: WorkspaceIoDeps
  /** Backoff base for retries; tests pass 0. */
  retryDelayMs?: number
  now?: () => number
  /** Where a renewal or release that failed is reported. */
  onError?: (message: string, error: unknown) => void
}

class RunInputsFailure extends Error implements TeamFileRunInputsFailure {
  override readonly name = "TeamFileRunInputsFailure" as const

  constructor(
    readonly code: TeamFileRunInputsFailureCode,
    message: string,
    readonly path?: string
  ) {
    super(message)
  }
}

/** A server refusal or a transfer failure as the failure the send path words. */
function failureOf(error: unknown, path?: string): RunInputsFailure {
  if (error instanceof RunInputsFailure) return error
  if (error instanceof TeamFileIntegrityError) {
    return new RunInputsFailure("integrity", error.message, path)
  }
  if (isTeamFilesError(error)) {
    const code: TeamFileRunInputsFailureCode =
      error.kind === "unauthorized"
        ? "signed_out"
        : error.kind === "forbidden"
          ? "forbidden"
          : error.kind === "not_found"
            ? "not_found"
            : error.kind === "disabled" || error.kind === "feature_unavailable"
              ? "disabled"
              : "unavailable"
    return new RunInputsFailure(code, error.message, path)
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return new RunInputsFailure("unavailable", "fetching team files was stopped", path)
  }
  return new RunInputsFailure(
    "unavailable",
    error instanceof Error ? error.message : String(error),
    path
  )
}

/**
 * The workspace sink with its failures named `write_failed`. After one write
 * fails every later one fails at once, so the download's resume loop cannot
 * splice bytes onto a temp file in an unknown state.
 */
function guardedSink(sink: WorkspaceFileSink, path: string): WorkspaceFileSink {
  let broken: RunInputsFailure | null = null
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    if (broken) throw broken
    try {
      return await run()
    } catch (error) {
      broken = new RunInputsFailure(
        "write_failed",
        error instanceof Error ? error.message : String(error),
        path
      )
      throw broken
    }
  }
  return {
    held: () => sink.held(),
    readHeld: () => sink.readHeld(),
    append: (bytes) => guard(() => sink.append(bytes)),
    reset: () => sink.reset(),
    commit: () => guard(() => sink.commit()),
    abort: () => sink.abort(),
  } satisfies WorkspaceFileSink & TeamFileByteSink
}

interface HeldPin {
  workspaceId: string
  versionId: string
}

interface Hold {
  client: TeamFilesClient
  pins: Map<string, HeldPin>
  renewedAt: number
  timer: ReturnType<typeof setInterval> | null
  /** A check is running; the next tick waits for it. */
  checking: boolean
  deps: RunInputsDeps
}

const holds = new Map<string, Hold>()

const pinKey = (pin: HeldPin) => `${pin.workspaceId}\u0000${pin.versionId}`

function report(deps: RunInputsDeps, message: string, error: unknown): void {
  ;(deps.onError ?? ((text, cause) => console.warn(text, cause)))(message, error)
}

/**
 * Remove the run's pins and stop watching it. Safe for a run that holds
 * nothing. A pin the server will not remove now lapses with its lease.
 */
export async function releaseRunInputs(runId: string): Promise<void> {
  const hold = holds.get(runId)
  if (!hold) return
  holds.delete(runId)
  if (hold.timer) clearInterval(hold.timer)
  await Promise.all(
    [...hold.pins.values()].map((pin) =>
      hold.client
        .unpin(pin.workspaceId, pin.versionId, runId)
        .catch((error: unknown) =>
          isTeamFilesError(error) && error.kind === "not_found"
            ? undefined
            : report(hold.deps, "unpinning a run input failed; its lease will lapse", error)
        )
    )
  )
}

async function renew(runId: string, hold: Hold, now: number): Promise<void> {
  const results = await Promise.allSettled(
    [...hold.pins.values()].map((pin) =>
      hold.client.pin(pin.workspaceId, pin.versionId, runId, { ttlMs: RUN_INPUT_PIN_TTL_MS })
    )
  )
  const failed = results.find((result) => result.status === "rejected")
  // Kept on failure: the lease has hours left, and the next tick tries again.
  if (failed) report(hold.deps, "renewing a run input's pin failed", failed.reason)
  else hold.renewedAt = now
}

/** One tick of a held run: release it once it ended, renew its pins when due. */
export async function checkRunInputs(runId: string): Promise<void> {
  const hold = holds.get(runId)
  if (!hold || hold.checking) return
  hold.checking = true
  try {
    const live = await hold.deps.isRunLive(runId).catch((error: unknown) => {
      // An unreadable record is not an ended run: keep the pins and look again.
      report(hold.deps, "reading a run with team file inputs failed", error)
      return true
    })
    if (!live) {
      await releaseRunInputs(runId)
      return
    }
    const now = (hold.deps.now ?? Date.now)()
    if (now - hold.renewedAt >= RUN_INPUT_RENEW_EVERY_MS) await renew(runId, hold, now)
  } finally {
    hold.checking = false
  }
}

/** The run ids that hold pins on this Host now. */
export function heldRunInputRuns(): string[] {
  return [...holds.keys()]
}

interface PrepareBatchState {
  pinPromises: Map<string, Promise<void>>
  versionsPromises: Map<string, Promise<Awaited<ReturnType<TeamFilesClient["versions"]>>>>
}

async function placeOne(
  controlClient: TeamFilesClient,
  rawClient: TeamFilesClient,
  request: TeamFileRunInputsRequest,
  placement: TeamFileRunInputsRequest["placements"][number],
  hold: Hold,
  deps: RunInputsDeps,
  signal: AbortSignal,
  batch: PrepareBatchState
): Promise<void> {
  const { input, relPath } = placement
  try {
    const pin = { workspaceId: input.workspaceId, versionId: input.versionId }
    const pKey = pinKey(pin)
    if (!hold.pins.has(pKey)) {
      let pinOp = batch.pinPromises.get(pKey)
      if (!pinOp) {
        pinOp = controlClient
          .pin(input.workspaceId, input.versionId, request.runId, {
            ttlMs: RUN_INPUT_PIN_TTL_MS,
            signal,
          })
          .then(() => {
            hold.pins.set(pKey, pin)
          })
        batch.pinPromises.set(pKey, pinOp)
      }
      await pinOp
    }
    signal.throwIfAborted()
    const vKey = `${input.workspaceId}\u0000${input.entryId}`
    let versionsOp = batch.versionsPromises.get(vKey)
    if (!versionsOp) {
      versionsOp = controlClient.versions(input.workspaceId, input.entryId, { signal })
      batch.versionsPromises.set(vKey, versionsOp)
    }
    const version = (await versionsOp).find((candidate) => candidate.id === input.versionId)
    if (!version) {
      throw new RunInputsFailure("not_found", "the version is no longer in that file", input.path)
    }
    if (
      version.byteLength !== input.byteLength ||
      version.sha256.toLowerCase() !== input.sha256.toLowerCase()
    ) {
      throw new RunInputsFailure(
        "digest_mismatch",
        "the server describes the version differently from the pick",
        input.path
      )
    }
    const sink = guardedSink(
      workspaceFileSink(
        {
          root: request.root,
          relPath,
          byteLength: version.byteLength,
          sha256: version.sha256,
          // A person chose the file, so a name like `.env` may land.
          allowSensitive: true,
          replace: true,
        },
        deps.io
      ),
      input.path
    )
    try {
      // F07: pass rawClient (not already retry-wrapped) because downloadTeamFile
      // applies its own retryingTransport; double-wrapping multiplied retries 16x.
      await downloadTeamFile({
        client: rawClient,
        workspaceId: input.workspaceId,
        entryId: input.entryId,
        version,
        sink,
        ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
        signal,
      })
      await sink.commit()
    } catch (error) {
      await sink.abort()
      throw error
    }
  } catch (error) {
    throw failureOf(error, input.path)
  }
}

async function writeIgnoreFile(request: TeamFileRunInputsRequest, deps: RunInputsDeps) {
  const sink = guardedSink(
    workspaceFileSink(
      {
        root: request.root,
        relPath: request.ignoreFile,
        byteLength: IGNORE_ALL.length,
        sha256: IGNORE_ALL_SHA256,
        allowSensitive: true,
        replace: true,
      },
      deps.io
    ),
    request.ignoreFile
  )
  try {
    await sink.append(IGNORE_ALL)
    await sink.commit()
  } catch (error) {
    await sink.abort()
    throw error
  }
}

/**
 * Make a run's inputs ready in its working directory (see the module
 * comment). Preparing a run again, a retry, keeps the pins it already holds.
 */
export async function prepareRunInputs(
  request: TeamFileRunInputsRequest,
  deps: RunInputsDeps
): Promise<void> {
  if (request.placements.length === 0) return
  const resolved = await deps.resolveSession()
  if (!resolved) {
    throw new RunInputsFailure(
      "signed_out",
      "this Host has no collaboration session for team files"
    )
  }
  const { session } = resolved
  const batchController = new AbortController()
  const onOuterAbort = () => batchController.abort(request.signal?.reason)
  if (request.signal?.aborted) {
    batchController.abort(request.signal.reason)
  } else {
    request.signal?.addEventListener("abort", onOuterAbort, { once: true })
  }
  const controlClient = new TeamFilesClient({
    transport: retryingTransport(session.client.transport, {
      ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
      signal: batchController.signal,
    }),
    orgId: session.orgId,
  })
  // Renewal / release live longer than this prepare batch, so they keep a
  // retry-wrapped client without the batch's abort signal.
  const holdClient = new TeamFilesClient({
    transport: retryingTransport(session.client.transport, {
      ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
    }),
    orgId: session.orgId,
  })
  const now = (deps.now ?? Date.now)()
  let hold = holds.get(request.runId)
  if (hold) {
    hold.client = holdClient
    hold.deps = deps
  } else {
    hold = {
      client: holdClient,
      pins: new Map(),
      renewedAt: now,
      timer: null,
      checking: false,
      deps,
    }
    holds.set(request.runId, hold)
  }
  const batch: PrepareBatchState = {
    pinPromises: new Map(),
    versionsPromises: new Map(),
  }
  try {
    // F07: prepare placements with bounded concurrency and fail-fast cancellation.
    const queue = [...request.placements]
    let firstError: unknown = null
    const workerCount = Math.min(RUN_INPUT_PREPARE_CONCURRENCY, queue.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (queue.length > 0 && firstError === null) {
          if (batchController.signal.aborted) break
          const placement = queue.shift()
          if (!placement) break
          try {
            await placeOne(
              controlClient,
              session.client,
              request,
              placement,
              hold,
              deps,
              batchController.signal,
              batch
            )
          } catch (error) {
            if (firstError === null) {
              firstError = error
              batchController.abort(error)
            }
          }
        }
      })
    )
    if (firstError !== null) throw firstError
    request.signal?.throwIfAborted()
    try {
      await writeIgnoreFile(request, deps)
    } catch (error) {
      throw failureOf(error, request.ignoreFile)
    }
  } catch (error) {
    await releaseRunInputs(request.runId)
    throw failureOf(error)
  } finally {
    request.signal?.removeEventListener("abort", onOuterAbort)
  }
  if (!hold.timer) {
    const runId = request.runId
    hold.timer = setInterval(() => void checkRunInputs(runId), RUN_INPUT_CHECK_EVERY_MS)
    // Never keep a headless Host's process alive for this alone.
    ;(hold.timer as { unref?: () => void }).unref?.()
  }
}

/** Test helper: forget every hold without unpinning. */
export function __resetRunInputsForTesting(): void {
  for (const hold of holds.values()) if (hold.timer) clearInterval(hold.timer)
  holds.clear()
}
