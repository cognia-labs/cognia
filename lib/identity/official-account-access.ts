/** Issuer login sessions and WebAuthn recovery. Sync devices and paired Hosts have separate owners. */
import { z } from "zod"

import type { LogtoSession } from "@/lib/logto/client"
import type { PlatformSignInDrivers } from "@/lib/logto/platform-drivers"
import { createPlatformFetch } from "@/lib/network/platform-fetch"
import { decodeJwtPayload, stringClaim } from "@/lib/security/jwt-payload"

import type { OfficialDeployment } from "./official-deployment"
import {
  withFreshOfficialAuth,
  type MutateOfficialIdentityDeps,
  type OfficialIdentitiesDeps,
} from "./official-linked-identities"

const date = z.string().refine((value) => Number.isFinite(Date.parse(value)))
const snapshot = z.object({
  sessions: z.array(
    z.object({
      id: z.string(),
      current: z.boolean(),
      userAgent: z.string().nullable(),
      createdAt: date,
      lastActiveAt: date,
      expiresAt: date,
    })
  ),
  passkeys: z.array(z.object({ id: z.string(), name: z.string().nullable(), createdAt: date })),
  activity: z.array(
    z.object({
      id: z.number(),
      at: date,
      kind: z.enum([
        "signedIn",
        "sessionEnded",
        "othersEnded",
        "passkeyAdded",
        "passkeyRemoved",
        "passkeyUsed",
      ]),
    })
  ),
})
export type AccountAccessSnapshot = z.infer<typeof snapshot>
export type SessionTarget = { sessionId: string } | { others: true }
export type PasskeyAction = { enroll: true } | { passkeyId: string }
type Session = Pick<LogtoSession, "issuer" | "accessToken">

export class AccountAccessError extends Error {
  constructor(readonly code: "unsupported" | "stale" | "expired" | "lastMethod" | "failed") {
    super(code)
  }
}

async function send(
  session: Session,
  body: SessionTarget | { passkeyId: string; id_token: string } | null,
  deps: OfficialIdentitiesDeps
) {
  const fetchImpl = deps.fetchImpl ?? (createPlatformFetch() as unknown as typeof fetch)
  const response = await fetchImpl(new URL("/api/account/access", session.issuer).href, {
    method: body ? "DELETE" : "GET",
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      accept: "application/json",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: deps.signal,
  })
  if (response.status === 404) throw new AccountAccessError(body ? "stale" : "unsupported")
  if (response.status === 401 || response.status === 403) throw new AccountAccessError("expired")
  if (response.status === 409 && body && "passkeyId" in body)
    throw new AccountAccessError("lastMethod")
  if (!response.ok) throw new AccountAccessError("failed")
  return snapshot.parse(await response.json())
}

export function readAccountAccess(session: Session, deps: OfficialIdentitiesDeps = {}) {
  return send(session, null, deps)
}
export function endAccountSessions(
  session: Session,
  target: SessionTarget,
  deps: OfficialIdentitiesDeps = {}
) {
  return send(session, target, deps)
}

export function changeRecoveryPasskey(
  deployment: OfficialDeployment,
  current: Session,
  { drivers, redirectUri, clientKind }: PlatformSignInDrivers,
  action: PasskeyAction,
  deps: MutateOfficialIdentityDeps = {}
) {
  const sub = stringClaim(decodeJwtPayload(current.accessToken), "sub")
  if (!sub) throw new AccountAccessError("expired")
  return withFreshOfficialAuth(
    deployment,
    drivers,
    {
      redirectUri,
      clientKind,
      ...("enroll" in action ? { enrollPasskeyFor: sub } : {}),
    },
    current,
    deps,
    async (fresh) => {
      // WebAuthn runs only on the issuer origin before the PKCE callback. Read with
      // the original login so the "current" badge stays on the right device.
      if ("enroll" in action) return readAccountAccess(current, deps)
      return send(current, { passkeyId: action.passkeyId, id_token: fresh.idToken! }, deps)
    }
  )
}

const noticeSchema = z.object({
  notice: z
    .object({
      id: z.number(),
      at: date,
      kind: z.enum(["passkeyAdded", "passkeyRemoved", "passkeyUsed"]),
    })
    .nullable(),
})

/** Read just one recovery event when an existing login returns to the foreground. */
export async function latestRecoveryNotice(session: Session, deps: OfficialIdentitiesDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? (createPlatformFetch() as unknown as typeof fetch)
  const response = await fetchImpl(
    new URL("/api/account/access?notice=latest", session.issuer).href,
    {
      headers: { authorization: `Bearer ${session.accessToken}`, accept: "application/json" },
      signal: deps.signal,
    }
  )
  if (!response.ok) return null
  return noticeSchema.parse(await response.json()).notice
}
