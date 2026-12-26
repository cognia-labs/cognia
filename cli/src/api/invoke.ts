/**
 * One command call, from a validated body to a result.
 *
 * Three things happen here that the transport deliberately does not do:
 *
 *   - The wire is checked against the command. `authorize_transport` refuses a
 *     non-`execution` target on the device wire, so sending one is a
 *     guaranteed 403 and is refused locally instead.
 *   - An idempotency key is minted. The host requires a UUID header for the
 *     1090 commands the manifest marks `required`, and a caller who has to
 *     invent one by hand will eventually reuse one.
 *   - An approval the CLI cannot satisfy is named before the call. The host
 *     answers `interactive_approval_required` and `signed_policy_required`
 *     with the right status, but not with the command that fixes it.
 */

import { randomUUID } from "node:crypto"

import type { CliFailure } from "../cli/errors"
import { paginationPlan, type PaginationPlan } from "./paging"
import type { ApiCommandEntry } from "./types"
import { UUID_RE } from "./validate"
import {
  operationPath,
  failureFromResponse,
  type CommandFailure,
  type CommandOutcome,
  type HostTransport,
  type RequestOptions,
} from "./transport"

/**
 * The command that mints an approval lease cannot be asked to present one.
 * `authorize_approval` carves out exactly this name, so the CLI must not
 * refuse it for the reason the host would waive.
 */
export const LEASE_ISSUING_COMMAND = "host_admin_lease_issue"

/** The field names the host reads a lease and a policy out of. */
const LEASE_FIELDS = ["adminLease", "admin_lease"]
const POLICY_FIELDS = ["policyId", "policy_id"]

function hasAnyField(body: Record<string, unknown>, fields: string[]): boolean {
  return fields.some((field) => typeof body[field] === "string" && body[field] !== "")
}

export interface PreflightInput {
  entry: ApiCommandEntry
  transport: HostTransport
  body: Record<string, unknown>
}

/**
 * Refuse a call the host is certain to reject, with the remedy attached.
 * Returns undefined when the call is worth making.
 */
export function preflight(input: PreflightInput): CliFailure | undefined {
  const { entry, transport, body } = input

  if (!entry.wires.includes(transport.wire)) {
    const other = transport.wire === "http" ? "internal" : "http"
    return {
      error: `${entry.name} is not carried on the ${transport.wire} wire`,
      details: [
        `target ${entry.target}, reachable on: ${entry.wires.join(", ")}`,
        transport.wire === "http"
          ? "the paired-device wire admits only execution and host-admin commands"
          : "this command is only exposed to paired devices",
      ],
      cause: "unknown-command",
      fix: entry.wires.includes(other)
        ? [`use a ${other === "internal" ? "headless" : "device"} host for this command`]
        : ["this command has no wire the CLI can reach"],
      inspect: [`cognia-agent api describe ${entry.name}`],
    }
  }

  // Approvals only bind the device wire. A loopback service principal is the
  // policy authority for the Brain plane, so the internal wire skips them.
  if (transport.wire !== "http") return undefined

  if (entry.approval === "interactive" && entry.name !== LEASE_ISSUING_COMMAND) {
    if (!hasAnyField(body, LEASE_FIELDS)) {
      return {
        error: `${entry.name} needs an approval lease a human granted on the host`,
        cause: "refused",
        fix: [
          `cognia-agent api call host_admin_lease_issue --operations '["${entry.name}"]'`,
          "then pass the lease as --admin-lease <lease>",
        ],
        inspect: [`cognia-agent api describe ${entry.name}`],
      }
    }
  }

  if (entry.approval === "signed-policy" && !hasAnyField(body, POLICY_FIELDS)) {
    return {
      error: `${entry.name} needs an active host policy`,
      details: [`capability ${entry.capability}, risk ${entry.risk}`],
      cause: "refused",
      fix: [
        "pass --policy-id <id> naming a policy the host has signed for this capability",
        "a policy is authored on the host, not by this CLI",
      ],
      inspect: [`cognia-agent api describe ${entry.name}`],
    }
  }

  return undefined
}

