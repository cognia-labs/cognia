// People, organisations and membership — the client's readable copy (ADR-0149).
//
// # This is a projection, not an authority
//
// ADR-0149 §6 makes the collaboration server authoritative for these rows. The
// copy here exists so a roster, an assignee picker or a member count renders
// without a round trip, and so the app still shows who someone is while
// offline. It is NOT where a permission is decided: once Batch 3 lands, a write
// is authorized by the server, which re-reads its own tables. A client that
// gates a destructive action on `resolveWorkspaceAccessFor` alone has moved the
// decision to the least trustworthy machine in the system.
//
// `lib/data-governance/table-catalog.ts` records that classification, so the
// backup and sync layers treat these rows as rebuildable rather than precious.
//
// # Why the ids are deterministic
//
// `orgMembershipId` and `workspaceMembershipId` derive the primary key from the
// pair they join, so re-inviting somebody updates one row instead of growing a
// second. Nothing here needs a uniqueness index to defend that.

import {
  externalIdentityId,
  orgMembershipId,
  personStandingFrom,
  resolveWorkspaceAccess,
  workspaceMembershipId,
  type EffectiveWorkspaceAccess,
  type ExternalIdentity,
  type ExternalIdentityProvider,
  type Org,
  type OrgMembership,
  type OrgRole,
  type PersonStanding,
  type User,
  type WorkspaceMembership,
  type WorkspaceRole,
} from "@/types/identity"

import { getDb, type CogniaDB } from "./schema"

export async function upsertUser(user: User): Promise<void> {
  await getDb().users.put(user)
}

export async function getUser(userId: string): Promise<User | undefined> {
  return getDb().users.get(userId)
}

export async function listUsers(userIds: readonly string[]): Promise<User[]> {
  if (userIds.length === 0) return []
  const rows = await getDb().users.bulkGet([...userIds])
  return rows.filter((row): row is User => row !== undefined)
}

export async function upsertOrg(org: Org): Promise<void> {
  await getDb().orgs.put(org)
}

export async function getOrg(orgId: string): Promise<Org | undefined> {
  return getDb().orgs.get(orgId)
}

export async function listOrgs(): Promise<Org[]> {
  return getDb().orgs.toArray()
}

export interface PutOrgMembershipInput {
  orgId: string
  userId: string
  role: OrgRole
  now?: number
}

