import { bindPersonalOperationSources, personalOperationSources } from "./personal-operation"
/** Host-owned run taint and message provenance, separate from credential authority. */
import Dexie from "dexie"
import type { UIMessage } from "ai"
import {
  mergePersonalMarks,
  preservePersonalMarkMetadata,
  type ActingIdentityV1,
  type PersonalMarkV1,
  type PrincipalRefV1,
} from "@cognia/plugin-contract/types/execution/acting-identity"
import type { ChatSession } from "@cognia/agent-config-types"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"
import { getDb } from "@/lib/db/schema"
import { resolveExecutingRun, resolveRunActingIdentity } from "./acting-authority"
import type { PersonalCredentialContext, PersonalCredentialSource } from "./personal-credential"
import { effectivePersonalMarks } from "@cognia/plugin-contract/types/execution/personal-visibility"
export { effectivePersonalMarks } from "@cognia/plugin-contract/types/execution/personal-visibility"

/** Admission cannot release the credential until the whole ancestry commits. */
export async function markPersonalCredential(
  context: PersonalCredentialContext,
  identity: ActingIdentityV1,
  person: PrincipalRefV1,
  source: PersonalCredentialSource
): Promise<void> {
  const db = getDb()
  const run = await resolveExecutingRun(context.sessionId, context.executionRunId, {
    delivery: source === "lark-user" && context.delivery,
  })
  if (!run || getDb() !== db) throw new Error("Personal mark execution unavailable")
  const mark: PersonalMarkV1 = { person, source, markedAt: Date.now() }
  await persistRunPersonalMarks(db, run, identity, [mark], context)
}

/** Host recall must commit its source taint before releasing context or tool output. */
export async function addPersonalMarksToRun(
  context: { sessionId?: string; executionRunId?: string },
  marks: readonly PersonalMarkV1[]
): Promise<void> {
  if (!marks.length) return
  const db = getDb()
  const run = await resolveExecutingRun(context.sessionId, context.executionRunId)
  const identity = await resolveRunActingIdentity(context.sessionId, context.executionRunId)
  if (!run || !identity || getDb() !== db) throw new Error("Personal mark execution unavailable")
  await persistRunPersonalMarks(db, run, identity, marks, context)
}

async function persistRunPersonalMarks(
  db: ReturnType<typeof getDb>,
  run: ExecutionRun,
  identity: ActingIdentityV1,
  incoming: readonly PersonalMarkV1[],
  admission: { sessionId?: string; executionRunId?: string }
): Promise<void> {
  const { appendRunEventInsideTransaction, semanticRunEvent } =
    await import("@/lib/db/execution-runs")
  await db.transaction(
    "rw",
    db.executionRuns,
    db.executionRunEvents,
    db.notificationProjectionWork,
    async () => {
      let segmentIdentity = identity
      let rootId = identity.rootRunId ?? run.actingIdentity?.rootRunId
      const visited = new Set<string>()
      let id: string | undefined = run.id
      let reachedRoot = false
      for (let depth = 0; id && depth < 32; depth++) {
        if (visited.has(id)) throw new Error("Personal mark ancestry cycle")
        visited.add(id)
        const current: ExecutionRun | undefined = await db.executionRuns.get(id)
        if (!current?.actingIdentity) throw new Error("Personal mark ancestor unavailable")
        if (current.actingIdentity.rootRunId && current.actingIdentity.rootRunId !== rootId)
          throw new Error("Personal mark identity changed")
        if (id === rootId || (!rootId && !current.parentRunId)) {
          if (JSON.stringify(current.actingIdentity) !== JSON.stringify(segmentIdentity))
            throw new Error("Personal mark authority changed")
          reachedRoot = true
        }
        let marks = current.personalMarks ?? []
        for (const mark of incoming) {
          const merged = mergePersonalMarks(marks, [mark])
          if (JSON.stringify(merged) === JSON.stringify(marks)) continue
          marks = merged
          await db.executionRuns.update(id, { personalMarks: marks })
          await appendRunEventInsideTransaction(
            db,
            id,
            semanticRunEvent(
              "personal.marked",
              { mark },
              { visibility: "private", ts: mark.markedAt }
            )
          )
        }
        if (reachedRoot && !current.parentRunId) break
        if (reachedRoot && current.parentRunId) {
          const parent = await db.executionRuns.get(current.parentRunId)
          if (!parent?.actingIdentity) throw new Error("Personal mark source unavailable")
          segmentIdentity = parent.actingIdentity
          rootId = segmentIdentity.rootRunId
          reachedRoot = false
        }
        // Follow every parent, never jump straight over a team/plan/delegation.
        id = current.parentRunId ?? (rootId !== current.id ? rootId : undefined)
      }
      if (!reachedRoot || getDb() !== db) throw new Error("Personal mark identity root unavailable")
    }
  )
  const { fencePersonalEgressSessions, invalidatePersonalEgressCache } =
    await import("./personal-egress")
  if (getDb() !== db) throw new Error("Personal mark database changed")
  invalidatePersonalEgressCache(run.id)
  await fencePersonalEgressSessions(admission, run.id)
  if (getDb() !== db) throw new Error("Personal mark database changed")
}

