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

import Dexie, { type Table } from "dexie"

import {
  externalIdentityId,
  isWorkspaceSeatActive,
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
  /** When the seat ends; omitted for a seat without an end. */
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
 * workspace id in another org is another workspace.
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

/** Apply memberships/me atomically. Unchanged seats keep their original timestamps. */
export async function replaceUserMemberships(
  input: {
    userId: string
    orgId: string
    orgRole?: OrgRole
    workspaces: readonly Pick<WorkspaceMembership, "workspaceId" | "role" | "expiresAt">[]
  },
  now: number
): Promise<void> {
  const { orgId, userId, orgRole, workspaces } = input
  const db = getDb()
  await db.transaction("rw", db.orgMemberships, db.workspaceMemberships, async () => {
    const [org, rows] = await Promise.all([
      getOrgMembership(orgId, userId),
      listWorkspacesForUser(userId, orgId),
    ])
    if (orgRole !== org?.role) {
      if (orgRole)
        await db.orgMemberships.put({
          id: orgMembershipId(orgId, userId),
          orgId,
          userId,
          role: orgRole,
          createdAt: org?.createdAt ?? now,
          updatedAt: now,
        })
      else if (org) await db.orgMemberships.delete(org.id)
    }
    // Remove by stored primary key, including rows from before org-scoped keys.
    const remaining = new Map(rows.map((row) => [row.id, row]))
    const changes: WorkspaceMembership[] = []
    for (const { workspaceId, role, expiresAt } of workspaces) {
      const id = workspaceMembershipId(orgId, workspaceId, userId)
      const existing = remaining.get(id)
      remaining.delete(id)
      // A self snapshot can explicitly supersede an undisclosed roster role.
      if (
        existing?.role === role &&
        existing.expiresAt === expiresAt &&
        (orgRole || existing.rosterOrgRole === undefined)
      )
        continue
      changes.push({
        id,
        orgId,
        workspaceId,
        userId,
        role,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      })
    }
    if (remaining.size) await db.workspaceMemberships.bulkDelete([...remaining.keys()])
    if (changes.length) await db.workspaceMemberships.bulkPut(changes)
  })
}

/**
 * Drop every roster row of one workspace in one org.
 *
 * For a workspace the server has explicitly refused to show this person (its
 * roster read answered 403 or 404), not for one whose read merely failed: a
 * dropped connection says nothing about who is in it.
 */
export async function removeWorkspaceRoster(orgId: string, workspaceId: string): Promise<void> {
  // One handle throughout: the active database can change between two reads,
  // and another profile may hold a seat under the same key. An empty delete
  // still wakes every reader of the seats, hence the lookup.
  const { workspaceMemberships } = getDb()
  const ids = await workspaceMemberships
    .where("[orgId+workspaceId]")
    .equals([orgId, workspaceId])
    .primaryKeys()
  if (ids.length > 0) await workspaceMemberships.bulkDelete(ids)
}

/**
 * Drop the rosters of every workspace in one org that the directory no longer
 * lists. The directory IS the set this person can see; a roster for a
 * workspace outside it describes access the person can no longer observe and
 * must not keep showing.
 *
 * `exceptUserId` keeps that person's own seats: those are answered by
 * `memberships/me` (`replaceUserMemberships`), not by the directory.
 */
export async function pruneWorkspaceRosters(input: {
  orgId: string
  listed: ReadonlySet<string>
  exceptUserId?: string
}): Promise<void> {
  const db = getDb()
  // One index entry per workspace, so an unchanged directory costs a step per
  // workspace rather than a read of every seat in the org.
  const held = (await db.workspaceMemberships
    .where("[orgId+workspaceId]")
    .between([input.orgId, Dexie.minKey], [input.orgId, Dexie.maxKey])
    .uniqueKeys()) as unknown as [string, string][]
  const gone = held.filter(([, workspaceId]) => !input.listed.has(workspaceId))
  if (gone.length === 0) return
  await db.workspaceMemberships
    .where("[orgId+workspaceId]")
    .anyOf(gone)
    .filter((row) => row.userId !== input.exceptUserId)
    .delete()
}

/**
 * Forget one org's whole membership projection: every org seat and every
 * workspace seat held in it. For an org that refused this person outright
 * (offboarded, or the org suspended), where nothing it ever said about its
 * members is still this person's to see.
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
   * ADR-0149 §4. Undisclosed roles still count as organization membership.
   */
  guest: boolean
  /** Only roles confirmed by the roster are actionable from that roster. */
  orgRole?: OrgRole
}

