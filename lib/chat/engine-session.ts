/**
 * Reading and moving a thread's engine pointer (ADR-0268 §9).
 *
 * Pure functions over `ChatSession.engineSession`. Every writer builds the
 * next value here and stores it whole inside one Dexie transaction
 * (`updateEngineSession` in `lib/db/sessions.ts`), so two writers that touch
 * different parts of it (a captured native id and a transcript invalidation,
 * say) cannot lose each other's change.
 */

import type {
  EngineSession,
  EngineSessionEngine,
  EngineSessionLink,
  EngineSessionStorage,
} from "@cognia/agent-config-types"

/** The sidecar's two rails: Claude Code and Cognia's own loop. */
export type SidecarEngine = Exclude<EngineSessionEngine, "external">

export function isSidecarEngine(engine: string | undefined): engine is SidecarEngine {
  return engine === "claude-agent-sdk" || engine === "ai-sdk"
}

/**
 * The sidecar conversation the pointer names, on either rail, or on `engine`
 * when one is given. What "this thread has a resumable built-in conversation"
 * means everywhere.
 */
export function sidecarNativeId(
  session: EngineSession | undefined,
  engine?: SidecarEngine
): string | undefined {
  if (!session || !isSidecarEngine(session.engine)) return undefined
  if (engine && session.engine !== engine) return undefined
  return session.nativeId
}

/**
 * The sidecar rail a send runs on, from its resolved execution spec. A send
 * without one (a caller that built options by hand) runs Claude Code for
 * Anthropic and the Cognia loop for every other provider, as the sidecar does.
 */
export function sidecarEngineOfOptions(
  options: { execution?: { runtimeAdapter?: string }; provider?: string } | undefined
): SidecarEngine {
  const adapter = options?.execution?.runtimeAdapter
  if (adapter === "ai-sdk" || adapter === "claude-agent-sdk") return adapter
  return !options?.provider || options.provider === "anthropic" ? "claude-agent-sdk" : "ai-sdk"
}

/** The sidecar conversation the next turn forks, when the thread is a fresh tail branch. */
export function sidecarForkFrom(
  session: EngineSession | undefined,
  engine?: SidecarEngine
): string | undefined {
  if (!session || !isSidecarEngine(session.engine)) return undefined
  if (engine && session.engine !== engine) return undefined
  return session.forkFrom
}

/** The pointer's storage, while it names a sidecar conversation or fork. */
export function sidecarStorage(
  session: EngineSession | undefined
): EngineSessionStorage | undefined {
  if (!session || !isSidecarEngine(session.engine)) return undefined
  return session.nativeId || session.forkFrom ? session.storage : undefined
}

/** The external agent conversation the pointer names. */
export function externalLink(session: EngineSession | undefined): EngineSessionLink | undefined {
  if (session?.engine !== "external" || !session.agentId || !session.nativeId) return undefined
  return {
    agentId: session.agentId,
    nativeId: session.nativeId,
    ...(session.personalVisibilityDigest
      ? { personalVisibilityDigest: session.personalVisibilityDigest }
      : {}),
  }
}

/**
 * The pointer's external link in the shape the live process link uses
 * (`agentId` + `sessionId`), for the panels that prefer the live one.
 */
export function externalPanelLink(
  session: EngineSession | undefined
): { agentId: string; sessionId: string } | undefined {
  const link = externalLink(session)
  return link ? { agentId: link.agentId, sessionId: link.nativeId } : undefined
}

/** The pointer's external link first, then every retained gateway task, oldest first. */
export function externalLinks(session: EngineSession | undefined): EngineSessionLink[] {
  const current = externalLink(session)
  return [...(current ? [current] : []), ...(session?.retained ?? [])]
}

/**
 * Drop the native pointer; keep the transcript fence and the retained gateway
 * tasks. A sidecar digest stays too: it is the visibility the next sidecar
 * conversation is built under, stamped before the old one is let go. An
 * external pointer's digest belongs to that agent's link and goes with it.
 */
export function withoutNativeConversation(
  session: EngineSession | undefined
): EngineSession | undefined {
  if (!session) return undefined
  const digest = sidecarVisibilityDigest(session)
  return compact({
    ...(digest ? { personalVisibilityDigest: digest } : {}),
    ...(session.retained?.length ? { retained: session.retained } : {}),
    ...(session.generation ? { generation: session.generation } : {}),
    ...(session.invalidated ? { invalidated: session.invalidated } : {}),
    ...rewindableOf(session),
  })
}