// Only Host writers bind generated message ids. Model/plugin metadata is never
// used to choose a run. Weak database ownership prevents cross-account reuse.
const messageRuns = new WeakMap<ReturnType<typeof getDb>, Map<string, readonly string[]>>()
export function bindPersonalMessageRun(
  messageId: string,
  runId: string | readonly string[] | undefined
): void {
  if (!runId) return
  const runIds = typeof runId === "string" ? [runId] : runId
  const db = getDb()
  let bindings = messageRuns.get(db)
  if (!bindings) messageRuns.set(db, (bindings = new Map()))
  bindings.set(messageId, [...new Set([...(bindings.get(messageId) ?? []), ...runIds])])
}

/** Drop per-database message-to-run bindings when a test snapshot restores the same DB object. */
export function __resetPersonalMarksForDatabase(db: ReturnType<typeof getDb> = getDb()): void {
  messageRuns.delete(db)
  messageEgressBlocked.delete(db)
  messageEgressSources.delete(db)
}

/** Retain the exact Host producer for effects caused by message rendering. */
const messageEgressBlocked = new WeakMap<ReturnType<typeof getDb>, Set<string>>()
const messageEgressSources = new WeakMap<
  ReturnType<typeof getDb>,
  Map<string, PersonalCredentialContext>
>()
export function bindPersonalMessageEgressSource(
  messageId: string,
  source: PersonalCredentialContext | undefined
): void {
  if (!source) return
  const db = getDb()
  let bindings = messageEgressSources.get(db)
  if (!bindings) messageEgressSources.set(db, (bindings = new Map()))
  const previous = bindings.get(messageId)
  bindings.set(messageId, previous ? bindPersonalOperationSources({}, [previous, source]) : source)
  const pending: object[] = [source],
    seen = new Set<object>(),
    ids: string[] = []
  let blocked = false
  while (pending.length) {
    const item = pending.pop()!
    if (seen.has(item)) continue
    if (seen.size >= 128) {
      blocked = true
      break
    }
    seen.add(item)
    if ("executionRunId" in item && typeof item.executionRunId === "string" && item.executionRunId)
      ids.push(item.executionRunId)
    if ("personalEgressBlocked" in item && item.personalEgressBlocked) blocked = true
    pending.push(...(personalOperationSources(item) ?? []))
  }
  if (ids.length) bindPersonalMessageRun(messageId, ids)
  if (blocked) {
    let set = messageEgressBlocked.get(db)
    if (!set) messageEgressBlocked.set(db, (set = new Set()))
    set.add(messageId)
  }
}
export async function personalMessageEgressSource(
  messageId: string | undefined
): Promise<import("./personal-egress").PersonalEgressContext> {
  if (!messageId) return {}
  const db = getDb()
  const source = messageEgressSources.get(db)?.get(messageId)
  const message = await db.messages.get(messageId)
  if (getDb() !== db) return { personalEgressBlocked: true }
  const metadata = message?.metadata as
    { personalMarks?: readonly unknown[]; hostPersonalEgressBlocked?: boolean } | undefined
  if (
    metadata?.personalMarks?.length ||
    metadata?.hostPersonalEgressBlocked ||
    messageEgressBlocked.get(db)?.has(messageId)
  )
    return { personalEgressBlocked: true }
  if (source) return source
  const runIds = messageRuns.get(db)?.get(messageId)
  if (runIds?.length)
    return { personalSources: runIds.map((executionRunId) => ({ executionRunId })) }
  return message ? {} : { personalEgressBlocked: true }
}

