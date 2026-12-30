/**
 * Asking GitHub to repeat the App webhook deliveries it could not make while
 * this Host was away. GitHub never retries on its own, keeps a delivery
 * repeatable for three days, and lists attempts newest first behind a cursor.
 *
 * All attempts of one event share its GUID, so an event is done once any of
 * them succeeded, and a request GitHub accepted counts for nothing until a
 * later attempt shows how it ended.
 */

import type {
  GithubDeliveryCatchUp,
  GithubMissedDelivery,
  IntegrationAccountRow,
} from "@/lib/db/integration-types"
import { saveGithubDeliveryCatchUp } from "./github-installation-store"
import { appendIntegrationAudit, listIntegrationAccounts } from "@/lib/db/integrations"
import { loggers } from "@cognia/logging"
import { GithubPausedError } from "@/lib/github/rate-limit"
import { authenticatedGithubAppRequest, githubAppKey } from "./github-app"

/** GitHub's own limit on repeating a delivery. */
export const GITHUB_REDELIVERY_WINDOW_MS = 3 * 24 * 60 * 60 * 1000
/** How long an outcome GitHub no longer changes stays visible. */
const GAVE_UP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const MAX_REQUESTS_PER_EVENT = 5
const BASE_BACKOFF_MS = 15 * 60 * 1000
/** How long to look for the attempt an accepted request leads to. */
const OUTCOME_WAIT_MS = 30 * 60 * 1000
/** Pages and redelivery requests one pass may spend on one App. */
const PAGES_PER_PASS = 20
const REQUESTS_PER_PASS = 50
/** With this many events still owed, older stretches stay unread for now. */
const MISSED_LIMIT = 500

interface GithubHookDelivery {
  id: number
  guid: string
  delivered_at: string
  redelivery?: boolean
  status_code: number
  event?: string
  action?: string | null
  installation_id?: number | null
}

interface AppResponse<T> {
  status: number
  headers: Record<string, string>
  data: T
}

export interface GithubDeliveryRecoveryDependencies {
  listAccounts(pluginId: string): Promise<IntegrationAccountRow[]>
  /** What tells one App from another; undefined when its credential cannot be read. */
  appKey(sessionId: string): Promise<string | undefined>
  request<T>(sessionId: string, path: string, init?: { method?: string }): Promise<AppResponse<T>>
  save(accountIds: string[], progress: GithubDeliveryCatchUp): Promise<void>
  appendAudit(input: Parameters<typeof appendIntegrationAudit>[0]): Promise<unknown>
  now(): number
}

const DEPENDENCIES: GithubDeliveryRecoveryDependencies = {
  listAccounts: listIntegrationAccounts,
  appKey: githubAppKey,
  request: authenticatedGithubAppRequest,
  save: saveGithubDeliveryCatchUp,
  appendAudit: appendIntegrationAudit,
  now: Date.now,
}

/** GitHub answered something this pass cannot go on from. */
class GithubDeliveryError extends Error {
  constructor(
    readonly status: number,
    /** Set when GitHub asked this Host to wait. */
    readonly pausedUntil?: number
  ) {
    super(`GitHub answered the App delivery request with status ${status}`)
    this.name = "GithubDeliveryError"
  }
}

/** When GitHub wants the next request, or undefined when it did not limit this one. */
function limitedUntil(response: AppResponse<unknown>, now: number): number | undefined {
  const { status, headers } = response
  const spent = headers["x-ratelimit-remaining"] === "0"
  const after = headers["retry-after"]
  if (status !== 429 && !(status === 403 && (spent || after !== undefined))) return undefined
  const seconds = Number(after)
  if (after !== undefined && Number.isFinite(seconds)) return now + Math.max(seconds, 1) * 1000
  const reset = Number(headers["x-ratelimit-reset"])
  if (spent && Number.isFinite(reset)) return Math.max(reset * 1000, now + 1000)
  // GitHub's advice for a limit that names no time.
  return now + 60_000
}

function nextCursor(headers: Record<string, string>): string | undefined {
  const next = /<([^>]+)>\s*;[^,]*\brel="?next"?/.exec(headers.link ?? "")?.[1]
  return next
    ? (new URL(next, "https://github.com").searchParams.get("cursor") ?? undefined)
    : undefined
}

const succeeded = (delivery: GithubHookDelivery) =>
  delivery.status_code >= 200 && delivery.status_code < 400

const isAfter = (id: number, untilId: string | undefined) =>
  untilId === undefined || BigInt(id) > BigInt(untilId)

const iso = (at: number) => new Date(at).toISOString()