export interface InvokeInput {
  entry: ApiCommandEntry
  body: Record<string, unknown>
  transport: HostTransport
  /** Budget of each request, and of a `wait` that names no total. */
  timeoutMs: number
  /** Poll an accepted command until its receipt settles. */
  wait?: boolean
  all?: boolean
  maxPages?: number
  /**
   * Called with each page of `all` as it arrives. The items are then not
   * collected, so a long list needs no more memory than one page, and the
   * result carries the metadata only. Awaited, so a slow reader slows the walk.
   */
  onPage?: (page: ResultPage) => void | Promise<void>
  /**
   * Budget of the whole call: every page, and every poll of `wait`. Without
   * one, `all` is bounded by `maxPages` requests of `timeoutMs` each.
   */
  totalTimeoutMs?: number
  signal?: AbortSignal
  /** Overrides the minted key. Only useful when retrying a specific call. */
  idempotencyKey?: string
  /** Injected so the wait loop does not really sleep in tests. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  newId?: () => string
}

export const WAIT_POLL_INTERVAL_MS = 500

/** One page of an `all` walk, as the Host answered it. */
export interface ResultPage {
  items: unknown[]
  result: Record<string, unknown>
}

export interface InvokeResult {
  outcome: CommandOutcome
  /** Present when the call was accepted rather than completed. */
  operationId?: string
  /** True when `--wait` polled the receipt to a settled state. */
  waited?: boolean
}

/**
 * The abort reason that says a person interrupted the command, as opposed to a
 * budget running out. Only the former cancels the work on the Host: a slow
 * change is not one the operator changed their mind about.
 */
export const INTERRUPTED = new DOMException("command interrupted", "AbortError")

/** How long an interrupted call waits for the Host to say what became of it. */
export const CANCEL_GRACE_MS = 15_000

function schemaProperties(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const properties = schema?.properties
  return properties && typeof properties === "object" ? (properties as Record<string, unknown>) : {}
}

/** Whether the command takes an `execution` a second call can cancel it by. */
function cancelsByExecution({ entry, body }: InvokeInput): boolean {
  const execution = schemaProperties(entry.inputSchema).execution as
    Record<string, unknown> | undefined
  return (
    "cancel" in schemaProperties(execution) &&
    (body.execution as { cancel?: unknown } | undefined)?.cancel !== true
  )
}

/**
 * Run a command that names its `execution`. Interrupting it asks the Host to
 * cancel and then waits for the call's own answer, because only that says
 * whether the cancel came before the change was made.
 */
async function executeCancellable(
  input: InvokeInput,
  options: RequestOptions
): Promise<CommandOutcome> {
  const { entry, transport, signal } = input
  const newId = input.newId ?? randomUUID
  const execution = {
    id: (input.body.execution as { id?: string } | undefined)?.id ?? newId(),
  }
  const body = { ...input.body, execution }
  const waiting = new AbortController()
  let grace: ReturnType<typeof setTimeout> | undefined
  let cancel: Promise<CommandOutcome> | undefined
  const onAbort = () => {
    if (signal?.reason !== INTERRUPTED) return waiting.abort(signal?.reason)
    grace = setTimeout(() => waiting.abort(), CANCEL_GRACE_MS)
    cancel = transport.execute(
      entry.name,
      { ...body, execution: { ...execution, cancel: true } },
      {
        timeoutMs: CANCEL_GRACE_MS,
        // The cancel is a request of its own, not a replay of the change.
        ...(options.idempotencyKey ? { idempotencyKey: newId() } : {}),
      }
    )
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    const outcome = await transport.execute(entry.name, body, {
      ...options,
      signal: waiting.signal,
    })
    if (!cancel || outcome.ok || outcome.cause !== "timeout") return outcome
    const cancelled = await cancel
    return {
      ...outcome,
      message: cancelled.ok
        ? "interrupted: the host was asked to cancel but has not said whether the change was made"
        : `interrupted, and the host could not be asked to cancel: ${cancelled.message}`,
    }
  } finally {
    clearTimeout(grace)
    signal?.removeEventListener("abort", onAbort)
  }
}

/** A usage mistake found here: `unsent` tells it from a Host's own refusal of the request. */
function refuseUnsent(message: string, code?: string): InvokeResult {
  return {
    outcome: {
      ok: false,
      cause: "invalid-request",
      unsent: true,
      message,
      ...(code ? { code } : {}),
    },
  }
}

export async function invokeCommand(input: InvokeInput): Promise<InvokeResult> {
  if (input.signal?.aborted)
    return {
      outcome: {
        ok: false,
        cause: "timeout",
        unsent: true,
        message: "command stopped before dispatch",
      },
    }
  const now = input.now ?? Date.now
  const started = now()
  const totalDeadline =
    input.totalTimeoutMs === undefined ? Infinity : started + input.totalTimeoutMs
  const options: RequestOptions = {
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    // A required key is minted below, and the host's idempotency ledger is
    // shared by every route; structural reads repeat harmlessly. Only these
    // may be sent again another way after the first attempt may have arrived.
    replaySafe: input.entry.idempotency === "required" || input.entry.idempotency === "structural",
    ...(input.entry.idempotency === "required"
      ? { idempotencyKey: input.idempotencyKey ?? (input.newId ?? randomUUID)() }
      : input.idempotencyKey
        ? { idempotencyKey: input.idempotencyKey }
        : {}),
  }
  if (options.idempotencyKey && !UUID_RE.test(options.idempotencyKey))
    return refuseUnsent(
      "--idempotency-key must be a UUID (use --body-idempotency-key for business intents)"
    )
  const maxPages = input.maxPages ?? 1000
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 10000)
    return refuseUnsent("--max-pages must be between 1 and 10000")
  const plan = input.all ? paginationPlan(input.entry) : null
  if (input.all && !plan)
    return refuseUnsent(
      `${input.entry.name} declares no page token --all can follow ` +
        "(pageToken→nextPageToken or cursor→nextCursor); drop --all or page through it by hand",
      "pagination_unsupported"
    )
  const budget = () => Math.max(1, Math.min(input.timeoutMs, totalDeadline - now()))
  const execute = (body: Record<string, unknown>) =>
    input.transport.execute(input.entry.name, body, { ...options, timeoutMs: budget() })
  let outcome = cancelsByExecution(input)
    ? await executeCancellable(input, { ...options, timeoutMs: budget() })
    : await execute(input.body)
  let operationId: string | undefined
  let waited: boolean | undefined
  if (outcome.ok && outcome.accepted) {
    operationId = outcome.operationId
    if (input.wait && !operationId)
      return {
        outcome: {
          ok: false,
          cause: "failed",
          message: "accepted command returned no operation id",
        },
      }
    if (input.wait && operationId) {
      outcome = await pollOperation({
        transport: input.transport,
        operationId,
        timeoutMs: input.timeoutMs,
        deadline: input.totalTimeoutMs === undefined ? started + input.timeoutMs : totalDeadline,
        sleep: input.sleep,
        now: input.now,
        signal: input.signal,
      })
      waited = true
    }
  }
  if (plan && outcome.ok && !outcome.accepted)
    outcome = await followPages({
      plan,
      first: outcome.result,
      next: (token) => execute({ ...input.body, [plan.request]: token }),
      startedAt: input.body[plan.request],
      maxPages,
      outOfTime: () => input.signal?.aborted === true || now() >= totalDeadline,
      onPage: input.onPage,
    })
  return { outcome, ...(operationId ? { operationId } : {}), ...(waited ? { waited } : {}) }
}