/** Only messages produced/changed by this exact Host event belong to its run. */
export function bindPersonalMessageChanges(
  before: readonly UIMessage[],
  after: readonly UIMessage[],
  runId: string | undefined
): void {
  const previous = new Map(before.map((message) => [message.id, message]))
  for (const message of after) {
    if (
      previous.get(message.id) !== message &&
      (message.role === "assistant" ||
        message.parts.some((part) => part.type.startsWith("tool-") || part.type === "dynamic-tool"))
    )
      bindPersonalMessageRun(message.id, runId)
  }
}

/** Read only Host-attributed producer marks; missing attribution is not taint. */
export async function personalMessageAttributedMarks(messageId: string): Promise<PersonalMarkV1[]> {
  const db = getDb()
  const marks: PersonalMarkV1[] = []
  for (const runId of messageRuns.get(db)?.get(messageId) ?? []) {
    const { readRunPersonalTaint } = await import("./personal-sink")
    marks.push(...(await readRunPersonalTaint({ executionRunId: runId })).marks)
  }
  if (getDb() !== db) throw new Error("Personal message database changed")
  return mergePersonalMarks(marks)
}

/** Dexie replaces Promise within transactions, so instanceof is not reliable. */
export function isPendingPersonalMetadata(
  value: ReturnType<typeof personalMessageMetadata>
): value is Promise<Record<string, unknown> | undefined> {
  return !!value && typeof value.then === "function"
}

/** Read at the actual DB write, including delayed streaming/prepared deltas. */
export function personalMessageMetadata(
  messageId: string,
  incoming: Record<string, unknown> | undefined,
  previous: Record<string, unknown> | undefined,
  state: { rowExists: boolean }
): Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined> {
  const db = getDb()
  const runIds = messageRuns.get(db)?.get(messageId)
  const finish = (hostMarks?: PersonalMarkV1[]) => {
    if (getDb() !== db) throw new Error("Personal message database changed")
    const marks = mergePersonalMarks(
      previous?.personalMarks as PersonalMarkV1[] | undefined,
      runIds ? hostMarks : (incoming?.personalMarks as PersonalMarkV1[] | undefined)
    )
    const metadata = { ...incoming }
    if (previous?.hostPersonalEgressBlocked || messageEgressBlocked.get(db)?.has(messageId))
      metadata.hostPersonalEgressBlocked = true
    else delete metadata.hostPersonalEgressBlocked
    if (runIds) delete metadata.personalMarks
    if (marks.length) metadata.personalMarks = marks
    // This path consumes producer output. Only the Host bound-session rule
    // below its caller may version a new row; output cannot supply that proof.
    delete metadata.personalMarkVersion
    return preservePersonalMarkMetadata(metadata, previous, { rowExists: state.rowExists })
  }
  // Keep ordinary writes synchronous inside their existing Dexie transaction.
  if (!runIds) return finish()
  const read = async () => {
    const marks: PersonalMarkV1[] = []
    for (const runId of runIds) {
      let id: string | undefined = runId
      const visited = new Set<string>()
      while (id) {
        if (visited.has(id) || visited.size >= 32)
          throw new Error("Personal message ancestry cycle")
        visited.add(id)
        const run: ExecutionRun | undefined = await db.executionRuns.get(id)
        if (!run) throw new Error("Personal message execution unavailable")
        marks.push(...(run.personalMarks ?? []))
        // Confirmation can change the credential/reader root, but its output
        // still consumes the structural source, including later source marks.
        id =
          run.parentRunId ??
          (run.actingIdentity?.rootRunId !== id ? run.actingIdentity?.rootRunId : undefined)
      }
    }
    return finish(marks)
  }
  return (async () => {
    return Dexie.currentTransaction && !transactionCoversExecutionRuns(Dexie.currentTransaction)
      ? await Dexie.waitFor(Dexie.ignoreTransaction(read))
      : await read()
  })()
}