/** One pass over one App: read what is new, settle what is known, ask again for the rest. */
async function catchUpApp(
  accounts: IntegrationAccountRow[],
  deps: GithubDeliveryRecoveryDependencies
): Promise<void> {
  const lead = accounts.find(receives) ?? accounts[0]
  const installations = new Set(accounts.map((account) => account.remoteAccountId))
  const now = deps.now()
  const known = accounts.find((account) => account.deliveryCatchUp)?.deliveryCatchUp
  if (known?.pausedUntil && Date.parse(known.pausedUntil) > now) return
  // Nothing sent before the first of the App's accounts was added was for this Host.
  const oldest = Math.max(
    now - GITHUB_REDELIVERY_WINDOW_MS,
    Math.min(...accounts.map((account) => Date.parse(account.createdAt)))
  )
  const settled = new Set(known?.settledGuids)
  const missed = new Map(known?.missed.map((entry) => [entry.guid, entry]))
  let newestId = known?.newestId
  let unread = known?.unread ?? []
  let checkedAt = known?.checkedAt
  let pages = PAGES_PER_PASS

  const save = (stopped: Pick<GithubDeliveryCatchUp, "pausedUntil" | "error"> = {}) =>
    deps.save(
      accounts.map((account) => account.id),
      {
        ...(checkedAt ? { checkedAt } : {}),
        ...(newestId ? { newestId } : {}),
        unread,
        settledGuids: unread.length ? [...settled] : [],
        missed: [...missed.values()],
        ...stopped,
      }
    )
  const audit = (entry: GithubMissedDelivery, outcome: "allowed" | "succeeded" | "failed") =>
    deps.appendAudit({
      pluginId: lead.pluginId,
      integrationId: lead.integrationId,
      accountId: lead.id,
      kind: "github.delivery.redelivery",
      outcome,
      detail: {
        deliveryId: entry.deliveryId,
        deliveryGuid: entry.guid,
        event: entry.event,
        requests: entry.requests,
        ...(entry.gaveUpBecause ? { reason: entry.gaveUpBecause } : {}),
      },
    })
  const giveUp = async (
    entry: GithubMissedDelivery,
    gaveUpBecause: NonNullable<GithubMissedDelivery["gaveUpBecause"]>
  ) => {
    const { dueAt: _due, ...rest } = entry
    const ended = { ...rest, state: "gaveUp" as const, gaveUpBecause }
    missed.set(entry.guid, ended)
    await audit(ended, "failed")
  }
  const call = async <T>(path: string, init?: { method?: string }) => {
    const response = await deps.request<T>(lead.authSessionId, path, init)
    const until = limitedUntil(response, now)
    if (until !== undefined) throw new GithubDeliveryError(response.status, until)
    return response
  }

  const read = async (delivery: GithubHookDelivery) => {
    const { guid } = delivery
    const entry = missed.get(guid)
    if (succeeded(delivery)) {
      if (entry) {
        missed.delete(guid)
        if (entry.requests > 0) await audit(entry, "succeeded")
      }
      // A first attempt has no older one that could still turn up.
      if (delivery.redelivery) settled.add(guid)
      return
    }
    if (settled.has(guid)) return
    const installation = delivery.installation_id
    if (installation != null && !installations.has(String(installation))) return
    if (!entry) {
      missed.set(guid, {
        guid,
        deliveryId: String(delivery.id),
        event: [delivery.event, delivery.action].filter(Boolean).join(".") || undefined,
        ...(installation != null ? { installationId: String(installation) } : {}),
        firstTriedAt: delivery.delivered_at,
        state: "waiting",
        requests: 0,
      })
      return
    }
    // Attempts come newest first, so an older one only moves the first try back.
    if (Date.parse(delivery.delivered_at) < Date.parse(entry.firstTriedAt)) {
      missed.set(guid, { ...entry, firstTriedAt: delivery.delivered_at })
    }
    if (entry.state === "gaveUp" || !isAfter(delivery.id, entry.deliveryId)) return
    missed.set(guid, {
      ...missed.get(guid)!,
      deliveryId: String(delivery.id),
      ...(entry.state === "requested"
        ? { state: "waiting" as const, dueAt: iso(now + backoff(entry.requests)) }
        : {}),
    })
  }

  /**
   * Read one stretch, newest first. What is left of it when the budget ends or
   * GitHub stops answering goes back to `unread`, before the older ones.
   */
  const walk = async (stretch: GithubDeliveryCatchUp["unread"][number], isTop = false) => {
    let { cursor } = stretch
    try {
      if (await readDownTo(stretch.untilId, cursor, (next) => (cursor = next))) return
    } catch (error) {
      if (cursor || !isTop) unread = [{ ...stretch, cursor }, ...unread]
      throw error
    }
    unread = [{ ...stretch, cursor }, ...unread]
  }
  /** Whether `untilId`, or the oldest delivery that matters, was reached. */
  const readDownTo = async (
    untilId: string | undefined,
    start: string | undefined,
    onPage: (next: string | undefined) => void
  ): Promise<boolean> => {
    let cursor = start
    while (pages > 0) {
      pages -= 1
      const query = new URLSearchParams({ per_page: "100", ...(cursor ? { cursor } : {}) })
      const response = await call<GithubHookDelivery[]>(`/app/hook/deliveries?${query}`)
      if (cursor && [400, 404, 422].includes(response.status)) {
        // GitHub no longer knows the cursor; the stretch starts over from the top.
        cursor = undefined
        onPage(cursor)
        continue
      }
      if (response.status !== 200 || !Array.isArray(response.data)) {
        throw new GithubDeliveryError(response.status)
      }
      const end = response.data.findIndex(
        (delivery) => !isAfter(delivery.id, untilId) || Date.parse(delivery.delivered_at) < oldest
      )
      const fresh = end === -1 ? response.data : response.data.slice(0, end)
      for (const delivery of fresh) await read(delivery)
      if (!cursor && fresh.length && isAfter(fresh[0].id, newestId)) {
        newestId = String(fresh[0].id)
      }
      cursor = nextCursor(response.headers)
      if (end !== -1 || !cursor) return true
      onPage(cursor)
    }
    return false
  }

  try {
    await walk({ untilId: newestId }, true)
    checkedAt = iso(now)
    while (unread.length && pages > 0 && owed(missed) < MISSED_LIMIT) {
      const [stretch, ...older] = unread
      unread = older
      await walk(stretch)
    }
    await save()

    let requests = REQUESTS_PER_PASS
    const oldestFirst = [...missed.values()].sort(
      (a, b) => Date.parse(a.firstTriedAt) - Date.parse(b.firstTriedAt)
    )
    for (const entry of oldestFirst) {
      const tried = Date.parse(entry.firstTriedAt)
      if (entry.state === "gaveUp") {
        if (now - tried > GAVE_UP_RETENTION_MS) missed.delete(entry.guid)
        continue
      }
      if (now - tried >= GITHUB_REDELIVERY_WINDOW_MS) {
        await giveUp(entry, "tooOld")
        continue
      }
      if (entry.dueAt && Date.parse(entry.dueAt) > now) continue
      if (entry.requests >= MAX_REQUESTS_PER_EVENT) {
        await giveUp(entry, "stillFailing")
        continue
      }
      if (requests <= 0) continue
      requests -= 1
      const response = await call(`/app/hook/deliveries/${entry.deliveryId}/attempts`, {
        method: "POST",
      })
      const asked = { ...entry, requests: entry.requests + 1 }
      if (response.status >= 200 && response.status < 300) {
        missed.set(entry.guid, { ...asked, state: "requested", dueAt: iso(now + OUTCOME_WAIT_MS) })
        await audit(asked, "allowed")
      } else if ([400, 404, 410, 422].includes(response.status)) {
        await giveUp(asked, "refused")
      } else if (response.status >= 500) {
        missed.set(entry.guid, {
          ...asked,
          state: "waiting",
          dueAt: iso(now + backoff(asked.requests)),
        })
      } else {
        // The credential, not this delivery, is the problem.
        throw new GithubDeliveryError(response.status)
      }
    }
    await save()
  } catch (error) {
    const pausedUntil =
      error instanceof GithubDeliveryError
        ? error.pausedUntil
        : error instanceof GithubPausedError
          ? error.until
          : undefined
    await save(
      pausedUntil !== undefined
        ? { pausedUntil: iso(pausedUntil) }
        : {
            error: {
              ...(error instanceof GithubDeliveryError ? { status: error.status } : {}),
              at: iso(now),
            },
          }
    )
    if (pausedUntil === undefined) throw error
  }
}