interface PageWalk {
  plan: PaginationPlan
  first: unknown
  next: (token: string) => Promise<CommandOutcome>
  /** The continuation the caller's own body started from. */
  startedAt: unknown
  maxPages: number
  outOfTime: () => boolean
  onPage?: InvokeInput["onPage"]
}

/** Sizes the Host measures per page, so the whole list's is their sum. */
const PER_PAGE_SIZES = ["approximateBytes"]

function pageOf(result: unknown, list: string): ResultPage | null {
  if (!result || typeof result !== "object") return null
  const items = (result as Record<string, unknown>)[list]
  return Array.isArray(items) ? { items, result: result as Record<string, unknown> } : null
}

/** A result shape the contract gives a refusal: `{ ok: false, code | reason }`. */
function domainRefusal(result: unknown): { code: string } | null {
  if (!result || typeof result !== "object" || (result as { ok?: unknown }).ok !== false)
    return null
  const { code, reason } = result as { code?: unknown; reason?: unknown }
  return { code: [code, reason].find((value) => typeof value === "string") ?? "refused" }
}

/**
 * Follow a list to its last page.
 *
 * What stands beside the items is the last page's: `total`, `hasMore` and
 * `truncated` describe where the walk ended, not where it began.
 */
async function followPages(walk: PageWalk): Promise<CommandOutcome> {
  const { plan } = walk
  const failed = (message: string, code?: string): CommandFailure => ({
    ok: false,
    cause: "failed",
    message,
    ...(code ? { code } : {}),
  })
  const refused = (number: number, code: string, answer: unknown): CommandFailure => ({
    ok: false,
    cause: "refused",
    code,
    message: `the host refused page ${number}: ${code}`,
    problem: answer as Record<string, unknown>,
  })
  let page = pageOf(walk.first, plan.list)
  const declined = page ? null : domainRefusal(walk.first)
  // A refusal is the command's own answer, the same one it gives without --all.
  // A page reader is handed items only, so there it has to be the failure.
  if (declined)
    return walk.onPage ? refused(1, declined.code, walk.first) : { ok: true, result: walk.first }
  if (!page) return failed(`--all expected a page with ${plan.list} and ${plan.continuation}`)
  const items: unknown[] = []
  const sizes: Record<string, number> = {}
  const seen = new Set<unknown>([walk.startedAt])
  for (let count = 1; ; count++) {
    if (walk.onPage) await walk.onPage(page)
    else for (const item of page.items) items.push(item)
    for (const name of PER_PAGE_SIZES) {
      const size = page.result[name]
      if (typeof size === "number") sizes[name] = (sizes[name] ?? 0) + size
    }
    const token = page.result[plan.continuation]
    if (typeof token !== "string" || token.length === 0) {
      // A page that says more follow but names no way to get them would
      // otherwise end the walk early and look complete.
      if (page.result.hasMore === true)
        return failed(
          `host reported more pages but returned no ${plan.continuation}`,
          "pagination_truncated"
        )
      const { [plan.continuation]: _end, [plan.list]: _items, ...metadata } = page.result
      return {
        ok: true,
        result: { ...metadata, ...sizes, ...(walk.onPage ? {} : { [plan.list]: items }) },
      }
    }
    if (walk.outOfTime())
      return { ok: false, cause: "timeout", message: "pagination exceeded its total budget" }
    if (seen.has(token)) return failed("host repeated a page token", "pagination_stalled")
    if (count >= walk.maxPages)
      return failed("--max-pages reached before the final page", "pagination_limit")
    seen.add(token)
    const answer = await walk.next(token)
    if (!answer.ok) return answer
    const following: ResultPage | null = answer.accepted ? null : pageOf(answer.result, plan.list)
    const refusal = domainRefusal(answer.result)
    if (!following && refusal) return refused(count + 1, refusal.code, answer.result)
    if (!following) return failed("host returned an invalid pagination page")
    // A page token points into one state of the list. Rows from two states
    // would repeat some and miss others, so the walk is not stitched together.
    const [before, after] = [page.result.revision, following.result.revision]
    const changed = before !== undefined && after !== undefined && before !== after
    if (plan.request === "pageToken" && changed)
      return failed(
        "the list changed while its pages were being read; run the command again",
        "pagination_changed"
      )
    page = following
  }
}