/**
 * Everyone in a workspace, each marked guest or not.
 *
 * Org roles are read by these people's own keys: an organization can hold
 * thousands of people this workspace has never met.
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
    db.orgMemberships.bulkGet(
      memberships.map((membership) => orgMembershipId(orgId, membership.userId))
    ),
  ])

  const usersById = new Map(users.map((user) => [user.id, user]))
  const inOrg = new Map(orgMemberships.flatMap((row) => (row ? [[row.userId, row.role]] : [])))

  return memberships
    .map((membership) => {
      const user = usersById.get(membership.userId)
      const role = inOrg.get(membership.userId)
      return {
        membership,
        ...(user ? { user } : {}),
        guest: !role && membership.rosterOrgRole !== null,
        ...(role && membership.rosterOrgRole === role ? { orgRole: role } : {}),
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
  orgRole?: OrgRole | null
  /** When the seat ends. */
  expiresAt?: number
}

/**
 * Replace one workspace's roster with what the server reported.
 *
 * Scoped to that workspace of that org: the projection holds rows for other
 * workspaces (and for a same-id workspace in another org) this pull was never
 * told about, and wiping them would delete facts rather than refresh them.
 *
 * Keep undisclosed roles distinct from guests. Only an explicit role can
 * update the separate org-wide projection, which also receives memberships/me.
 */
export async function replaceWorkspaceRoster(input: {
  workspaceId: string
  orgId: string
  members: readonly RosterMemberInput[]
  now?: number
}): Promise<void> {
  const { orgId, workspaceId, members, now } = input
  await replaceWorkspaceRosters({ orgId, rosters: [{ workspaceId, members }], now })
}

/**
 * Replace several rosters of one org in one commit, in the order given (a
 * person can sit in more than one, and the last answer about them wins).
 *
 * Every view of people and seats re-reads on a commit, so an org of hundreds of
 * workspaces written one by one re-read them hundreds of times. The current
 * rows are read once for the whole batch, and only rows that end up different
 * are written, so an identical refresh wakes nothing.
 */