/**
 * Whether the transaction a write runs in can read `executionRuns` itself. A
 * Dexie sub-transaction shares its parent's IndexedDB transaction, so the
 * whole chain counts, not only the narrower scope the innermost one named.
 * Reading around a chain that holds the store waits for that chain to commit
 * while the chain waits for the read: durable chat acceptance commits a
 * framed background result's transcript row exactly that way.
 */
function transactionCoversExecutionRuns(transaction: Dexie.Transaction): boolean {
  for (let current: Dexie.Transaction | undefined | null = transaction; current;) {
    if (current.storeNames.includes("executionRuns")) return true
    current = current.parent
  }
  return false
}

/** Materialize a legacy read-time mark on a portable copy, never on its source row.
 * Lark and Slack expose a connected platform person; older adapters without such an
 * identity belong to the Host's local person. Neither choice grants authority.
 */
export async function personalMessageForCopy<
  T extends { sessionId: string; createdAt: number; metadata?: Record<string, unknown> },
>(
  db: ReturnType<typeof getDb>,
  message: T,
  knownSession?: Pick<ChatSession, "platformBinding">
): Promise<T & { metadata?: Record<string, unknown> }> {
  if (
    (message.metadata?.personalMarks as PersonalMarkV1[] | undefined)?.length ||
    message.metadata?.personalMarkVersion === 1
  )
    return message
  const session = knownSession ?? (await db.sessions.get(message.sessionId))
  const binding = session?.platformBinding
  if (!binding) return message
  const context = await personalMarkContextForSession(db, session)
  const personalMarks = effectivePersonalMarks(message, session, context)
  return { ...message, metadata: { ...message.metadata, personalMarks } }
}

/** Shared Host-owned connected-person source for copies and history visibility. */
export async function personalMarkContextForSession(
  db: ReturnType<typeof getDb>,
  session: Pick<ChatSession, "platformBinding"> | undefined
): Promise<{ boundPerson: PrincipalRefV1; source: string }> {
  const binding = session?.platformBinding
  if (!binding) return { boundPerson: { kind: "local-person" }, source: "integration-user" }
  const adapter = await db.adapterInstances.get(binding.adapterId)
  const connected = adapter?.settings.connectedUser as
    { openId?: unknown; unionId?: unknown } | undefined
  const slack = adapter?.settings.connectedTeam as { authedUserId?: unknown } | undefined
  const person: PrincipalRefV1 =
    binding.platform === "lark" && typeof connected?.openId === "string" && connected.openId
      ? {
          kind: "platform",
          platform: binding.platform,
          adapterId: binding.adapterId,
          remoteUserId: connected.openId,
          ...(typeof connected.unionId === "string" ? { unionId: connected.unionId } : {}),
        }
      : binding.platform === "slack" &&
          typeof slack?.authedUserId === "string" &&
          slack.authedUserId
        ? {
            kind: "platform",
            platform: binding.platform,
            adapterId: binding.adapterId,
            remoteUserId: slack.authedUserId,
          }
        : { kind: "local-person" }
  return {
    boundPerson: person,
    source:
      binding.platform === "lark"
        ? "lark-user"
        : binding.platform === "slack"
          ? "slack-user"
          : "integration-user",
  }
}
