/**
 * An invitation the person is in the middle of redeeming.
 *
 * `/invite?token=…` is reachable while nobody is signed in. The token is kept
 * in sessionStorage, never localStorage: it is a credential, it is one-time,
 * and it should not outlive the tab it was pasted into. The sign-in gate
 * redeems it the moment there is a session to redeem it with.
 *
 * # The redemption is a resumable operation
 *
 * The server redeems in steps (the local seat, then the identity provider) and
 * names the attempt by an operation id the client chooses. A retry must reuse
 * that id or it reads as a second redemption of a token already spent. So the
 * id is fixed on the first attempt and kept with the token, bound to the
 * account that made it (an operation belongs to one identity-provider
 * subject), and the record is dropped only once the organization has been
 * adopted or the server has refused the invitation for good.
 */

export const PENDING_INVITATION_KEY = "cognia.invitation.pending"

/** URL-safe base64 of 32 bytes is 43 characters. Some slack either way. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,128}$/
const OPERATION_SHAPE = /^[A-Za-z0-9_-]{8,128}$/

export interface PendingInvitationStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface PendingInvitation {
  token: string
  /** The redemption operation, once an attempt has been made. */
  operationId: string | null
  /** The identity-provider subject that operation belongs to. */
  subject: string | null
}

function store(explicit?: PendingInvitationStore): PendingInvitationStore | null {
  if (explicit) return explicit
  if (typeof sessionStorage === "undefined") return null
  return sessionStorage
}

export function isInvitationTokenShaped(value: string): boolean {
  return TOKEN_SHAPE.test(value.trim())
}

function parse(raw: string): PendingInvitation | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  if (typeof record.token !== "string" || !isInvitationTokenShaped(record.token)) return null
  const operationId =
    typeof record.operationId === "string" && OPERATION_SHAPE.test(record.operationId)
      ? record.operationId
      : null
  const subject =
    typeof record.subject === "string" && record.subject.length > 0 ? record.subject : null
  // An operation without the account it belongs to cannot be resumed safely.
  return operationId && subject
    ? { token: record.token, operationId, subject }
    : { token: record.token, operationId: null, subject: null }
}

function write(target: PendingInvitationStore, record: PendingInvitation): void {
  target.setItem(PENDING_INVITATION_KEY, JSON.stringify(record))
}

export function readPendingInvitation(explicit?: PendingInvitationStore): PendingInvitation | null {
  const target = store(explicit)
  const raw = target?.getItem(PENDING_INVITATION_KEY) ?? null
  if (raw === null) return null
  const record = parse(raw)
  if (!record) target?.removeItem(PENDING_INVITATION_KEY)
  return record
}

/**
 * Keep the token for the gate. Returns false when the value is not a token.
 * Opening the same link again keeps the attempt already under way.
 */
export function rememberPendingInvitation(
  token: string,
  explicit?: PendingInvitationStore
): boolean {
  const trimmed = token.trim()
  if (!isInvitationTokenShaped(trimmed)) return false
  const target = store(explicit)
  if (!target) return true
  const existing = readPendingInvitation(explicit)
  if (existing?.token === trimmed) return true
  write(target, { token: trimmed, operationId: null, subject: null })
  return true
}

/**
 * The operation id this account redeems `token` under: the one already
 * recorded when the same account tried before, otherwise a new one, recorded
 * before the request is sent so a lost response can be resumed.
 */
export function redemptionOperationFor(
  token: string,
  subject: string | null,
  mint: () => string,
  explicit?: PendingInvitationStore
): string {
  const trimmed = token.trim()
  const existing = readPendingInvitation(explicit)
  if (
    subject !== null &&
    existing?.token === trimmed &&
    existing.subject === subject &&
    existing.operationId
  ) {
    return existing.operationId
  }
  const operationId = mint()
  const target = store(explicit)
  if (target && isInvitationTokenShaped(trimmed)) {
    write(
      target,
      subject === null
        ? { token: trimmed, operationId: null, subject: null }
        : { token: trimmed, operationId, subject }
    )
  }
  return operationId
}

export function clearPendingInvitation(explicit?: PendingInvitationStore): void {
  store(explicit)?.removeItem(PENDING_INVITATION_KEY)
}