export async function replaceWorkspaceRosters(input: {
  orgId: string
  rosters: readonly { workspaceId: string; members: readonly RosterMemberInput[] }[]
  now?: number
}): Promise<void> {
  const { orgId, rosters } = input
  if (rosters.length === 0) return
  const now = input.now ?? Date.now()
  const db = getDb()
  const userIds = [...new Set(rosters.flatMap(({ members }) => members.map((m) => m.userId)))]

  await db.transaction("rw", db.users, db.orgMemberships, db.workspaceMemberships, async () => {
    const [existing, users, memberships] = await Promise.all([
      db.workspaceMemberships
        .where("[orgId+workspaceId]")
        .anyOf(rosters.map(({ workspaceId }) => [orgId, workspaceId]))
        .toArray(),
      db.users.bulkGet(userIds),
      db.orgMemberships.bulkGet(userIds.map((userId) => orgMembershipId(orgId, userId))),
    ])
    const people = new RowChanges(new Map(users.flatMap((row) => (row ? [[row.id, row]] : []))))
    const roles = new RowChanges(
      new Map(memberships.flatMap((row) => (row ? [[row.id, row]] : [])))
    )
    const seats = new RowChanges(new Map(existing.map((row) => [row.id, row])))
    const seatsOf = new Map<string, WorkspaceMembership[]>()
    for (const row of existing) {
      const held = seatsOf.get(row.workspaceId)
      if (held) held.push(row)
      else seatsOf.set(row.workspaceId, [row])
    }

    for (const { workspaceId, members } of rosters) {
      const keep = new Set(members.map((member) => member.userId))
      for (const row of seatsOf.get(workspaceId) ?? []) {
        if (!keep.has(row.userId) || !isCanonicalWorkspaceMembership(row)) seats.delete(row.id)
      }
      for (const { userId, role, expiresAt, orgMember, ...member } of members) {
        const user = people.get(userId)
        const displayName = member.displayName || user?.displayName || userId
        if (displayName !== user?.displayName) {
          people.put({
            ...user,
            id: userId,
            displayName,
            createdAt: user?.createdAt ?? now,
            updatedAt: now,
          })
        }
        const seatId = workspaceMembershipId(orgId, workspaceId, userId)
        const seat = seats.get(seatId)
        const rosterOrgRole = orgMember ? (member.orgRole ?? null) : undefined
        if (
          role !== seat?.role ||
          expiresAt !== seat?.expiresAt ||
          rosterOrgRole !== seat?.rosterOrgRole
        ) {
          seats.put({
            id: seatId,
            workspaceId,
            orgId,
            userId,
            role,
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            ...(rosterOrgRole !== undefined ? { rosterOrgRole } : {}),
            createdAt: seat?.createdAt ?? now,
            updatedAt: now,
          })
        }
        const roleId = orgMembershipId(orgId, userId)
        const current = roles.get(roleId)
        if (!orgMember) {
          if (current) roles.delete(roleId)
        } else if (member.orgRole && member.orgRole !== current?.role) {
          // Older servers and readers without org-wide roles only know membership.
          roles.put({
            id: roleId,
            orgId,
            userId,
            role: member.orgRole,
            createdAt: current?.createdAt ?? now,
            updatedAt: now,
          })
        }
      }
    }
    await seats.commit(db.workspaceMemberships)
    await people.commit(db.users)
    await roles.commit(db.orgMemberships)
  })
}

/** Rows as a batch leaves them, and which of them differ from what was read. */
class RowChanges<T extends { id: string }> {
  private readonly changed = new Map<string, T | null>()

  constructor(private readonly rows: Map<string, T>) {}

  get(id: string): T | undefined {
    return this.changed.has(id) ? (this.changed.get(id) ?? undefined) : this.rows.get(id)
  }

  put(row: T): void {
    this.changed.set(row.id, row)
  }

  delete(id: string): void {
    this.changed.set(id, null)
  }

  async commit(table: Table<T, string>): Promise<void> {
    const puts = [...this.changed.values()].filter((row): row is T => row !== null)
    const deletes = [...this.changed].flatMap(([id, row]) =>
      row === null && this.rows.has(id) ? [id] : []
    )
    if (deletes.length) await table.bulkDelete(deletes)
    if (puts.length) await table.bulkPut(puts)
  }
}

/**
 * Where this person stands across every Org on this machine.
 *
 * The Lark principals card reads it to say what a bound IM sender actually
 * has: `unaffiliated` is the honest answer for somebody the registry knows and
 * nobody has given access to, and it is the state most of them are in.
 */
export async function resolvePersonStanding(
  userId: string,
  now: number = Date.now()
): Promise<PersonStanding> {
  const db = getDb()
  const [orgMemberships, seats] = await Promise.all([
    db.orgMemberships.where("userId").equals(userId).count(),
    db.workspaceMemberships.where("userId").equals(userId).toArray(),
  ])
  // An undisclosed org role outlives the seat that reported it; a guest does not.
  const hasUndisclosedRole = seats.some((seat) => seat.rosterOrgRole === null)
  const workspaceMemberships = seats.filter((seat) => isWorkspaceSeatActive(seat, now))
  return personStandingFrom({
    orgMemberships: orgMemberships || Number(hasUndisclosedRole),
    workspaceMemberships: workspaceMemberships.length,
  })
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
  now?: number
}): Promise<EffectiveWorkspaceAccess | null> {
  const [orgMembership, workspaceMembership] = await Promise.all([
    getOrgMembership(input.orgId, input.userId),
    getWorkspaceMembership(input.orgId, input.workspaceId, input.userId),
  ])
  return resolveWorkspaceAccess({
    orgMembership: orgMembership ?? null,
    workspaceMembership: workspaceMembership ?? null,
    now: input.now ?? Date.now(),
  })
}