const backoff = (requests: number) => BASE_BACKOFF_MS * 2 ** Math.max(0, requests - 1)

const owed = (missed: ReadonlyMap<string, GithubMissedDelivery>) =>
  [...missed.values()].filter((entry) => entry.state !== "gaveUp").length

/** Whether a person left the account and its endpoint switched on. */
const receives = (account: IntegrationAccountRow) =>
  account.enabled && account.ingressEndpoint?.enabled === true

/** Apps a pass is going on for; a slow one is not joined by a second. */
const catchingUp = new Set<string>()

/**
 * Catch up with every GitHub App whose events this Host receives, each on its
 * own. A personal access token has no such list, so its accounts are left out.
 */
export async function reconcileGithubAppDeliveries(
  deps: GithubDeliveryRecoveryDependencies = DEPENDENCIES
): Promise<void> {
  const apps = new Map<string, IntegrationAccountRow[]>()
  for (const account of await deps.listAccounts("github-delivery")) {
    if (account.integrationId !== "github" || account.providerId !== "github-app") continue
    // Without an endpoint here the App reports to somebody else's server.
    if (!account.ingressEndpoint) continue
    const key = (await deps.appKey(account.authSessionId).catch(() => undefined)) ?? account.id
    apps.set(key, [...(apps.get(key) ?? []), account])
  }
  await Promise.all(
    [...apps].map(async ([key, accounts]) => {
      if (catchingUp.has(key) || !accounts.some(receives)) return
      catchingUp.add(key)
      try {
        await catchUpApp(accounts, deps)
      } catch (error) {
        loggers.plugin.warn("GitHub delivery catch-up stopped", {
          accountId: accounts[0].id,
          error,
        })
      } finally {
        catchingUp.delete(key)
      }
    })
  )
}
