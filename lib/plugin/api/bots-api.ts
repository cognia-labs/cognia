import type {
  BotDeliverySummary,
  BotMonitorState,
  PluginBotsAPI,
} from "@cognia/plugin-contract/types/bot/api"
import type { BotHandlerResultV1 } from "@cognia/plugin-contract/types/bot/run"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"
import { requireOwnedBotRun } from "@/lib/bot/runtime/owned-run"
import { dispatchBotEvent, dispatchManualBotRun } from "@/lib/bot/events/dispatch"
import {
  assertBotEventPayloadSize,
  botEventId,
  buildBotEventEnvelope,
} from "@/lib/bot/events/envelope"
import { provenanceForBotOutput } from "@/lib/bot/events/provenance"
import {
  listBotInstallationAccess,
  watchBotInstallationAccess,
} from "@/lib/bot/installation-access"
import { projectBotInstallationSnapshot } from "@/lib/bot/installation-snapshot"
import { resolveOwnedBotAuthority } from "@/lib/bot/policy/run-authority"
import { getDb } from "@/lib/db/schema"
import {
  botCorrelationKey,
  botDeliveryRange,
  dismissBotDelivery,
  isTerminalBotDelivery,
} from "@/lib/db/bot-event-deliveries"
import { botInstallationWorkspaceId, writeBotTriggerState } from "@/lib/db/bot-installations"
import { setBotTriggerArmedLocally } from "@/lib/bot/control-writes/local"
import { getLiveBotRunSignal } from "@/lib/bot/runtime/live-runs"
import { cancelBotRun } from "@/lib/bot/runtime/run"
import { sha256Hex } from "@/lib/share/hash"
import {
  BOT_RUN_RESULT_STEP,
  beginBotRunStep,
  completeBotRunStep,
  failBotRunStep,
  getBotRunStep,
} from "@/lib/db/bot-run-steps"
import {
  BotRunCancelledError,
  BotRunParkedError,
  assertPublicStepName,
  botStepIdempotencyKey,
  journalBotStep,
} from "@/lib/bot/runtime/step"
import { appendBotRunLog, appendBotRunProgress } from "@/lib/bot/runtime/journal"
import {
  createHostStepApi,
  recordPendingPark,
  requireLiveBotRunSignal,
} from "@/lib/bot/runtime/host-step"
import { bindPluginCallbacks } from "../core/invocation-identity"
import { canonicalIntegrationValue } from "./bot-integration-binding"

