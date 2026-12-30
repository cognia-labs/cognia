import type {
  AuthConnectionIdentity,
  AuthConnectionRef,
  AuthConnectionStatus,
  AuthMethod,
  AuthPrincipalKind,
} from "@cognia/plugin-contract/types/plugin/plugin-auth"
import type { PrincipalRefV1 } from "@cognia/plugin-contract/types/execution/acting-identity"
import { getDb } from "./schema"

/** What a key reaches. The service does not say, so a person states it (ADR-0287). */
export type AuthKeyReach =
  /** Resources the signed-in person owns. */
  | { kind: "self" }
  /** Resources of one named owner, such as an organization. */
  | { kind: "owner"; owner: string }
  /** Everything the person can reach. */
  | { kind: "all" }
  /** Not stated yet: a key taken over from an account that never asked. */
  | { kind: "unknown" }

/** One of several secrets a connection holds. The secret itself is in the credential store. */
export interface AuthConnectionKey {
  id: string
  reach: AuthKeyReach
  /** The service's name for this kind of token, for display. */
  format?: string
  /** `rejected`: the service refused it. Only a person makes it valid again. */
  status: "valid" | "rejected"
  /** Grows when the secret is replaced, so a late refusal cannot end its successor. */
  revision: number
  addedAt: number
  /** When the service last confirmed or refused it. */
  checkedAt: number
  expiresAt?: string
}

/** Device-local metadata only. Tokens must never enter Dexie or account sync. */
export interface AuthConnectionRow {
  id: AuthConnectionRef
  providerId: string
  ownerPluginId: string | null
  publisher: string | null
  contractMajor: number
  issuer: string
  clientId: string
  tenantId?: string
  tenantLabel?: string
  principalId: string
  principalKind: AuthPrincipalKind
  /** Authentication method used to establish this connection (plain metadata, never a secret). */
  authMethod?: AuthMethod
  accountLabel: string
  scopes: string[]
  revision: number
  credentialRevision: number
  lineageId: string
  status: AuthConnectionStatus
  /** Restore reauthentication state after a temporary provider outage. */
  unavailableStatus?: "connected" | "needs-reauth"
  identityKey: string
  legacySessionId?: string
  /** Present when the connection holds one or more keys instead of one credential (ADR-0287). */
  keys?: AuthConnectionKey[]
  /** API requests of this identity wait until this time (epoch ms). */
  pausedUntil?: number
  /**
   * The name the service publishes this connection's writes under, when it is
   * not the principal's own: a GitHub App's bot user.
   */
  actor?: { login: string; id: string; resolvedAt: number }
  /** Host-only binding to Rust-owned credentials. Never projected to plugins or synced. */
  hostMetadata?: {
    adapterId: string
    /**
     * Which person's authorization on the adapter this row is, for a provider
     * that holds one per person (Lark, ADR-0243: `larkUserKey`).
     * Absent for a provider with one authorization per adapter.
     */
    principal?: string
    /**
     * The person the authorization belongs to, as personal admission names
     * them. Absent: the local person's own sign-in.
     */
    person?: PrincipalRefV1
    authorizationEpoch: string
    credentialVersion?: string
    bot: boolean
    authMethod?: AuthMethod
    expiresAt?: string
  }
  createdAt: number
  updatedAt: number
}

/** Escape delimiters so distinct identities cannot alias each other. */
export function authConnectionIdentityKey(
  identity: Pick<AuthConnectionIdentity, "issuer" | "clientId" | "principal">
): string {
  return [identity.issuer, identity.clientId, identity.principal.kind, identity.principal.id]
    .map(encodeURIComponent)
    .join("|")
}

export async function getAuthConnection(id: string): Promise<AuthConnectionRow | undefined> {
  return getDb().authConnections.get(id)
}

export async function findAuthConnection(
  identityKey: string
): Promise<AuthConnectionRow | undefined> {
  return getDb().authConnections.where("identityKey").equals(identityKey).first()
}

export async function listAuthConnections(providerId?: string): Promise<AuthConnectionRow[]> {
  const table = getDb().authConnections
  return providerId ? table.where("providerId").equals(providerId).toArray() : table.toArray()
}

export async function putAuthConnection(row: AuthConnectionRow): Promise<void> {
  await getDb().authConnections.put(row)
}

/** Terminal rows release the unique remote identity but retain their opaque ref. */
export function tombstoneAuthConnection(
  row: AuthConnectionRow,
  status: "revoked" | "tombstoned",
  now = Date.now()
): AuthConnectionRow {
  return { ...row, identityKey: `tombstoned:${row.id}`, status, updatedAt: now }
}
