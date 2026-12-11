/**
 * Create a conversation on the paired Host before this client activates it.
 *
 * A paired client's new chat used to exist only in its own database. The
 * Host's `sessions` table never heard of it, so every later write that needs
 * the row — a HostState `message.enqueue`, a direct turn's durable admission,
 * the Host's transcript persister — answered `session_not_found`, and the
 * conversation's replies were never kept where the turn ran.
 *
 * The client mints the id and names its choices (workspace, agent, model,
 * provider) as a closed, id-only seed on `session.create`; the Host keeps the
 * workspace and agent only if it owns them (a client's own workspace is
 * normal), then writes its row. Credentials are not part of the seed: each
 * turn carries them on its own direct Agent RPC options.
 *
 * Outcomes, from the caller's side:
 * - `host` — the Host created (or already had) the row.
 * - `local` — no paired Host negotiated HostState. The conversation is
 *   local-only.
 * - `pending` — the action is durably queued but the Host did not answer in
 *   time (offline, slow link). It is delivered in order once reachable.
 * - a thrown {@link HostSessionRefusedError} — the Host refused; the caller
 *   must not activate a conversation the Host will not run.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import {
  HOST_STATE_SESSION_EXECUTION_SEED_OPERATION,
  type HostStateSessionBaseSeed,
  type HostStateSessionExecutionSeed,
  type HostStateSessionSeed,
} from "@cognia/agent-config-types/host-state"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { activeHostFeatureManifest } from "@/stores/remote-host/remote-host-store"
import { supportsHostFeatureOperation } from "@/lib/platform/host-feature-manifest"

/** Long enough for an online Host's round trip, short enough not to stall "new chat". */
export const HOST_SESSION_CREATE_WAIT_MS = 5_000

/**
 * Refusals that mean the Host already has this conversation. Only a redelivery
 * of our own create can produce one, so it is the success it looks like.
 */
const ALREADY_ON_HOST = new Set(["host_state_session_exists"])
/** Refusals an older Host returns when it does not know `seed.execution`. */
const UNSUPPORTED_EXECUTION_SEED = new Set([
  "host_state_invalid_action",
  "host_state_invalid_submit_request",
])

export class HostSessionRefusedError extends Error {
  readonly code: string
  constructor(code: string) {
    super(`The paired host refused to create this conversation (${code})`)
    this.name = "HostSessionRefusedError"
    this.code = code
  }
}

export type HostSessionCreateResult = "host" | "local" | "pending"

export interface HostSessionCreateDeps {
  enqueue?: typeof import("@/lib/db/mobile-outbound-queue").enqueueHostStateIntentIfAvailable
  awaitSettlement?: typeof import("@/lib/db/mobile-outbound-queue").awaitHostStateIntentSettlement
  timeoutMs?: number
  /** Override manifest check for `session.create.seed.execution` support in tests. */
  supportsExecutionSeed?: () => boolean
}

function activeHostAcceptsExecutionSeed(): boolean {
  // Check the cross-platform runtime snapshot first: mobile companion shells
  // publish negotiated operations here (their desktop remote-host store is
  // empty), and offline desktops preserve `host.operations` here as well (F2).
  const snapshotHost = getRuntimeSnapshot().host
  if (snapshotHost?.compatible === true) {
    return snapshotHost.operations.includes(HOST_STATE_SESSION_EXECUTION_SEED_OPERATION)
  }
  const manifest = activeHostFeatureManifest()
  if (manifest) {
    return supportsHostFeatureOperation(
      manifest,
      "session.state-sync",
      HOST_STATE_SESSION_EXECUTION_SEED_OPERATION
    )
  }
  // When neither runtime snapshot nor desktop manifest has observed a Host yet,
  // allow sending `execution` and rely on the online retry fallback.
  return true
}

