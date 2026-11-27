// The `team-file-run-inputs` capability port (ADR-0262 S6, ADR-0250 §14): the
// Host side of a chat turn's team file inputs. The team files module provides
// it (`lib/team-files/ports/run-inputs.ts`); the chat send path reaches it
// through `lib/chat/team-file-inputs.ts`, on the Host that runs the turn (the
// desktop for its own turns, a paired Host at admission).
//
// With no provider (the module inactive) a turn that carries inputs is
// refused: an agent told about files that never arrived would go looking for
// them.

import type { TeamFileRunInput } from "@/types/team-files"

/** One input and where it lands, relative to the run's working directory. */
export interface TeamFileRunInputPlacement {
  input: TeamFileRunInput
  relPath: string
}

export interface TeamFileRunInputsRequest {
  /** The execution run the inputs are pinned for; its end releases them. */
  runId: string
  /** The run's working directory on this Host. */
  root: string
  placements: readonly TeamFileRunInputPlacement[]
  /** Where `.gitignore` goes so the copies stay out of the repository. */
  ignoreFile: string
  signal?: AbortSignal
}

/**
 * Why a run's inputs could not be made ready. Closed, so the send path words
 * each one for the person (`chat.inlineErrors.teamFileInputs.*`).
 */
export type TeamFileRunInputsFailureCode =
  /** No collaboration session on this Host. */
  | "signed_out"
  /** The person may not read that workspace any more. */
  | "forbidden"
  /** The file or the version is gone. */
  | "not_found"
  /** The server describes the version differently from the pick. */
  | "digest_mismatch"
  /** The downloaded bytes were not the version's. */
  | "integrity"
  /** The collaboration server could not be reached or refused for now. */
  | "unavailable"
  /** The file could not be written into the working directory. */
  | "write_failed"
  /** The organization turned team files off, or the server paused them. */
  | "disabled"

/** What the provider throws: a failure with a code and, when it is about one file, its path. */
export interface TeamFileRunInputsFailure extends Error {
  name: "TeamFileRunInputsFailure"
  code: TeamFileRunInputsFailureCode
  /** The input's path in its workspace. */
  path?: string
}

export function isTeamFileRunInputsFailure(error: unknown): error is TeamFileRunInputsFailure {
  return (
    error instanceof Error &&
    error.name === "TeamFileRunInputsFailure" &&
    typeof (error as { code?: unknown }).code === "string"
  )
}

export interface TeamFileRunInputsPort {
  /**
   * Pin every input's version for the run, check it against the server, and
   * write it into the run directory, verified, before resolving. A failure
   * removes every pin the run holds and rejects with a
   * {@link TeamFileRunInputsFailure}: the run does not start. Once ready, the
   * provider renews the pins while the run is live and removes them when it
   * ends.
   */
  prepare(request: TeamFileRunInputsRequest): Promise<void>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "team-file-run-inputs": TeamFileRunInputsPort
  }
}