/**
 * Drop the native pointer and the retained gateway tasks; keep the fence. For
 * a row that moves to another workspace or Host, or a copy that must not
 * share native state with its source.
 */
export function withoutEngineLinks(session: EngineSession | undefined): EngineSession | undefined {
  if (!session) return undefined
  return compact({
    ...(session.generation ? { generation: session.generation } : {}),
    ...(session.invalidated ? { invalidated: session.invalidated } : {}),
  })
}

/** Drop only the sidecar pointer (an external one stays). */
export function withoutSidecarConversation(
  session: EngineSession | undefined
): EngineSession | undefined {
  if (!session || !isSidecarEngine(session.engine)) return session
  return withoutNativeConversation(session)
}

/**
 * Cancel a fork that has not run yet. A conversation the row already resumes
 * stays; a pointer that was only the pending fork goes.
 */
export function withoutPendingFork(session: EngineSession | undefined): EngineSession | undefined {
  if (!session?.forkFrom) return session
  if (!session.nativeId) return withoutSidecarConversation(session)
  const { forkFrom: _pending, ...rest } = session
  return rest
}

/**
 * A sidecar rail captured its conversation id. A pending fork is complete, and
 * an external pointer this replaces stays reachable only as a retained gateway
 * task (`keepGatewayLink` decides which links are tasks).
 */
export function withSidecarConversation(
  session: EngineSession | undefined,
  engine: SidecarEngine,
  nativeId: string,
  options: {
    storage?: EngineSessionStorage
    isGatewayLink?: (nativeId: string) => boolean
  } = {}
): EngineSession {
  const storage =
    options.storage ??
    (session?.engine === engine && (session.nativeId === nativeId || session.forkFrom)
      ? session.storage
      : undefined)
  return compact({
    engine,
    nativeId,
    ...(storage ? { storage } : {}),
    // The send that opened this conversation stamped the digest it was built
    // under; an external pointer's digest belongs to that agent's link.
    ...(session?.engine !== "external" && session?.personalVisibilityDigest
      ? { personalVisibilityDigest: session.personalVisibilityDigest }
      : {}),
    ...retainedAfterLeaving(session, options.isGatewayLink),
    ...(session?.generation ? { generation: session.generation } : {}),
    ...(session?.invalidated ? { invalidated: session.invalidated } : {}),
    ...rewindableOf(session),
  })!
}

/**
 * The personal-visibility identity a sidecar turn builds its conversation
 * under: the pointer's, unless the pointer is an external agent's link.
 */
export function sidecarVisibilityDigest(session: EngineSession | undefined): string | undefined {
  return session?.engine === "external" ? undefined : session?.personalVisibilityDigest
}

/**
 * A sidecar turn is about to build under `digest`. An external pointer stops
 * being the pointer (a gateway task stays retained): this turn's engine will
 * replace it, and its digest must not be overwritten with this one.
 */
export function withSidecarVisibilityDigest(
  session: EngineSession | undefined,
  digest: string,
  isGatewayLink?: (nativeId: string) => boolean
): EngineSession {
  const base =
    session?.engine === "external"
      ? compact({
          ...retainedAfterLeaving(session, isGatewayLink),
          ...(session.generation ? { generation: session.generation } : {}),
          ...(session.invalidated ? { invalidated: session.invalidated } : {}),
          ...rewindableOf(session),
        })
      : session
  return { ...(base ?? {}), personalVisibilityDigest: digest }
}

/** A new branch forks `source`'s sidecar conversation on its first turn. */
export function sidecarForkOf(source: EngineSession | undefined): EngineSession | undefined {
  const nativeId = sidecarNativeId(source)
  if (!nativeId || !source?.engine) return undefined
  return compact({
    engine: source.engine,
    forkFrom: nativeId,
    ...(source.storage ? { storage: source.storage } : {}),
  })
}

/** The external agent's conversation becomes the pointer, with the retained task list given. */
export function withExternalConversation(
  session: EngineSession | undefined,
  link: EngineSessionLink,
  retained: readonly EngineSessionLink[]
): EngineSession {
  return compact({
    engine: "external",
    agentId: link.agentId,
    nativeId: link.nativeId,
    ...(link.personalVisibilityDigest
      ? { personalVisibilityDigest: link.personalVisibilityDigest }
      : {}),
    ...(retained.length ? { retained: [...retained] } : {}),
    ...(session?.generation ? { generation: session.generation } : {}),
    ...(session?.invalidated ? { invalidated: session.invalidated } : {}),
    ...rewindableOf(session),
  })!
}

