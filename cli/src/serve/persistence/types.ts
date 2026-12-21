/**
 * Headless durability wire & fault contract (ADR-0059).
 *
 * The headless brain persists directly on disk via `lib/db/sqlite-indexeddb/`
 * (`node:sqlite` WAL + `synchronous=FULL`), using `<root>/sqlite/store.sqlite`
 * and `<root>/binary/<sha256>`. `DURABILITY_BACKEND` stays `"sqlite-v5"` as
 * the stable wire identifier reported by `serve` and `durability verify`.
 */

/** The persisted backend id. Wire format: appears in `serve` and `durability` CLI output. */
export const DURABILITY_BACKEND = "sqlite-v5" as const

export type DurabilityBackendId = typeof DURABILITY_BACKEND

/** Errors `durability verify` distinguishes; `code` is wire format. */
export type DurabilityFaultCode =
  "sequence-gap" | "schema-mismatch" | "sqlite-integrity-failure" | "store-corrupt" | "writer-busy"

export class DurabilityFault extends Error {
  readonly code: DurabilityFaultCode
  /** Sequence the fault was detected at, when the fault has one. */
  readonly sequence: number | null

  constructor(code: DurabilityFaultCode, message: string, sequence: number | null = null) {
    super(message)
    this.name = "DurabilityFault"
    this.code = code
    this.sequence = sequence
  }
}
