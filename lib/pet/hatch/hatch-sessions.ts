// Which conversations this device opened to hatch a sprite pet (ADR-0058 D21).
//
// "Create with an agent" seeds a new chat with the `$hatch-pet` task; when the
// agent's reply names the files it produced, that chat offers to import them.
// Only a conversation recorded here makes the offer, so a path some other
// reply mentions is never read.
//
// The record is a per-device convenience in `localStorage`: the hatch launcher
// and the pet itself exist only on the desktop (ADR-0058 D9), and without the
// record the files are still imported by hand from Pet appearance. Session
// ids are unique across accounts, so one list serves every account. Every
// read and write tolerates an unavailable or corrupt store.

export const HATCH_SESSIONS_STORAGE_KEY = "cognia.pet.hatch-sessions"
/** The most recent hatch conversations kept. */
export const MAX_HATCH_SESSIONS = 20
/** A hatch conversation older than this no longer offers an import. */
export const HATCH_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface HatchSessionRecord {
  sessionId: string
  startedAt: number
  /** What this conversation's offer already installed. */
  imported?: { dir: string; packId: string; displayName: string }
}

type HatchStorage = Pick<Storage, "getItem" | "setItem">

function defaultStorage(): HatchStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is HatchSessionRecord {
  if (!value || typeof value !== "object") return false
  const row = value as Partial<HatchSessionRecord>
  if (typeof row.sessionId !== "string" || !row.sessionId || row.sessionId.length > 200)
    return false
  if (typeof row.startedAt !== "number" || !Number.isFinite(row.startedAt)) return false
  if (row.imported === undefined) return true
  const imported = row.imported as Partial<NonNullable<HatchSessionRecord["imported"]>>
  return (
    typeof imported === "object" &&
    imported !== null &&
    typeof imported.dir === "string" &&
    typeof imported.packId === "string" &&
    typeof imported.displayName === "string"
  )
}

function read(storage: HatchStorage | null, now: number): HatchSessionRecord[] {
  if (!storage) return []
  try {
    const parsed = JSON.parse(storage.getItem(HATCH_SESSIONS_STORAGE_KEY) ?? "[]") as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isRecord).filter((row) => now - row.startedAt < HATCH_SESSION_TTL_MS)
  } catch {
    return []
  }
}

function write(storage: HatchStorage | null, rows: HatchSessionRecord[]): void {
  if (!storage) return
  try {
    storage.setItem(HATCH_SESSIONS_STORAGE_KEY, JSON.stringify(rows.slice(-MAX_HATCH_SESSIONS)))
  } catch {
    // A full or blocked store leaves the offer out; the manual import remains.
  }
}

/** Record a conversation the hatch launcher opened. */
export function rememberHatchSession(
  sessionId: string,
  now = Date.now(),
  storage: HatchStorage | null = defaultStorage()
): void {
  const rows = read(storage, now).filter((row) => row.sessionId !== sessionId)
  rows.push({ sessionId, startedAt: now })
  write(storage, rows)
}

/** The record of a hatch conversation, or null for any other conversation. */
export function hatchSessionRecord(
  sessionId: string,
  now = Date.now(),
  storage: HatchStorage | null = defaultStorage()
): HatchSessionRecord | null {
  return read(storage, now).find((row) => row.sessionId === sessionId) ?? null
}

/** Note what a hatch conversation's offer installed, so it says so next time. */
export function markHatchImported(
  sessionId: string,
  imported: NonNullable<HatchSessionRecord["imported"]>,
  now = Date.now(),
  storage: HatchStorage | null = defaultStorage()
): void {
  const rows = read(storage, now)
  const row = rows.find((entry) => entry.sessionId === sessionId)
  if (!row) return
  row.imported = imported
  write(storage, rows)
}
