/**
 * The `BotInstallationSnapshot` projection.
 *
 * Extracted from `ctx.bots.getInstallation` so a second caller — the
 * lifecycle hook runner, which hands a hook the same view of the
 * installation a running handler would see — cannot drift from the API. Two
 * projections would eventually disagree on which fields are secrets: the
 * snapshot deliberately carries bound/not-bound booleans, never the
 * account/session/adapter ids underneath.
 */

import type {
  BotInstallationSnapshot,
  BotPublicationReference,
} from "@cognia/plugin-contract/types/bot/api"
import type { ResolvedBotDefinition } from "@/lib/bot/installed-bot"
import type { BotInstallationRow } from "@/lib/db/bot-types"
import { defaultsFromConfigSchema } from "@/lib/bot/config/resolve-effective"
import { getIntegrationIngressEndpoint } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { isBotTriggerArmed } from "@/lib/db/bot-installations"

/** Only the current installation's locally owned host artifacts may restore tracking. */
export async function publicationReferences(
  installationId: string,
  repository: unknown
): Promise<BotPublicationReference[]> {
  const db = getDb()
  const references: BotPublicationReference[] = []
  // Walk only primary keys in bounded pages. Poll history still adds cheap index
  // traversal, but never loads poll payloads, results, runs, or deliveries.
  const pageSize = 512
  let after: string | undefined
  while (true) {
    const keys = await (
      after === undefined ? db.botRunSteps.orderBy(":id") : db.botRunSteps.where(":id").above(after)
    )
      .limit(pageSize)
      .primaryKeys()
    if (keys.length === 0) break
    after = keys[keys.length - 1] as string
    const publicationKeys = keys.filter((key) =>
      String(key).includes("::__host:publication:")
    ) as string[]
    if (publicationKeys.length === 0) continue
    const checkpoints = await db.botRunSteps.bulkGet(publicationKeys)
    const candidates: Array<{
      runId: string
      repository: string
      branch: string
      headSha: string
      snapshotId: string
    }> = []
    for (const checkpoint of checkpoints) {
      if (!checkpoint) continue
      const artifact = checkpoint.output as Record<string, unknown> | null | undefined
      if (
        checkpoint.status !== "completed" ||
        !artifact ||
        typeof artifact.repository !== "string" ||
        typeof artifact.branch !== "string" ||
        !artifact.branch ||
        typeof artifact.headSha !== "string" ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(artifact.headSha) ||
        typeof artifact.snapshotId !== "string" ||
        checkpoint.name !== `__host:publication:${artifact.snapshotId}`
      )
        continue
      if (
        typeof repository === "string" &&
        artifact.repository.toLowerCase() !== repository.toLowerCase()
      )
        continue
      candidates.push({
        runId: checkpoint.runId,
        repository: artifact.repository,
        branch: artifact.branch,
        headSha: artifact.headSha,
        snapshotId: artifact.snapshotId,
      })
    }
    if (candidates.length === 0) continue
    const uniqueRunIds = [...new Set(candidates.map((c) => c.runId))]
    const runRows =
      uniqueRunIds.length === 1
        ? [await db.executionRuns.get(uniqueRunIds[0]!)]
        : await db.executionRuns.bulkGet(uniqueRunIds)
    const validRunIds = new Set<string>()
    for (const run of runRows) {
      if (run && run.kind === "bot" && run.sourceId === installationId) validRunIds.add(run.id)
    }
    if (validRunIds.size === 0) continue
    const matchingCandidates = candidates.filter((c) => validRunIds.has(c.runId))
    const validRunIdList = [...validRunIds]
    const snapshotKeys = matchingCandidates.map(
      (c) => `${c.runId}::__host:snapshot:${c.snapshotId}`
    )
    const [deliveryRows, snapshotRows] = await Promise.all([
      db.botEventDeliveries
        .where("runId")
        .anyOf(validRunIdList)
        .filter((row) => row.installationId === installationId && !row.syncedFromHost)
        .toArray(),
      snapshotKeys.length === 1
        ? Promise.all([db.botRunSteps.get(snapshotKeys[0]!)])
        : db.botRunSteps.bulkGet(snapshotKeys),
    ])
    const deliveryByRunId = new Map<string, (typeof deliveryRows)[number]>()
    for (const delivery of deliveryRows) {
      if (delivery.runId && !deliveryByRunId.has(delivery.runId)) {
        deliveryByRunId.set(delivery.runId, delivery)
      }
    }
    for (let i = 0; i < matchingCandidates.length; i += 1) {
      const candidate = matchingCandidates[i]!
      const delivery = deliveryByRunId.get(candidate.runId)
      if (!delivery) continue
      const snapshot = snapshotRows[i]
      const snapshotValue = snapshot?.output as { id?: unknown; runId?: unknown } | undefined
      if (
        snapshot?.status !== "completed" ||
        snapshotValue?.id !== candidate.snapshotId ||
        snapshotValue.runId !== candidate.runId
      )
        continue
      references.push({
        sourceRunId: candidate.runId,
        repository: candidate.repository,
        branch: candidate.branch,
        headSha: candidate.headSha,
        snapshotId: candidate.snapshotId,
        sourcePayload: delivery.envelope.payload,
      })
      if (references.length === 256) return references
    }
  }
  return references
}

/**
 * The snapshot both `ctx.bots.getInstallation` and a lifecycle hook receive.
 * `definition` must be the same installation's resolved definition — callers
 * own that pairing.
 */
export async function projectBotInstallationSnapshot(
  installation: BotInstallationRow,
  definition: ResolvedBotDefinition
): Promise<BotInstallationSnapshot> {
  const db = getDb()
  const accounts = [
    ...new Set(
      Object.values(installation.credentialBindings).flatMap((binding) =>
        binding.integrationAccountId ? [binding.integrationAccountId] : []
      )
    ),
  ]
  const boundSubscriptions =
    accounts.length > 0
      ? await db.integrationSubscriptions.where("accountId").anyOf(accounts).toArray()
      : []
  const endpoints = await Promise.all(
    boundSubscriptions.map((subscription) =>
      getIntegrationIngressEndpoint(subscription.pluginId, subscription.accountId)
    )
  )
  const enabledEndpointAccounts = new Set(
    endpoints.filter((endpoint) => endpoint?.enabled).map((endpoint) => endpoint!.accountId)
  )
  const config = {
    ...defaultsFromConfigSchema(definition.configSchema),
    ...installation.config,
  }
  return {
    id: installation.id,
    createdAt: installation.createdAt,
    activatedAt: installation.activatedAt,
    config,
    triggerState: installation.triggerState ?? {},
    monitor: installation.monitor,
    publications: await publicationReferences(installation.id, config.repository),
    webhookEnabled: boundSubscriptions.some(
      (subscription) => subscription.enabled && enabledEndpointAccounts.has(subscription.accountId)
    ),
    definitionId: installation.definitionId,
    pinnedVersion: installation.pinnedVersion,
    status: installation.status,
    scope: installation.scope,
    triggers: definition.triggers.map((trigger) => ({
      id: trigger.id,
      kind: trigger.kind,
      armed: isBotTriggerArmed(installation, trigger),
    })),
    // Which slots are bound, never WHICH account/session/adapter — those
    // ids are the broker's to resolve, not the handler's to see.
    credentialSlots: (definition.requires?.credentials ?? []).map((slot) => {
      const binding = installation.credentialBindings[slot.id]
      return {
        id: slot.id,
        optional: !!slot.optional,
        bound: Boolean(
          binding?.integrationAccountId || binding?.authSessionId || binding?.adapterId
        ),
      }
    }),
  }
}