function sessionExecutionSeed(
  context: ChatSession["executionContext"]
): HostStateSessionExecutionSeed | undefined {
  if (!context) return undefined
  const location = context.location
  if (location !== "local" && location !== "managedWorktree") return undefined
  const base: HostStateSessionBaseSeed | undefined =
    context.execution?.base ??
    (context.baseRef?.trim() ? { kind: "gitRef", gitRef: context.baseRef.trim() } : undefined)
  const environmentId = context.environmentId?.trim() || context.execution?.environmentId?.trim()
  const rootId = context.rootId?.trim()
  const worktreeName =
    location === "managedWorktree" ? context.requestedWorktreeName?.trim() || undefined : undefined
  const mode = context.execution?.mode
  return {
    location,
    ...(mode ? { mode } : {}),
    ...(rootId ? { rootId } : {}),
    ...(environmentId ? { environmentId } : {}),
    ...(worktreeName ? { worktreeName } : {}),
    ...(base ? { base } : {}),
  }
}

/** The session's own choices, as the closed wire seed. Empty when there are none. */
export function hostSessionSeed(session: ChatSession): HostStateSessionSeed | undefined {
  const execution = sessionExecutionSeed(session.executionContext)
  const seed: HostStateSessionSeed = {
    ...(session.projectId ? { projectId: session.projectId } : {}),
    ...(session.characterId ? { characterId: session.characterId } : {}),
    ...(session.model ? { model: session.model } : {}),
    ...(session.providerOverride ? { provider: session.providerOverride } : {}),
    // P6g: an org member's pick of an allowed agent; the Host keeps it only
    // for a partition, and the member's brain checks the allowlist every turn.
    ...(session.agentRuntimeId ? { agentRuntimeId: session.agentRuntimeId } : {}),
    ...(execution ? { execution } : {}),
  }
  return Object.keys(seed).length > 0 ? seed : undefined
}

export async function createSessionOnPairedHost(
  session: ChatSession,
  options: { title?: string } = {},
  deps: HostSessionCreateDeps = {}
): Promise<HostSessionCreateResult> {
  const queue =
    deps.enqueue && deps.awaitSettlement
      ? undefined
      : await import("@/lib/db/mobile-outbound-queue")
  const enqueue = deps.enqueue ?? queue!.enqueueHostStateIntentIfAvailable
  const awaitSettlement = deps.awaitSettlement ?? queue!.awaitHostStateIntentSettlement
  const title = options.title?.trim()
  const rawSeed = hostSessionSeed(session)
  const acceptsExecution = (deps.supportsExecutionSeed ?? activeHostAcceptsExecutionSeed)()
  const seed: HostStateSessionSeed | undefined = (() => {
    if (!rawSeed?.execution || acceptsExecution) return rawSeed
    const { execution: _dropped, ...legacySeed } = rawSeed
    return Object.keys(legacySeed).length > 0 ? legacySeed : undefined
  })()
  const submit = async (wireSeed: HostStateSessionSeed | undefined) => {
    const row = await enqueue({
      sessionId: session.id,
      action: {
        kind: "session.create",
        ...(title ? { title } : {}),
        ...(wireSeed ? { seed: wireSeed } : {}),
      },
    })
    if (!row) return null
    return awaitSettlement(row.id, {
      timeoutMs: deps.timeoutMs ?? HOST_SESSION_CREATE_WAIT_MS,
    })
  }
  let settlement = await submit(seed)
  if (!settlement) return "local"
  // Backwards compatibility with un-upgraded Hosts whose closed `isSessionSeed`
  // rejects the newer `execution` field: retry once without `execution` so
  // new-chat creation still succeeds while mobile preserves local context.
  if (
    settlement.outcome === "rejected" &&
    seed?.execution &&
    UNSUPPORTED_EXECUTION_SEED.has(settlement.code)
  ) {
    const { execution: _dropped, ...legacySeed } = seed
    const retrySeed = Object.keys(legacySeed).length > 0 ? legacySeed : undefined
    settlement = await submit(retrySeed)
    if (!settlement) return "local"
  }
  switch (settlement.outcome) {
    case "applied":
      return "host"
    case "pending":
      return "pending"
    case "rejected":
      if (ALREADY_ON_HOST.has(settlement.code)) return "host"
      throw new HostSessionRefusedError(settlement.code)
  }
}
