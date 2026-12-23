/**
 * Import a transcript handed off from the standalone CLI into a desktop chat
 * session the user can continue.
 *
 * This is the desktop end of the CLI→app handoff. The CLI POSTs its session
 * transcript over the loopback bridge; the bridge emits an event; the renderer
 * calls this to materialise a real {@link ChatSession} + messages, then opens
 * it. It is the external-data sibling of `branchSessionAtMessage`'s direct
 * mode — the incoming turns become visible messages AND a one-shot
 * `branchSeed.transcript` re-establishes context for the first in-app send
 * (the CLI ran a separate sidecar, so there is no native conversation to resume).
 *
 * Pure DB orchestration over `lib/db/sessions` + `lib/db/messages`, so it is
 * unit-testable with a fake-indexeddb Dexie.
 */

import { preservePersonalMarkMetadata } from "@cognia/plugin-contract/types/execution/acting-identity"
import type { UIMessage } from "ai"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import type { CanonicalSession, CanonicalTurn } from "@cognia/agent-config-types/canonical-session"

import { isEngineMode } from "@cognia/agent-contracts/engine-mode"
import type { ChatSession } from "@cognia/agent-config-types"
import { automatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"
import type { ThreadHandoffContinuation } from "@cognia/agent-config-types/thread-handoff"
import {
  compareExternalAgentCandidates,
  pickExternalAgentForPreset,
  presetFamilyOf,
  toExternalAgentCandidate,
  type ExternalAgentCandidateSource,
} from "@/lib/ai/agent/external/config/agent-binding"
import { findRuntimeForConfig } from "@/lib/ai/agent/external/config/install-catalog"
import { externalAgentPresetIdOf } from "@/lib/ai/agent/external/config/preset-identity"
import type { ExternalAgentConfig } from "@cognia/plugin-contract/types/agent/external-agent"
import { getDb } from "@/lib/db/schema"
import { detectPlatform, type Platform } from "@/lib/platform/detect"
import { invalidatePersistSnapshot, toStoredMessageRow } from "@/lib/db/messages"
import { resolveScopeProjectId } from "@/lib/db/project-scope"
import { buildHandoffContext } from "@/lib/chat/handoff-context"
import { normalizeMessageMedia } from "@/lib/chat/media/normalize-message-media"
import { messageMediaRefRows } from "@/lib/db/message-media-refs"
import { removeMessageProjections, searchProjectionStores } from "@/lib/db/chat-search-text"
import { recordTombstones } from "@/lib/db/tombstones"
import { markSessionDirty } from "@/lib/chat/search/indexer"
import { assertSessionWritable } from "@/lib/chat/session-write-guard"

export interface HandoffMessage {
  role: "user" | "assistant" | "system"
  content: string
  id?: string
  parts?: UIMessage["parts"]
  metadata?: UIMessage["metadata"]
}

/** Restore supported structured history; unfinished tools remain interrupted history. */
export function canonicalTurnToHandoffMessage(turn: CanonicalTurn): HandoffMessage {
  const parts: UIMessage["parts"] = []
  if (turn.reasoning) parts.push({ type: "reasoning", text: turn.reasoning, state: "done" })
  if (turn.text) parts.push({ type: "text", text: turn.text })
  for (const part of turn.parts ?? []) {
    if (part.type === "file") {
      parts.push({
        type: "file",
        url: part.uri,
        filename: part.name,
        mediaType: part.mediaType ?? "application/octet-stream",
      })
    } else {
      // Canonical content types stay visible to data-part renderers without inventing runtime calls.
      parts.push({ type: "data-canonical-content", data: part })
    }
  }
  for (const call of turn.toolCalls ?? []) {
    const completed =
      !call.isError &&
      (call.status === "completed" || (call.status === undefined && call.resultText !== undefined))
    parts.push(
      completed
        ? {
            type: "dynamic-tool",
            toolName: call.toolName,
            toolCallId: call.callId,
            input: call.input ?? {},
            state: "output-available",
            output: call.resultText ?? "",
          }
        : {
            type: "dynamic-tool",
            toolName: call.toolName,
            toolCallId: call.callId,
            input: call.input ?? {},
            state: "output-error",
            errorText: call.resultText ?? "thread_handoff_tool_interrupted",
          }
    )
  }
  return {
    id: turn.turnId,
    role: turn.role,
    content: turn.text,
    parts,
    ...(turn.metadata &&
    (turn.metadata.personalMarks ||
      turn.metadata.personalMarkVersion === 1 ||
      turn.metadata.contextCleared === true)
      ? {
          metadata: {
            ...(turn.metadata.personalMarks ? { personalMarks: turn.metadata.personalMarks } : {}),
            ...(turn.metadata.personalMarkVersion === 1 ? { personalMarkVersion: 1 } : {}),
            ...(turn.metadata.contextCleared === true ? { contextCleared: true } : {}),
          },
        }
      : {}),
  }
}

export interface ImportHandoffParams {
  /** Session id minted by the CLI (so it can report it / cross-reference). */
  sessionId: string
  title?: string
  messages: HandoffMessage[]
  /** Historical data only; approvals and recorded executable events are excluded. */
  historicalState?: Pick<
    CanonicalSession,
    "goals" | "tasks" | "plans" | "checkpoints" | "history" | "interAgentMessages"
  >
  /** Optional run context to seed the session row. */
  meta?: {
    provider?: string
    model?: string
    cwd?: string
    systemPrompt?: string
    characterId?: string
    runtimeRef?: ChatSession["runtimeRef"]
    engineMode?: ChatSession["engineMode"]
  }
  /**
   * Workspace the imported session belongs to. Defaults to the active
   * workspace via {@link resolveScopeProjectId} so the row is visible in the
   * scoped chat sidebar (a raw `put` with no `projectId` is invisible to
   * `listScopedSessions`).
   */
  projectId?: string
  /**
   * Lineage marker written on the row, and the marker a pre-existing row must
   * already carry to count as an idempotent re-import rather than a native
   * collision. Defaults to the CLI handoff this module was built for; the
   * ADR-0103 cross-host receiver passes `"thread-handoff"` so its own retries
   * overwrite in place instead of diverting to a fresh id.
   */
  handoffSource?: "cli" | "thread-handoff"
  /** Target import writes its frozen ownership lock in the same transaction as history. */
  handoffLock?: ChatSession["handoffLock"]
  /** Injected clock for deterministic tests. */
  now?: number
}

function newMessageId(seed: string): string {
  return `m_${seed}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Mint a fresh session id when the CLI-supplied one collides with a native
 * (non-handoff) desktop session. Same shape as `lib/db/sessions.ts:newId`.
 */
function withHistoryImportMarker(message: UIMessage): UIMessage {
  return {
    ...message,
    metadata: {
      ...((message.metadata as Record<string, unknown> | undefined) ?? {}),
      ...automatedTurnMetadata("history-import"),
    },
  }
}

function newSessionId(): string {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function toUiMessages(messages: HandoffMessage[]): UIMessage[] {
  return messages.map(
    (m, i) =>
      ({
        id: m.id ?? newMessageId(`${i}`),
        role: m.role,
        parts: m.parts ?? [{ type: "text", text: m.content }],
        metadata: m.metadata,
      }) as UIMessage
  )
}

/**
 * Materialise a handed-off transcript as a continuable desktop session.
 * Identical CLI snapshots reopen their durable receipt; changed snapshots fork.
 * Returns the created {@link ChatSession}.
 */
export async function importHandoffSession(params: ImportHandoffParams): Promise<ChatSession> {
  const { messages, meta } = params
  if (typeof params.sessionId !== "string" || !params.sessionId.trim())
    throw new Error("importHandoffSession: sessionId is required")

  if (
    !Array.isArray(messages) ||
    messages.some(
      (m) =>
        !m ||
        !["user", "assistant", "system"].includes(m.role) ||
        typeof m.content !== "string" ||
        (m.parts !== undefined &&
          (!Array.isArray(m.parts) || m.parts.some((p) => !p || typeof p.type !== "string")))
    )
  )
    throw new Error("importHandoffSession: invalid messages")

  if (
    (params.title !== undefined && typeof params.title !== "string") ||
    (meta !== undefined &&
      (!meta ||
        typeof meta !== "object" ||
        [meta.provider, meta.model, meta.cwd, meta.systemPrompt, meta.characterId].some(
          (v) => v !== undefined && typeof v !== "string"
        ) ||
        (meta.engineMode !== undefined && !isEngineMode(meta.engineMode)) ||
        (meta.runtimeRef !== undefined &&
          (typeof meta.runtimeRef !== "object" || meta.runtimeRef === null))))
  ) {
    throw new Error("importHandoffSession: invalid metadata")
  }
  const suppliedIds = messages.flatMap((m) => (m.id === undefined ? [] : [m.id]))
  if (
    suppliedIds.some((id) => typeof id !== "string" || !id.trim()) ||
    new Set(suppliedIds).size !== suppliedIds.length
  ) {
    throw new Error("importHandoffSession: invalid message ids")
  }
  const now = params.now ?? Date.now()
  const uiMessages = toUiMessages(messages)
  const historicalState = params.historicalState
    ? (Object.fromEntries(
        (["goals", "tasks", "plans", "checkpoints", "history", "interAgentMessages"] as const)
          .filter((key) => params.historicalState?.[key] !== undefined)
          .map((key) => [key, params.historicalState![key]])
      ) as ImportHandoffParams["historicalState"])
    : undefined
  const context = buildHandoffContext(uiMessages, { state: historicalState })
  const transcript = context.text
  const db = getDb()

  // Keep CLI snapshots immutable across retries and continuation. Cross-host
  // handoffs retain their ticket-controlled overwrite semantics.
  const handoffSource = params.handoffSource ?? "cli"
  const receiptPayload = bytesToHex(
    sha256(utf8ToBytes(JSON.stringify({ messages, meta, title: params.title, historicalState })))
  )
  const normalized = await Promise.all(uiMessages.map(normalizeMessageMedia))
  const resolvedProjectId = await resolveScopeProjectId(params.projectId)
  const tables = [
    db.sessions,
    db.messages,
    db.messageMediaRefs,
    db.syncTombstones,
    ...searchProjectionStores(db),
  ]
  return db.transaction("rw", tables, async () => {
    const priorReceipt =
      handoffSource === "cli"
        ? await db.sessions
            .filter(
              (s) =>
                s.cliHandoffReceipt?.sourceSessionId === params.sessionId &&
                s.cliHandoffReceipt.payloadDigest === receiptPayload
            )
            .first()
        : undefined
    if (priorReceipt) return priorReceipt
    const existing = await db.sessions.get(params.sessionId)
    const isPriorHandoff = existing?.handoffSource === handoffSource
    const collidesWithNative =
      existing != null &&
      (!isPriorHandoff || (handoffSource === "cli" && !!existing.cliHandoffReceipt))
    if (params.handoffLock && collidesWithNative)
      throw new Error("thread_handoff_target_session_collision")
    const sessionId =
      collidesWithNative || (handoffSource === "cli" && isPriorHandoff && !existing?.handoffLock)
        ? newSessionId()
        : params.sessionId
    // Guard AFTER the diversion: a native collision writes a brand-new row and
    // never touches `existing`, so its handoff lock is none of this import's
    // business. Only the overwrite-in-place path needs the row to be writable.
    if (
      !collidesWithNative &&
      !(params.handoffLock && existing?.handoffLock?.ticketId === params.handoffLock.ticketId)
    )
      assertSessionWritable(existing, "metadata")

    // Workspace scope: preserve a prior handoff's workspace; otherwise stamp the
    // active one so the row shows up in the scoped chat sidebar. Without this the
    // `[projectId+updatedAt]` index skips the row and it never lists.
    const projectId = (isPriorHandoff ? existing?.projectId : undefined) ?? resolvedProjectId

    const session: ChatSession = {
      id: sessionId,
      projectId,
      title: params.title?.trim() || "Handoff from CLI",
      titleAuto: false,
      kind: "direct",
      // Lineage marker: distinguishes a re-handoff from a native-session collision
      // (see the collision guard above) and lets the UI show where it came from.
      handoffSource,
      ...(handoffSource === "cli"
        ? {
            cliHandoffReceipt: { sourceSessionId: params.sessionId, payloadDigest: receiptPayload },
          }
        : {}),
      model: meta?.model,
      providerOverride: meta?.provider,
      workingDir: meta?.cwd,
      ...(meta?.systemPrompt ? { systemPrompt: meta.systemPrompt } : {}),
      ...(meta?.characterId ? { characterId: meta.characterId } : {}),
      ...(meta?.runtimeRef ? { runtimeRef: meta.runtimeRef } : {}),
      ...(meta?.engineMode ? { engineMode: meta.engineMode } : {}),
      ...(historicalState ? { importCanonicalState: historicalState } : {}),
      ...(context.losses.length
        ? {
            importLossReport: {
              fidelity: "contextual" as const,
              losses: context.losses.map((loss) => ({
                path: loss.messageId,
                kind: "dropped" as const,
                detail: loss.detail,
              })),
            },
          }
        : {}),
      // Preserve the original creation time on an idempotent re-handoff.
      createdAt: sessionId === existing?.id ? existing.createdAt : now,
      updatedAt: now,
      // Seed the truncated context for the first in-app send (nothing native to fork).
      branchKind: "direct",
      ...(transcript ? { branchSeed: { kind: "transcript" as const, content: transcript } } : {}),
    }

    {
      // Built through the shared row builder rather than by hand: `persistMessages`
      // hoists `senderId` / `senderKind` / `turnKey` / `collaboration` out of
      // metadata onto their columns, and a second writer that skipped that step
      // would store rows shaped unlike every other row in this table.
      // Carried-over history, not something the person says now: it never
      // becomes their current instruction (ADR-0239).
      const rows = normalized.map((message, index) =>
        toStoredMessageRow(withHistoryImportMarker(uiMessages[index] ?? message), {
          id: `${sessionId}:${message.id}`,
          sessionId,
          projectId,
          parts: message.parts,
          createdAt: now + index,
        })
      )
      if (params.handoffLock) session.handoffLock = params.handoffLock
      await db.transaction("rw", tables, async () => {
        const previousRows = await db.messages.bulkGet(rows.map((row) => row.id))
        rows.forEach((row, index) => {
          row.metadata = preservePersonalMarkMetadata(row.metadata, previousRows[index]?.metadata, {
            rowExists: !!previousRows[index],
          })
        })
        await db.sessions.put(session)
        const kept = new Set(rows.map((row) => row.id))
        const stale = (
          (await db.messages.where("sessionId").equals(sessionId).primaryKeys()) as string[]
        ).filter((id) => !kept.has(id))
        await recordTombstones("messages", stale, now, undefined, db)
        await db.messages.bulkDelete(stale)
        await removeMessageProjections(db, stale)
        await db.messageMediaRefs.where("sessionId").equals(sessionId).delete()
        await db.messages.bulkPut(rows)
        const refs = rows.flatMap((row) => messageMediaRefRows(row.id, row.sessionId, row.parts))
        if (refs.length > 0) await db.messageMediaRefs.bulkPut(refs)
      })
      invalidatePersistSnapshot(sessionId)
      markSessionDirty(sessionId)
    }

    return session
  })
}

export interface ResolvedHandoffTargetContinuation {
  model?: string
  provider?: string
  systemPrompt?: string
  characterId?: string
  runtimeRef?: ChatSession["runtimeRef"]
  engineMode?: ChatSession["engineMode"]
}

/**
 * The fields of an external agent config its portable runtime family is read
 * from. Stored configs, live instances and candidate sources all carry them,
 * whatever shape their other fields (timestamps, model binding) have.
 */
export type PortableExternalAgentConfigLike = Partial<
  Pick<ExternalAgentConfig, "metadata" | "protocol" | "transport" | "process">
>

/**
 * Resolve one canonical portable runtime family for an external agent config.
 * Shared by source offer creation (`orchestrator.ts`), target preflight
 * (`host-dispatch.ts`), and target continuation import (`resolveHandoffTargetContinuation`)
 * so all three agree on preset, catalog binary, and protocol-only configs (O4).
 */
export function resolvePortableExternalRuntimeFamily(
  config: PortableExternalAgentConfigLike | undefined
): string | undefined {
  if (!config) return undefined
  const rawPreset = externalAgentPresetIdOf(config)
  if (rawPreset && rawPreset !== "custom") {
    return presetFamilyOf(rawPreset)[0]
  }
  const matchedRuntime =
    config.protocol && config.transport
      ? findRuntimeForConfig(
          config as Pick<ExternalAgentConfig, "metadata" | "protocol" | "transport" | "process">
        )
      : undefined
  const catalogFamily = matchedRuntime?.presetIds?.[0] ?? matchedRuntime?.runtimeId
  if (catalogFamily) return presetFamilyOf(catalogFamily)[0]
  return typeof config.protocol === "string" && config.protocol.trim()
    ? config.protocol.trim()
    : undefined
}

export interface ResolveHandoffTargetContinuationDeps {
  platform?: Platform
  resolveCharacterById?: (id: string) => Promise<unknown | undefined>
  externalAgents?: readonly (ExternalAgentCandidateSource &
    Partial<Pick<ExternalAgentConfig, "protocol" | "transport" | "process">>)[]
}

/**
 * Map portable cross-host continuation metadata onto target-owned session fields.
 *
 * Shared by mobile standalone import (`standalone-receiver.ts`) and HostState
 * import (`host-state-store.ts`) so both paths validate target characters,
 * preserve `systemPrompt`, and match explicit engine choices identically without
 * turning source-local config IDs or permissions into target authority.
 */
export async function resolveHandoffTargetContinuation(
  continuation: Pick<
    ThreadHandoffContinuation,
    | "sourceRuntime"
    | "runtimeKind"
    | "runtimeFamily"
    | "engineMode"
    | "systemPrompt"
    | "characterId"
    | "model"
    | "providerOverride"
  >,
  deps: ResolveHandoffTargetContinuationDeps = {}
): Promise<ResolvedHandoffTargetContinuation> {
  const platform = deps.platform ?? detectPlatform()
  let characterId: string | undefined
  if (continuation.characterId) {
    try {
      const resolver =
        deps.resolveCharacterById ?? (await import("@/lib/db/characters")).resolveCharacterById
      if (await resolver(continuation.characterId)) {
        characterId = continuation.characterId
      }
    } catch {
      characterId = undefined
    }
  }

  let runtimeRef: ChatSession["runtimeRef"] | undefined
  let engineMode: ChatSession["engineMode"] | undefined
  if (continuation.runtimeKind === "builtin") {
    if (continuation.runtimeFamily === "claude-agent-sdk") {
      if (platform === "mobile") {
        runtimeRef = { kind: "builtin", engine: "ai-sdk" }
      } else {
        runtimeRef = { kind: "builtin", engine: "claude-agent-sdk" }
        engineMode = continuation.engineMode
      }
    } else if (continuation.runtimeFamily === "ai-sdk") {
      runtimeRef = { kind: "builtin", engine: "ai-sdk" }
      engineMode = continuation.engineMode
    }
  } else if (
    continuation.runtimeKind === "external" &&
    continuation.runtimeFamily &&
    platform !== "mobile"
  ) {
    try {
      const sources: readonly (ExternalAgentCandidateSource &
        Partial<Pick<ExternalAgentConfig, "protocol" | "transport" | "process">>)[] =
        deps.externalAgents ??
        Object.values(
          (await import("@/stores/agent/external-agent-store")).useExternalAgentStore.getState()
            .agents ?? {}
        )
      const enabledPairs = sources
        .map((config) => ({
          config,
          candidate: toExternalAgentCandidate(config),
          family: resolvePortableExternalRuntimeFamily(config),
        }))
        .filter(({ candidate }) => candidate.enabled && !candidate.gatewayBound)
      const enabledCandidates = enabledPairs.map(({ candidate }) => candidate)
      let matchedAgentId: string | undefined
      for (const familyMember of presetFamilyOf(continuation.runtimeFamily)) {
        const picked = pickExternalAgentForPreset(enabledCandidates, familyMember)
        if (picked) {
          matchedAgentId = picked.id
          break
        }
      }
      // Fallback for custom / catalog-detected / protocol-only configs that
      // share the exact same canonical family advertised by preflight.
      if (!matchedAgentId) {
        const requestedFamily = presetFamilyOf(continuation.runtimeFamily)[0]
        const familyMatch = enabledPairs
          .filter(({ family }) => family === requestedFamily)
          .sort((a, b) => compareExternalAgentCandidates(a.candidate, b.candidate))[0]
        matchedAgentId = familyMatch?.config.id
      }
      if (matchedAgentId) {
        runtimeRef = { kind: "external", agentId: matchedAgentId }
        engineMode = continuation.engineMode
      }
    } catch {
      // No matching local external agent config on this host; fall back to host default.
    }
  }

  return {
    ...(continuation.model ? { model: continuation.model } : {}),
    ...(continuation.providerOverride ? { provider: continuation.providerOverride } : {}),
    ...(continuation.systemPrompt ? { systemPrompt: continuation.systemPrompt } : {}),
    ...(characterId ? { characterId } : {}),
    ...(runtimeRef ? { runtimeRef } : {}),
    ...(engineMode ? { engineMode } : {}),
  }
}
