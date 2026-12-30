/**
 * Choosing and changing the keys of one auth connection (ADR-0287).
 *
 * A connection is one person at one service. Some services issue tokens that
 * each cover a single owner, so the connection may hold several, and the Host
 * picks one by the owner a request is for. Everything here is metadata; the
 * secrets stay in the credential store under the key's id.
 */
import type { AuthConnectionKey, AuthKeyReach } from "@/lib/db/auth-connections"

export interface ConnectionKeyTarget {
  /** Owner of the resource the request is for. Absent: it has none, or it is not known. */
  owner?: string
  access: "read" | "write"
  /** Among keys that fit equally well, take this one. */
  preferKeyId?: string
  /** For a key that signs for its credentials: what the issued one has to cover. */
  need?: ConnectionCredentialNeed
}

export interface ConnectionCredentialNeed {
  /** `owner/name`. Absent: the request is about no single repository. */
  repository?: string
  /** Absent: not known, so everything the access level allows. */
  permissions?: Readonly<Record<string, "read" | "write">>
}

export type ConnectionKeyRefusal =
  /** The key for this owner was refused by the service; no other key steps in. */
  | "key-rejected"
  /** No key covers this owner. */
  | "no-key-for-owner"

export class ConnectionKeyUnavailable extends Error {
  constructor(
    readonly reason: ConnectionKeyRefusal,
    readonly target: ConnectionKeyTarget,
    /** The key a person has to replace or check, when there is one. */
    readonly keyId?: string
  ) {
    super(
      reason === "key-rejected"
        ? `The token for ${target.owner ? `"${target.owner}"` : "this account"} was refused; replace it or check it again`
        : `No connected token may ${target.access} ${target.owner ? `repositories of "${target.owner}"` : "here"}`
    )
    this.name = "ConnectionKeyUnavailable"
  }
}

const fold = (value: string) => value.trim().toLowerCase()

/** The person's own login is not an organization, however it was typed. */
export function normalizeKeyReach(reach: AuthKeyReach, login: string): AuthKeyReach {
  if (reach.kind !== "owner") return { kind: reach.kind }
  const owner = reach.owner.trim()
  if (!owner) throw new Error("A key for an owner needs the owner's name")
  return fold(owner) === fold(login) ? { kind: "self" } : { kind: "owner", owner }
}

/** Two keys whose owner nobody stated are not known to be for the same one. */
export function sameKeyReach(a: AuthKeyReach, b: AuthKeyReach): boolean {
  if (a.kind === "owner" && b.kind === "owner") return fold(a.owner) === fold(b.owner)
  return a.kind === b.kind && a.kind !== "unknown"
}

/**
 * The key a request may use, or a refusal that names what is missing.
 *
 * A key for the owner comes first, then one that reaches everything, then one
 * whose owner was never stated. A read may finally borrow any other valid key,
 * because public resources answer to every token; a write may not.
 */
export function selectConnectionKey(
  keys: readonly AuthConnectionKey[],
  target: ConnectionKeyTarget,
  login: string
): AuthConnectionKey {
  const valid = (candidates: readonly AuthConnectionKey[]) => {
    const usable = candidates.filter((key) => key.status === "valid")
    return usable.find((key) => key.id === target.preferKeyId) ?? usable[0]
  }
  const ofKind = (kind: AuthKeyReach["kind"]) => keys.filter((key) => key.reach.kind === kind)
  const owner = target.owner ? fold(target.owner) : undefined
  let refused: AuthConnectionKey | undefined
  if (owner === undefined) {
    // Nothing says whose resource this is, so the widest key is the likeliest to fit.
    const key = valid(ofKind("all")) ?? valid(ofKind("self"))
    if (key) return key
  } else {
    const exact = [
      ...(owner === fold(login) ? ofKind("self") : []),
      ...keys.filter((key) => key.reach.kind === "owner" && fold(key.reach.owner) === owner),
    ]
    for (const candidates of [exact, ofKind("all")]) {
      const key = valid(candidates)
      if (key) return key
      if (candidates.length)
        throw new ConnectionKeyUnavailable("key-rejected", target, candidates[0].id)
    }
    refused = ofKind("unknown")[0]
  }
  const unstated = valid(ofKind("unknown"))
  if (unstated) return unstated
  const borrowed = target.access === "read" ? valid(keys) : undefined
  if (borrowed) return borrowed
  refused ??= hasValidKey(keys) ? undefined : keys[0]
  throw new ConnectionKeyUnavailable(
    refused ? "key-rejected" : "no-key-for-owner",
    target,
    refused?.id
  )
}