const BOT_LOG_LEVELS = new Set(["debug", "info", "warn", "error"])

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Fold one monitor observation into the stored state, so that a late write
 * from an older run can never undo a newer one.
 *
 * A success carries the time it observed (`lastSuccessAt`, a scan's start),
 * an error the time the host recorded it (`lastErrorAt`, stamped here). The
 * success time only moves forward and its cursor moves with it; a success
 * clears only an error recorded before it was observed. Applied in either
 * completion order, two runs leave the same state.
 */
export function mergeBotMonitor(
  current: BotMonitorState | undefined,
  patch: BotMonitorState,
  now: number
): BotMonitorState {
  const next: BotMonitorState = { ...current }
  if (patch.lastSuccessAt !== undefined) {
    const newest = next.lastSuccessAt === undefined || patch.lastSuccessAt >= next.lastSuccessAt
    if (newest) {
      next.lastSuccessAt = patch.lastSuccessAt
      if (patch.cursor !== undefined) next.cursor = patch.cursor
    }
    // JSON/Python callers omit undefined fields, so a success clears a
    // failure by itself, across that serialized boundary too.
    if (next.lastErrorAt === undefined || patch.lastSuccessAt >= next.lastErrorAt) {
      delete next.lastError
      delete next.lastErrorAt
      delete next.retryAt
    }
  } else if (patch.cursor !== undefined) {
    next.cursor = patch.cursor
  }
  if (patch.lastError === null) {
    delete next.lastError
    delete next.lastErrorAt
  } else if (patch.lastError !== undefined) {
    next.lastError = patch.lastError
    next.lastErrorAt = now
  }
  if (patch.retryAt !== undefined) next.retryAt = patch.retryAt
  return next
}

export function createBotsAPI(
  pluginId: string,
  hasPermission: (permission: string) => boolean,
  bots: readonly PluginBotDef[] = []
): PluginBotsAPI {
  function requireControl() {
    if (!hasPermission("agent:control")) throw new Error("ctx.bots requires agent:control")
  }

  async function own(runId: string) {
    requireControl()
    return requireOwnedBotRun(pluginId, runId)
  }

  /**
   * `own` plus liveness: the run must be executing on THIS host. A settled or
   * companion-mirrored run cannot be stepped, cancelled through a step
   * boundary, or journaled against from here.
   */
  async function ownLive(runId: string) {
    const owned = await own(runId)
    const signal = requireLiveBotRunSignal(runId)
    return { ...owned, signal }
  }
  return {
    async getInstallation(runId) {
      const { installation, resolved } = await own(runId)
      const snapshot = await projectBotInstallationSnapshot(installation, resolved.definition)
      // The run's own policy checkpoint decides whether a policy approval is
      // answered automatically; a run without one cannot have it.
      const policyDecisions = await resolveOwnedBotAuthority(pluginId, runId)
        .then((authority) => authority.automatedPublicationAllowed)
        .catch(() => false)
      return {
        ...snapshot,
        readiness: {
          policyDecisions,
          ...(installation.executionRoute
            ? { executionRoute: installation.executionRoute.mode }
            : {}),
        },
      }
    },
    async listInstallations() {
      requireControl()
      return listBotInstallationAccess(pluginId, bots)
    },
    onInstallationsChange(handler) {
      requireControl()
      const call = bindPluginCallbacks(pluginId, handler)
      return watchBotInstallationAccess(pluginId, bots, (installations) =>
        // The grant can be taken back while the subscription lives.
        hasPermission("agent:control") ? call(installations) : undefined
      )
    },
    async enqueue(runId, input) {
      const { resolved } = await own(runId)
      const trigger = resolved.definition.triggers.find((item) => item.id === input.triggerId)
      if (!trigger || trigger.kind !== "manual")
        throw new Error("Bot child work must name a declared manual trigger")
      if (!input.eventId.trim() || !input.type.trim())
        throw new Error("Bot child event requires an identity and type")
      assertBotEventPayloadSize(input.payload)
      const envelope = buildBotEventEnvelope({
        source: "bot",
        sourceRecordId: input.eventId,
        type: input.type,
        installationId: resolved.installation.id,
        triggerId: trigger.id,
        occurredAt: Date.now(),
        payload: input.payload,
        ...(input.resource ? { resource: input.resource } : {}),
        provenance: {
          selfProduced: true,
          depth: 1,
          producedByInstallationId: resolved.installation.id,
        },
      })
      if (input.correlation)
        envelope.correlation = botCorrelationKey(resolved.installation.id, input.correlation)
      const delivery = await dispatchManualBotRun({ resolved, triggerId: trigger.id, envelope })
      return { deliveryId: delivery.id }
    },
    async cancelResource(runId, input) {
      const { installation } = await own(runId)
      const range = await botDeliveryRange(getDb(), installation.id, input)
      const rows = await range.toArray()
      // The id `listDeliveries` returns is the canonical event id; the record
      // id `enqueue` was given becomes `bev_bot_<id>`. Either names the event
      // to keep, so a read's output can be handed straight back.
      const kept = input.exceptEventId
        ? new Set([input.exceptEventId, botEventId("bot", input.exceptEventId)])
        : undefined
      const affected = rows.filter((row) => {
        const resource = row.envelope.resource
        return (
          !row.syncedFromHost &&
          row.runId !== runId &&
          !isTerminalBotDelivery(row.status) &&
          resource?.id === input.resourceId &&
          // Resource ids are only unique within a kind and a scope: PR #7 of
          // two repositories is two resources.
          (input.resourceKind === undefined || resource.kind === input.resourceKind) &&
          (input.resourceScope === undefined || resource.scope === input.resourceScope) &&
          (!input.exceptRevision ||
            (row.envelope.payload as { revision?: unknown } | null)?.revision !==
              input.exceptRevision) &&
          !kept?.has(row.eventId)
        )
      })
      for (const row of affected) {
        if (row.runId) {
          await cancelBotRun(row.runId)
        }
        await dismissBotDelivery(row.id, "resource changed or closed")
      }
      return affected.length
    },
    async recordMonitor(runId, patch) {
      const { installation } = await own(runId)
      for (const value of [patch.lastSuccessAt, patch.retryAt]) {
        if (value !== undefined && (!Number.isFinite(value) || value < 0))
          throw new Error("Invalid monitor timestamp")
      }
      const db = getDb()
      await db.transaction("rw", db.botInstallations, async () => {
        const current = await db.botInstallations.get(installation.id)
        if (!current) throw new Error("Bot installation was removed")
        const now = Date.now()
        await db.botInstallations.update(current.id, {
          monitor: mergeBotMonitor(current.monitor, patch, now),
          updatedAt: now,
        })
      })
    },
    async stepBegin(runId, name) {
      const { signal } = await ownLive(runId)
      assertPublicStepName(name)
      if (signal.aborted) throw new BotRunCancelledError(runId)
      const begun = await beginBotRunStep(runId, name, Date.now())
      if (begun.memoized) return { memoized: true, value: begun.value }
      await journalBotStep(
        runId,
        "step.started",
        name,
        { attempt: begun.attempt, via: "host-call" },
        Date.now
      )
      return {
        memoized: false,
        attempt: begun.attempt,
        idempotencyKey: await botStepIdempotencyKey(runId, name),
      }
    },
    async stepComplete(runId, name, value) {
      await ownLive(runId)
      assertPublicStepName(name)
      const row = await getBotRunStep(runId, name)
      if (!row) throw new Error("Bot step was not begun in this run")
      if (row.status === "completed") {
        // Re-entry writes the same value again: a no-op. A DIFFERENT value is
        // the memoization key drifting under the handler, which corrupts every
        // step ordered after it — refuse it the way approval drift is refused.
        if (canonicalIntegrationValue(row.output) === canonicalIntegrationValue(value)) return
        throw new Error("Bot step value changed")
      }
      await completeBotRunStep(runId, name, value, Date.now())
      await journalBotStep(runId, "step.completed", name, { via: "host-call" }, Date.now)
    },
    async stepFail(runId, name, error) {
      await ownLive(runId)
      assertPublicStepName(name)
      const row = await getBotRunStep(runId, name)
      if (!row) throw new Error("Bot step was not begun in this run")
      await failBotRunStep(runId, name, error, Date.now())
      await journalBotStep(runId, "step.failed", name, { error, via: "host-call" }, Date.now)
    },
    async waitForApproval(runId, name, request) {
      const { installation } = await own(runId)
      const projectId = botInstallationWorkspaceId(installation)
      const step = createHostStepApi({ runId, ...(projectId ? { projectId } : {}) })
      try {
        const value = await step.waitForApproval(name, request)
        return { status: "settled", value }
      } catch (error) {
        if (error instanceof BotRunParkedError) {
          recordPendingPark(error)
          return {
            status: "parked",
            stepName: error.stepName,
            resumeAt: error.resumeAt,
            ...(error.waitingFor ? { waitingFor: error.waitingFor } : {}),
          }
        }
        throw error
      }
    },
    async waitForEvent(runId, name, input) {
      const { installation } = await own(runId)
      const projectId = botInstallationWorkspaceId(installation)
      const step = createHostStepApi({ runId, ...(projectId ? { projectId } : {}) })
      try {
        const value = await step.waitForEvent(name, input)
        return { status: "settled", value }
      } catch (error) {
        if (error instanceof BotRunParkedError) {
          recordPendingPark(error)
          return {
            status: "parked",
            stepName: error.stepName,
            resumeAt: error.resumeAt,
            ...(error.waitingFor ? { waitingFor: error.waitingFor } : {}),
          }
        }
        throw error
      }
    },
    async log(runId, level, message, data) {
      await ownLive(runId)
      if (!BOT_LOG_LEVELS.has(level)) throw new Error("Invalid bot log level")
      appendBotRunLog(runId, level, message, data, Date.now)
    },
    async progress(runId, update) {
      await ownLive(runId)
      if (
        update.fraction !== undefined &&
        (!Number.isFinite(update.fraction) || update.fraction < 0 || update.fraction > 1)
      ) {
        throw new Error("Invalid bot progress fraction")
      }
      appendBotRunProgress(runId, update, Date.now)
    },
    async writeTriggerState(runId, input) {
      const { installation, resolved } = await own(runId)
      const trigger = resolved.definition.triggers.find((item) => item.id === input.triggerId)
      if (!trigger || (trigger.kind !== "poll" && trigger.kind !== "derivedState")) {
        throw new Error("Trigger does not carry host-stored state")
      }
      for (const key of Object.keys(input)) {
        if (key !== "triggerId" && key !== "cursor" && key !== "watermark") {
          // Edge memory, debounce and last-fired are host-owned semantics:
          // a handler writing them turns an edge trigger into a level one.
          throw new Error("Only cursor and watermark may be written")
        }
      }
      if (
        input.cursor !== undefined &&
        (typeof input.cursor !== "string" || input.cursor.length > 4096)
      ) {
        throw new Error("Invalid trigger cursor")
      }
      if (
        input.watermark !== undefined &&
        (!Number.isFinite(input.watermark) || input.watermark < 0)
      ) {
        throw new Error("Invalid trigger watermark")
      }
      await writeBotTriggerState(installation.id, input.triggerId, {
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.watermark !== undefined ? { watermark: input.watermark } : {}),
      })
    },
    async setTriggerArmed(runId, input) {
      const { installation } = await own(runId)
      if (typeof input.armed !== "boolean") throw new Error("Trigger armed must be a boolean")
      await setBotTriggerArmedLocally({
        installationId: installation.id,
        triggerId: input.triggerId,
        armed: input.armed,
      })
    },
    async listDeliveries(runId, query) {
      const { installation } = await own(runId)
      const limit = Math.min(Math.max(Math.trunc(query?.limit ?? 50), 1), 200)
      // An indexed read, not `listBotDeliveries`: that helper slices to its
      // `limit` BEFORE any caller-side filter could apply, which would drop
      // matching deliveries ranked behind non-matching ones.
      const range = await botDeliveryRange(getDb(), installation.id, query)
      const rows = await range
        .reverse()
        .filter((row) => {
          if (row.syncedFromHost) return false
          if (query?.resourceId && row.envelope.resource?.id !== query.resourceId) return false
          if (
            query?.resourceIdPrefix &&
            !row.envelope.resource?.id.startsWith(query.resourceIdPrefix)
          )
            return false
          if (query?.triggerId && row.triggerId !== query.triggerId) return false
          if (query?.status && !query.status.includes(row.status)) return false
          return true
        })
        .offset(Math.max(0, Math.trunc(query?.offset ?? 0)))
        .limit(limit)
        .toArray()
      return rows.map((row): BotDeliverySummary => ({
        id: row.id,
        eventId: row.eventId,
        triggerId: row.triggerId,
        type: row.type,
        status: row.status,
        ...(row.runId ? { runId: row.runId } : {}),
        ...(row.envelope.resource ? { resource: row.envelope.resource } : {}),
        ...(row.envelope.correlation ? { correlation: row.envelope.correlation } : {}),
        receivedAt: row.receivedAt,
        ...(row.nextAttemptAt !== undefined ? { nextAttemptAt: row.nextAttemptAt } : {}),
        attempts: row.attempts,
      }))
    },
    async getRunResult(runId, input) {
      const { installation } = await own(runId)
      const run = await getDb().executionRuns.get(input.runId)
      if (!run || run.kind !== "bot" || run.sourceId !== installation.id) return null
      const step = await getBotRunStep(input.runId, BOT_RUN_RESULT_STEP)
      const result =
        step?.status === "completed" ? (step.output as BotHandlerResultV1 | undefined) : undefined
      return {
        status: run.status,
        ...(result?.summary !== undefined ? { summary: result.summary } : {}),
        ...(result?.output !== undefined ? { output: result.output } : {}),
      }
    },
    async emit(runId, input) {
      // `own` not `ownLive`: a handler may emit as its last act, and nothing
      // `dispatchBotEvent` touches needs the live signal.
      const { installation, resolved } = await own(runId)
      if (!new RegExp(`^${escapeRegExp(pluginId)}\\.[A-Za-z0-9_.-]+$`).test(input.type)) {
        // A free-form type could spoof a host type (`run.completed`) or
        // another plugin's; the namespace makes every emitted event
        // attributable.
        throw new Error("Bot event type must be namespaced by the plugin id")
      }
      assertBotEventPayloadSize(input.payload)
      const delivery = await getDb().botEventDeliveries.where("runId").equals(runId).first()
      if (!delivery) throw new Error("Bot run has no delivery to chain from")
      const now = Date.now()
      const envelope = buildBotEventEnvelope({
        source: "bot",
        // Deterministic: a re-entered handler emitting the same thing lands on
        // the same event id, and arrival-dedup collapses the repeat. The
        // resource is part of what "the same thing" means: one payload about
        // pull request A and about B is two events, not a repeat of one.
        sourceRecordId: await sha256Hex(
          JSON.stringify([
            runId,
            input.type,
            canonicalIntegrationValue(input.payload),
            canonicalIntegrationValue(input.resource ?? null),
          ])
        ),
        type: input.type,
        installationId: "",
        triggerId: "",
        occurredAt: now,
        receivedAt: now,
        payload: input.payload,
        actor: { kind: "bot", id: resolved.definition.id },
        ...(input.resource ? { resource: input.resource } : {}),
        provenance: provenanceForBotOutput({
          runId,
          installationId: installation.id,
          cause: delivery.envelope,
        }),
      })
      const { installationId: _i, triggerId: _t, deliveryId: _d, ...routable } = envelope
      const result = await dispatchBotEvent({
        envelope: routable,
        query: { source: "bot", type: input.type },
        workspaceId: botInstallationWorkspaceId(installation),
        now,
      })
      // One installation may take an event on several of its triggers: a
      // delivery each, but still one installation.
      const matchedInstallations = new Set(result.enqueued.map((row) => row.installationId)).size
      if (getLiveBotRunSignal(runId)) {
        appendBotRunProgress(
          runId,
          { emitted: input.type, matched: matchedInstallations },
          Date.now
        )
      }
      return { matchedInstallations }
    },
    // `own` rather than `ownLive` below, for the reason `emit` gives. The
    // peer plane loads with the first call: most handlers never contact one.
    async listPeers(runId, query) {
      const { installation } = await own(runId)
      const { botPartyKey, findPeerContacts } = await import("@/lib/bot/peer/parties")
      const found = await findPeerContacts(botPartyKey(installation.id), query?.need)
      return found.map(({ party, accepts }) => ({
        id: party.key,
        kind: party.kind,
        name: party.name,
        ...(party.description ? { description: party.description } : {}),
        capabilities: party.capabilities,
        accepts,
      }))
    },
    async sendPeerMessage(runId, input) {
      await own(runId)
      if (input.kind !== "notice" && input.kind !== "request")
        return { status: "refused", reason: "invalid" }
      const { sendPeerMessage } = await import("@/lib/bot/peer/send")
      const sent = await sendPeerMessage({
        runId,
        kind: input.kind,
        ...(input.to ? { to: input.to } : {}),
        ...(input.need ? { need: input.need } : {}),
        ...(input.key !== undefined ? { key: input.key } : {}),
        subject: String(input.subject ?? ""),
        text: String(input.text ?? ""),
        ...(input.data ? { data: input.data } : {}),
        ...(input.materials ? { materials: input.materials } : {}),
        ...(Number.isFinite(input.expiresInMs) ? { expiresInMs: input.expiresInMs } : {}),
      })
      return sent.ok
        ? {
            status: "sent",
            messageId: sent.message.id,
            to: { id: sent.message.toKey, name: sent.message.toName },
            duplicate: sent.duplicate,
          }
        : { status: "refused", reason: sent.reason }
    },
    async getPeerMessage(runId, input) {
      const { installation } = await own(runId)
      const { botPartyKey } = await import("@/lib/bot/peer/parties")
      const { botPeerMessage, getOwnPeerMessage } = await import("@/lib/bot/peer/read")
      const party = botPartyKey(installation.id)
      const row = await getOwnPeerMessage(party, input.messageId)
      return row && row.kind !== "reply" ? botPeerMessage(row, party) : null
    },
    async takePeerNotices(runId) {
      const { installation } = await own(runId)
      const { botPartyKey } = await import("@/lib/bot/peer/parties")
      const { botPeerMessage, takePeerNotices } = await import("@/lib/bot/peer/read")
      const party = botPartyKey(installation.id)
      return Promise.all((await takePeerNotices(party)).map((row) => botPeerMessage(row, party)))
    },
    async readPeerMaterial(runId, input) {
      const { installation } = await own(runId)
      const { botPartyKey } = await import("@/lib/bot/peer/parties")
      const { findPeerMaterial } = await import("@/lib/bot/peer/read")
      const material = await findPeerMaterial(
        botPartyKey(installation.id),
        input.messageId,
        input.name
      )
      return material?.content ?? null
    },
    async cancelPeerRequest(runId, input) {
      const { installation } = await own(runId)
      const party = (await import("@/lib/bot/peer/parties")).botPartyKey(installation.id)
      const { getOwnPeerMessage } = await import("@/lib/bot/peer/read")
      const row = await getOwnPeerMessage(party, input.messageId)
      if (row?.fromKey !== party) return false
      const { cancelPeerRequest } = await import("@/lib/bot/peer/requests")
      return cancelPeerRequest(row.id, "cancelled_by_sender")
    },
  }
}