interface PollInput {
  transport: HostTransport
  operationId: string
  timeoutMs: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  deadline?: number
  signal?: AbortSignal
}

/**
 * The answer to a poll that says nothing about the operation. The work was
 * accepted and may be running, so this carries its id, and drops the poll's
 * own problem and retry advice: sending the command again would run it twice.
 */
function unreadOperation(operationId: string, poll: CommandFailure): CommandFailure {
  const {
    retryable: _retryable,
    retryAfter: _after,
    retryAfterMs: _afterMs,
    problem: _,
    ...rest
  } = poll
  return {
    ...rest,
    operationId,
    message: `operation ${operationId} was accepted, but its state could not be read: ${poll.message}`,
  }
}

/**
 * Poll an accepted command's receipt until it settles or the budget runs out.
 *
 * The budget is the same `--timeout` the call itself used, so `--wait` never
 * hangs longer than the operator asked a single command to take. Every answer
 * but a success names the operation, so the caller can go on following it.
 */
export async function pollOperation(input: PollInput): Promise<CommandOutcome> {
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = input.now ?? Date.now
  const deadline = input.deadline ?? now() + input.timeoutMs
  const { operationId } = input
  const routePath = operationPath(input.transport.wire, operationId)

  while (now() < deadline) {
    if (input.signal?.aborted) break
    await sleep(Math.min(WAIT_POLL_INTERVAL_MS, Math.max(0, deadline - now())))
    if (input.signal?.aborted || now() >= deadline) break
    const outcome = await input.transport.request("GET", routePath, undefined, {
      timeoutMs: Math.max(1, Math.min(input.timeoutMs, deadline - now())),
      signal: input.signal,
    })
    if (!outcome.ok) return unreadOperation(operationId, outcome)
    // The route answers the Operation document (ADR-0175): branch on
    // `done`, then on `error`.
    if (
      !outcome.result ||
      typeof outcome.result !== "object" ||
      typeof (outcome.result as { done?: unknown }).done !== "boolean"
    )
      return {
        ok: false,
        cause: "failed",
        operationId,
        message: "host returned an invalid operation",
      }
    const operation = outcome.result as Record<string, unknown> & { done: boolean }
    const status = typeof operation.status === "string" ? operation.status : undefined
    if (!operation.done) continue
    const error = operation.error
    if (error !== undefined && error !== null) {
      const detail =
        typeof error === "string"
          ? error
          : typeof error === "object" && typeof (error as { detail?: unknown }).detail === "string"
            ? (error as { detail: string }).detail
            : undefined
      return {
        ...failureFromResponse(
          typeof (error as { status?: unknown }).status === "number"
            ? (error as { status: number }).status
            : 500,
          error
        ),
        operationId,
        message: detail ?? `operation ${operationId} failed`,
      }
    }
    if (status === "cancelled")
      return {
        ok: false,
        cause: "failed",
        code: "operation_cancelled",
        operationId,
        message: `operation ${operationId} was cancelled`,
      }
    if (status === "failed" || status === "error") {
      return {
        ok: false,
        cause: "failed",
        operationId,
        message: `operation ${operationId} failed`,
      }
    }
    return { ok: true, result: Object.hasOwn(operation, "result") ? operation.result : operation }
  }

  return {
    ok: false,
    cause: "timeout",
    operationId,
    message:
      input.signal?.reason === INTERRUPTED
        ? `interrupted: operation ${operationId} is still running on the host`
        : `operation ${operationId} was still running when the time to wait for it ran out`,
  }
}