export async function putOrgMembership(input: PutOrgMembershipInput): Promise<OrgMembership> {
  const now = input.now ?? Date.now()
  const id = orgMembershipId(input.orgId, input.userId)
  const db = getDb()
  const existing = await db.orgMemberships.get(id)
  const row: OrgMembership = {
    id,
    orgId: input.orgId,
    userId: input.userId,
    role: input.role,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  await db.orgMemberships.put(row)
  return row
}

export async function getOrgMembership(
  orgId: string,
  userId: string
): Promise<OrgMembership | undefined> {
  return getDb().orgMemberships.get(orgMembershipId(orgId, userId))
}

export async function listOrgMembers(orgId: string): Promise<OrgMembership[]> {
  return getDb().orgMemberships.where("orgId").equals(orgId).toArray()
}

export async function removeOrgMembership(orgId: string, userId: string): Promise<void> {
  await getDb().orgMemberships.delete(orgMembershipId(orgId, userId))
}

export interface PutWorkspaceMembershipInput {
  workspaceId: string
  orgId: string
  userId: string
  role: WorkspaceRole
  /** When the seat ends (F06); omitted for a seat without an end. */
  expiresAt?: number
  now?: number
}

export async function putWorkspaceMembership(
  input: PutWorkspaceMembershipInput
): Promise<WorkspaceMembership> {
  const now = input.now ?? Date.now()
  const id = workspaceMembershipId(input.orgId, input.workspaceId, input.userId)
  const db = getDb()
  const existing = await db.workspaceMemberships.get(id)
  const row: WorkspaceMembership = {
    id,
    workspaceId: input.workspaceId,
    orgId: input.orgId,
    userId: input.userId,
    role: input.role,
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  await db.workspaceMemberships.put(row)
  return row
}

export async function getWorkspaceMembership(
  orgId: string,
  workspaceId: string,
  userId: string
): Promise<WorkspaceMembership | undefined> {
  return getDb().workspaceMemberships.get(workspaceMembershipId(orgId, workspaceId, userId))
}

/**
 * Everyone the projection holds for one workspace of one org.
 *
 * Scoped by org because the server's workspace key is `(org_id, id)`: the same
 * workspace id in another org is another workspace (F25).
 */
export async function listWorkspaceMembers(
  orgId: string,
  workspaceId: string
): Promise<WorkspaceMembership[]> {
  return getDb()
    .workspaceMemberships.where("[orgId+workspaceId]")
    .equals([orgId, workspaceId])
    .toArray()
}

/** Every workspace this person holds, optionally narrowed to one Org. */
export async function listWorkspacesForUser(
  userId: string,
  orgId?: string
): Promise<WorkspaceMembership[]> {
  const table = getDb().workspaceMemberships
  return orgId
    ? table.where("[userId+orgId]").equals([userId, orgId]).toArray()
    : table.where("userId").equals(userId).toArray()
}

export async function removeWorkspaceMembership(
  orgId: string,
  workspaceId: string,
  userId: string
): Promise<void> {
  await getDb().workspaceMemberships.delete(workspaceMembershipId(orgId, workspaceId, userId))
}

/**
 * Whether a stored row sits under the key its own fields derive.
 *
 * A row written before the key carried the org (v270) does not, and must not
 * survive a replace that rewrites the same seat under the canonical key, or the
 * roster would show the person twice.
 */
function isCanonicalWorkspaceMembership(row: WorkspaceMembership): boolean {
  return row.id === workspaceMembershipId(row.orgId, row.workspaceId, row.userId)
}

/**
 * Bring this person's seats in one org to exactly `keep` (workspace ids).
 *
 * Deletes by the stored key, not a re-derived one, so a row under an older key
 * shape is removed rather than orphaned.
 */
export async function retainWorkspacesForUser(input: {
  userId: string
  orgId: string
  keep: ReadonlySet<string>
}): Promise<void> {
  const rows = await listWorkspacesForUser(input.userId, input.orgId)
  const stale = rows
    .filter((row) => !input.keep.has(row.workspaceId) || !isCanonicalWorkspaceMembership(row))
    .map((row) => row.id)
  if (stale.length > 0) await getDb().workspaceMemberships.bulkDelete(stale)
}

/**
 * Drop every roster row of one workspace in one org.
 *
 * For a workspace the server has explicitly refused to show this person (its
 * roster read answered 403 or 404), not for one whose read merely failed: a
 * dropped connection says nothing about who is in it (F35).
 */
export async function removeWorkspaceRoster(orgId: string, workspaceId: string): Promise<void> {
  const ids = await getDb()
    .workspaceMemberships.where("[orgId+workspaceId]")
    .equals([orgId, workspaceId])
    .primaryKeys()
  if (ids.length > 0) await getDb().workspaceMemberships.bulkDelete(ids)
}

/**
 * Drop the rosters of every workspace in one org that the directory no longer
 * lists. The directory IS the set this person can see; a roster for a
 * workspace outside it describes access the person can no longer observe and
 * must not keep showing (F35).
 *
 * `exceptUserId` keeps that person's own seats: those are answered by
 * `memberships/me` (`retainWorkspacesForUser`), not by the directory.
 */
export async function pruneWorkspaceRosters(input: {
  orgId: string
  listed: ReadonlySet<string>
  exceptUserId?: string
}): Promise<void> {
  const db = getDb()
  const stale = await db.workspaceMemberships
    .where("orgId")
    .equals(input.orgId)
    .filter((row) => !input.listed.has(row.workspaceId) && row.userId !== input.exceptUserId)
    .primaryKeys()
  if (stale.length > 0) await db.workspaceMemberships.bulkDelete(stale)
}

/**
 * Forget one org's whole membership projection: every org seat and every
 * workspace seat held in it. For an org that refused this person outright
 * (offboarded, or the org suspended), where nothing it ever said about its
 * members is still this person's to see (F35).
 */
export async function removeOrgMembershipProjection(orgId: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.orgMemberships, db.workspaceMemberships, async () => {
    await db.orgMemberships.where("orgId").equals(orgId).delete()
    await db.workspaceMemberships.where("orgId").equals(orgId).delete()
  })
}

export interface LinkExternalIdentityInput {
  userId: string
  provider: ExternalIdentityProvider
  subject: string
  tenant?: string
  label?: string
  now?: number
}

/**
 * Point an external subject at a person. Idempotent on `(provider, tenant,
 * subject)`, and re-linking to a different `User` is an update rather than a
 * second row — which is exactly what "this Lark account is actually Ada"
 * should do.
 */
export async function linkExternalIdentity(
  input: LinkExternalIdentityInput,
  db: CogniaDB = getDb()
): Promise<ExternalIdentity> {
  const now = input.now ?? Date.now()
  const row: ExternalIdentity = {
    id: externalIdentityId(input.provider, input.subject, input.tenant),
    userId: input.userId,
    provider: input.provider,
    subject: input.subject,
    linkedAt: now,
  }
  if (input.tenant) row.tenant = input.tenant
  if (input.label) row.label = input.label
  await db.externalIdentities.put(row)
  return row
}

export async function listExternalIdentities(userId: string): Promise<ExternalIdentity[]> {
  return getDb().externalIdentities.where("userId").equals(userId).toArray()
}

/** Which person is this external subject? `undefined` when nobody claimed it. */
export async function findUserIdByExternalIdentity(
  provider: ExternalIdentityProvider,
  subject: string,
  tenant?: string,
  db: CogniaDB = getDb()
): Promise<string | undefined> {
  const row = await db.externalIdentities.get(externalIdentityId(provider, subject, tenant))
  return row?.userId
}

/**
 * Which person is this external subject, when the tenant is not known?
 *
 * The primary key encodes the tenant, so `findUserIdByExternalIdentity` cannot
 * answer for a caller that holds only a subject — and the IM plane is exactly
 * that caller: a `feishuPrincipals` row carries `logtoSubject` but never the
 * Logto issuer the projection filed it under.
 *
 * Safe here because ADR-0149 decision 6 makes the self-hosted Logto the single
 * IdP, so one subject is one person. It stays safe if that ever stops being
 * true, because an ambiguous match REFUSES rather than picking: two people
 * behind one subject is a state where guessing attributes somebody's messages
 * to somebody else.
 */
export async function findUserIdByProviderSubject(
  provider: ExternalIdentityProvider,
  subject: string
): Promise<string | undefined> {
  const rows = await getDb()
    .externalIdentities.where("subject")
    .equals(subject)
    .filter((row) => row.provider === provider)
    .toArray()
  const userIds = new Set(rows.map((row) => row.userId))
  if (userIds.size !== 1) return undefined
  return rows[0]?.userId
}

/** One workspace member, with the guest question already answered. */
export interface WorkspaceRosterEntry {
  membership: WorkspaceMembership
  /** Absent when the projection holds a membership but not yet the person. */
  user?: User
  /**
   * Workspace membership without membership in the Org that owns it —
   * ADR-0149 §4. Derived on every read; nothing stores it, so a promotion
   * needs no second write and cannot be forgotten.
   */
  guest: boolean
}

/**
 * Everyone in a workspace, each marked guest or not.
 *
 * One `orgMemberships` read per distinct Org rather than per member: a
 * workspace's members almost all share its Org, so the per-member query would
 * ask the same question N times.
 */
export async function listWorkspaceRoster(
  orgId: string,
  workspaceId: string
): Promise<WorkspaceRosterEntry[]> {
  const memberships = await listWorkspaceMembers(orgId, workspaceId)
  if (memberships.length === 0) return []

  const db = getDb()
  const [users, orgMemberships] = await Promise.all([
    listUsers([...new Set(memberships.map((membership) => membership.userId))]),
    db.orgMemberships
      .where("orgId")
      .anyOf([...new Set(memberships.map((membership) => membership.orgId))])
      .toArray(),
  ])

  const usersById = new Map(users.map((user) => [user.id, user]))
  const inOrg = new Set(orgMemberships.map((row) => `${row.orgId}:${row.userId}`))

  return memberships
    .map((membership) => {
      const user = usersById.get(membership.userId)
      return {
        membership,
        ...(user ? { user } : {}),
        guest: !inOrg.has(`${membership.orgId}:${membership.userId}`),
      }
    })
    .sort((left, right) =>
      (left.user?.displayName ?? left.membership.userId).localeCompare(
        right.user?.displayName ?? right.membership.userId
      )
    )
}

export interface RosterMemberInput {
  userId: string
  displayName: string
  role: WorkspaceRole
  /** Whether the server says this person also belongs to the owning Org. */
  orgMember: boolean
  /** When the seat ends (F06). */
  expiresAt?: number
}

/**
 * Replace one workspace's roster with what the server reported.
 *
 * Scoped to that workspace of that org: the projection holds rows for other
 * workspaces (and for a same-id workspace in another org) this pull was never
 * told about, and wiping them would delete facts rather than refresh them.
 *
 * Writes an `orgMemberships` row for a member the server says is in the org,
 * and removes one for a member it says is not — because `guest` is derived
 * from exactly that absence. A stale org membership here is the difference
 * between somebody reading as a colleague and reading as a guest.
 */
export async function replaceWorkspaceRoster(input: {
  workspaceId: string
  orgId: string
  members: readonly RosterMemberInput[]
  now?: number
}): Promise<void> {
  const now = input.now ?? Date.now()
  const keep = new Set(input.members.map((member) => member.userId))

  // Scoped to this org's workspace, and deleting by the stored key: a row under
  // an older key shape for a kept member goes too, since it is rewritten below
  // under the canonical one.
  const existing = await listWorkspaceMembers(input.orgId, input.workspaceId)
  const stale = existing
    .filter((row) => !keep.has(row.userId) || !isCanonicalWorkspaceMembership(row))
    .map((row) => row.id)
  if (stale.length > 0) await getDb().workspaceMemberships.bulkDelete(stale)

  for (const member of input.members) {
    const existingUser = await getUser(member.userId)
    await upsertUser({
      id: member.userId,
      displayName: member.displayName || existingUser?.displayName || member.userId,
      ...(existingUser?.email ? { email: existingUser.email } : {}),
      ...(existingUser?.avatarUrl ? { avatarUrl: existingUser.avatarUrl } : {}),
      createdAt: existingUser?.createdAt ?? now,
      updatedAt: now,
    })
    await putWorkspaceMembership({
      workspaceId: input.workspaceId,
      orgId: input.orgId,
      userId: member.userId,
      role: member.role,
      ...(member.expiresAt !== undefined ? { expiresAt: member.expiresAt } : {}),
      now,
    })
    if (member.orgMember) {
      const current = await getOrgMembership(input.orgId, member.userId)
      // Only fill an absent one: the roster reports THAT somebody is in the
      // org, not with which role, and inventing `member` would overwrite an
      // owner with a demotion nobody asked for.
      if (!current) {
        await putOrgMembership({ orgId: input.orgId, userId: member.userId, role: "member", now })
      }
    } else {
      await removeOrgMembership(input.orgId, member.userId)
    }
  }
}

/**
 * Where this person stands across every Org on this machine.
 *
 * The Lark principals card reads it to say what a bound IM sender actually
 * has: `unaffiliated` is the honest answer for somebody the registry knows and
 * nobody has given access to, and it is the state most of them are in.
 */
export async function resolvePersonStanding(userId: string): Promise<PersonStanding> {
  const db = getDb()
  const [orgMemberships, workspaceMemberships] = await Promise.all([
    db.orgMemberships.where("userId").equals(userId).count(),
    db.workspaceMemberships.where("userId").equals(userId).count(),
  ])
  return personStandingFrom({ orgMemberships, workspaceMemberships })
}

export async function unlinkExternalIdentity(
  provider: ExternalIdentityProvider,
  subject: string,
  tenant?: string
): Promise<void> {
  await getDb().externalIdentities.delete(externalIdentityId(provider, subject, tenant))
}

/**
 * Read both membership layers and collapse them.
 *
 * A UI affordance — see the header. Use it to decide what to SHOW, never to
 * decide what may happen.
 */
export async function resolveWorkspaceAccessFor(input: {
  userId: string
  orgId: string
  workspaceId: string
}): Promise<EffectiveWorkspaceAccess | null> {
  const [orgMembership, workspaceMembership] = await Promise.all([
    getOrgMembership(input.orgId, input.userId),
    getWorkspaceMembership(input.orgId, input.workspaceId, input.userId),
  ])
  return resolveWorkspaceAccess({
    orgMembership: orgMembership ?? null,
    workspaceMembership: workspaceMembership ?? null,
  })
}