/**
 * How well a connection's keys fit an owner, for choosing between two people's
 * connections: 0 is a key for that owner, then one that reaches everything,
 * then one whose owner was never stated, then anything else. A refused key
 * still counts, so its connection is asked and says what is wrong.
 */
export function connectionKeyFit(
  keys: readonly AuthConnectionKey[],
  owner: string | undefined,
  login: string
): 0 | 1 | 2 | 3 {
  const kinds = new Set(keys.map((key) => key.reach.kind))
  if (
    owner &&
    ((kinds.has("self") && fold(owner) === fold(login)) ||
      keys.some((key) => key.reach.kind === "owner" && fold(key.reach.owner) === fold(owner)))
  )
    return 0
  if (kinds.has("all")) return 1
  return kinds.has("unknown") ? 2 : 3
}

export interface NewConnectionKey {
  reach: AuthKeyReach
  secret: string
  format?: string
  expiresAt?: string
  /** Replace this key, whatever its reach was. */
  replaceKeyId?: string
  /**
   * What to do when another key has the same reach. `replace` is a person
   * renewing a token; `keep` takes over existing tokens without losing one.
   */
  onSameReach?: "replace" | "keep"
}

export interface ConnectionKeySet {
  keys: AuthConnectionKey[]
  secrets: Record<string, string>
}

/** Adds the key, or puts its secret in the place of the one it renews. */
export function withConnectionKey(
  current: ConnectionKeySet,
  added: NewConnectionKey,
  login: string,
  now: number
): ConnectionKeySet & { keyId: string } {
  const stated = normalizeKeyReach(added.reach, login)
  if (added.replaceKeyId && !current.keys.some((key) => key.id === added.replaceKeyId))
    throw new Error("The token to replace is no longer part of this account")
  const previous =
    current.keys.find((key) => key.id === added.replaceKeyId) ??
    current.keys.find((key) => current.secrets[key.id] === added.secret) ??
    (added.onSameReach === "keep"
      ? undefined
      : current.keys.find((key) => sameKeyReach(key.reach, stated)))
  // Taking over a token that is already here must not forget what a person said about it.
  const reach = stated.kind === "unknown" && previous ? previous.reach : stated
  const key: AuthConnectionKey = {
    id: previous?.id ?? crypto.randomUUID(),
    reach,
    ...(added.format ? { format: added.format } : {}),
    status: "valid",
    revision:
      (previous?.revision ?? 0) +
      Number(!previous || current.secrets[previous.id] !== added.secret),
    addedAt: previous?.addedAt ?? now,
    checkedAt: now,
    ...(added.expiresAt ? { expiresAt: added.expiresAt } : {}),
  }
  // One key per secret, and one per owner: a key that a person gives another
  // owner takes the place of the one there. Renewing it where it is does not
  // touch the others, even those that were taken over with the same reach.
  const arrives = added.onSameReach !== "keep" && !(previous && sameKeyReach(previous.reach, reach))
  const superseded = (other: AuthConnectionKey) =>
    other.id !== key.id &&
    (current.secrets[other.id] === added.secret || (arrives && sameKeyReach(other.reach, reach)))
  const keys = previous
    ? current.keys.map((other) => (other.id === key.id ? key : other))
    : [...current.keys, key]
  const kept = keys.filter((other) => !superseded(other))
  return {
    keyId: key.id,
    keys: kept,
    secrets: secretsOf(kept, { ...current.secrets, [key.id]: added.secret }),
  }
}

/** Only the secrets that a listed key still names. */
export function secretsOf(
  keys: readonly AuthConnectionKey[],
  secrets: Record<string, string>
): Record<string, string> {
  return Object.fromEntries(
    keys.flatMap((key) => (secrets[key.id] === undefined ? [] : [[key.id, secrets[key.id]]]))
  )
}

export function hasValidKey(keys: readonly AuthConnectionKey[]): boolean {
  return keys.some((key) => key.status === "valid")
}