/** Drop every external link (pointer and retained), leaving a sidecar pointer alone. */
export function withoutExternalLinks(
  session: EngineSession | undefined
): EngineSession | undefined {
  if (!session) return undefined
  const base = session.engine === "external" ? withoutNativeConversation(session) : session
  if (!base) return undefined
  const { retained: _retained, ...rest } = base
  return compact(rest)
}

/** Restamp the visibility digest on the pointer and every retained link whose id matches. */
export function withLinkVisibilityDigest(
  session: EngineSession | undefined,
  nativeId: string,
  digest: string
): EngineSession | undefined {
  if (!session) return undefined
  return compact({
    ...session,
    ...(session.nativeId === nativeId ? { personalVisibilityDigest: digest } : {}),
    ...(session.retained
      ? {
          retained: session.retained.map((link) =>
            link.nativeId === nativeId ? { ...link, personalVisibilityDigest: digest } : link
          ),
        }
      : {}),
  })
}

/**
 * A transcript change the engine must not carry across: a new generation it
 * rebuilds under. A destructive edit also forgets every rewindable
 * conversation, whose history no longer matches what the thread shows; a
 * rewind (`keepRewindable`) is the one change that leaves them true.
 */
export function withInvalidatedTranscript(
  session: EngineSession | undefined,
  generation: string,
  options: { keepRewindable?: boolean } = {}
): EngineSession {
  const { rewindable: _forgotten, ...rest } = session ?? {}
  return {
    ...(options.keepRewindable ? (session ?? {}) : rest),
    generation,
    invalidated: generation,
  }
}

const MIRROR_EDIT_PREFIX = "mirror:"

/**
 * The generation of a transcript change that a device made to its own copy of
 * a conversation another Host runs. That Host never saw the change. Its own
 * generations reach the copy with its rows, and say nothing about the device.
 */
export function mirrorEditGeneration(): string {
  return `${MIRROR_EDIT_PREFIX}${crypto.randomUUID()}`
}

/** Whether this device's copy was changed since the Host's row last replaced it. */
export function editedInMirror(session: EngineSession | undefined): boolean {
  return session?.generation?.startsWith(MIRROR_EDIT_PREFIX) === true
}

/** At most this many rewindable conversations are remembered, newest last. */
export const REWINDABLE_CONVERSATIONS_MAX = 16

/** The native conversations a rewind may cut in place (`EngineSession.rewindable`). */
export function rewindableConversations(session: EngineSession | undefined): readonly string[] {
  return session?.rewindable ?? []
}

/**
 * `nativeId` holds exactly the thread's transcript at every reply recorded
 * from it (it began on an empty thread, or as a rewind's cut), so a later
 * rewind may cut it too.
 */
export function withRewindableConversation(
  session: EngineSession | undefined,
  nativeId: string
): EngineSession {
  const kept = (session?.rewindable ?? []).filter((id) => id !== nativeId)
  return {
    ...(session ?? {}),
    rewindable: [...kept, nativeId].slice(-REWINDABLE_CONVERSATIONS_MAX),
  }
}

/** The engine rebuilt under `invalidationId`; a newer invalidation stays pending. */
export function withAcknowledgedTranscript(
  session: EngineSession | undefined,
  invalidationId: string
): EngineSession | undefined {
  if (session?.invalidated !== invalidationId) return session
  const { invalidated: _done, ...rest } = session
  return compact(rest)
}

function rewindableOf(session: EngineSession | undefined): Pick<EngineSession, "rewindable"> {
  return session?.rewindable?.length ? { rewindable: session.rewindable } : {}
}

/** `undefined` for a pointer with nothing left in it, so the column disappears. */
function compact(session: EngineSession): EngineSession | undefined {
  const entries = Object.entries(session).filter(([, value]) => value !== undefined)
  return entries.length ? (Object.fromEntries(entries) as EngineSession) : undefined
}

function retainedAfterLeaving(
  session: EngineSession | undefined,
  isGatewayLink: ((nativeId: string) => boolean) | undefined
): Pick<EngineSession, "retained"> {
  const retained = [...(session?.retained ?? [])]
  const leaving = externalLink(session)
  if (
    leaving &&
    isGatewayLink?.(leaving.nativeId) &&
    !retained.some((link) => link.agentId === leaving.agentId && link.nativeId === leaving.nativeId)
  ) {
    retained.push(leaving)
  }
  return retained.length ? { retained } : {}
}
