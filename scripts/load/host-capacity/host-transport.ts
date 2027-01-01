/**
 * The Host side of a capacity run: paired devices that send chat turns
 * through HostState and watch their fate on the event socket (ADR-0259 §11).
 *
 * - **owner** mode pairs `count` devices of a single-user Host's owner with
 *   `cognia-server pair --direct` (run where the Host runs, through `exec`),
 *   and holds an interactive admin lease per device for `host_state_submit`,
 *   answering the Host's consent request from the console side;
 * - **persons** mode registers one OIDC device per person of a multi-tenant
 *   Host's org (seeded as for the compose smoke's persons tier). A person's
 *   partition takes HostState data intents without a lease.
 *
 * Every RPC goes through one call that counts the Host's refusals (429, and a
 * 503 from a full brain bridge) into the runner's tally, because the Host
 * counts every refusal on its public plane, a send's or not.
 */
import { execFile as execFileCallback } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import {
  authorizationHeaders,
  createDeviceSession,
  hostStateAction,
  newDeviceKeys,
  parsePairPayload,
  registerDevice,
  sessionStateChannel,
  signInDevice,
  socketTicket,
} from "../../smoke/lib/host-device.mjs"
import type { PlannedArrival, SchedulerClock } from "../lib/arrival.ts"
import type { Observation, Outcome } from "../lib/report.ts"
import type { HostChatTurnWorkload, Scenario } from "../lib/scenario.ts"
import type { CapacityTransport, SentTurn, Settlement } from "./orchestrate.ts"
import type { Sender } from "./senders.ts"
import {
  Tally,
  TurnTracker,
  classifySubmit,
  interTextGaps,
  refusalOf,
  type RefusalReason,
} from "./turns.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const execFile = promisify(execFileCallback)

const COMMANDS = new Map<string, { idempotency?: string }>(
  (
    JSON.parse(readFileSync(path.join(REPO_ROOT, "protocol/companion-commands.json"), "utf8")) as {
      commands: Array<{ name: string; idempotency?: string }>
    }
  ).commands.map((command) => [command.name, command])
)

/** Runs a `cognia-server` argv where the Host runs: a container exec prefix, or nothing locally. */
export type Exec = (argv: string[]) => Promise<string>

export function execWith(prefix: readonly string[], timeoutMs = 120_000): Exec {
  return async (argv) => {
    const [command, ...args] = [...prefix, ...argv]
    const { stdout } = await execFile(command, args, { timeout: timeoutMs, maxBuffer: 4 << 20 })
    return stdout
  }
}

export interface DeviceSession {
  deviceId: string
  auth(): Promise<{
    baseUrl: string
    privateKey: CryptoKey
    accessToken: string
    accessJti: string
    expiresAt: number
  }>
  invalidate(): void
}

export interface RpcAnswer {
  status: number
  headers: Headers
  /** The device plane's `result`, unwrapped; the problem document otherwise. */
  body: unknown
}

export interface RpcOptions {
  fetchImpl?: typeof fetch
  /** Called for every refusal the Host counts (`cognia_rpc_rejections_total`). */
  onRefusal?: (reason: RefusalReason) => void
  /** Setup calls wait a 429 out, as a client would; a run's sends never do. */
  waitOutRateLimit?: boolean
}

async function bodyOf(response: Response): Promise<unknown> {
  const text = await response.text()
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return text
  }
}

/** One canonical DPoP RPC of `session`'s device. */
export async function rpc(
  session: DeviceSession,
  name: string,
  args: unknown,
  options: RpcOptions = {}
): Promise<RpcAnswer> {
  const fetchImpl = options.fetchImpl ?? fetch
  const route = `/api/_rpc/${name}`
  const idempotencyKey = COMMANDS.get(name)?.idempotency === "required" ? randomUUID() : null
  for (let attempt = 0; ; attempt += 1) {
    const auth = await session.auth()
    const response = await fetchImpl(`${auth.baseUrl}${route}`, {
      method: "POST",
      headers: {
        ...(await authorizationHeaders(auth, "POST", route)),
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(args ?? {}),
    })
    const envelope = await bodyOf(response)
    const refusal = refusalOf(response.status, envelope)
    if (refusal) options.onRefusal?.(refusal)
    if (response.status === 401 && JSON.stringify(envelope).includes("invalid_access_token")) {
      // A Host restart drops its tokens; sign in again once.
      session.invalidate()
      if (attempt === 0) continue
    }
    if (response.status === 429 && options.waitOutRateLimit && attempt < 5) {
      const details = (envelope as { details?: { retryAfterSeconds?: number } } | null)?.details
      const seconds = Number(details?.retryAfterSeconds ?? response.headers.get("retry-after") ?? 1)
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, seconds) * 1000))
      continue
    }
    const body =
      response.ok &&
      envelope !== null &&
      typeof envelope === "object" &&
      Object.hasOwn(envelope, "result")
        ? (envelope as { result: unknown }).result
        : envelope
    return { status: response.status, headers: response.headers, body }
  }
}

function brief(value: unknown): string {
  return JSON.stringify(value)?.slice(0, 300) ?? String(value)
}

/** Pair one owner device through `cognia-server pair --direct` and sign it in. */
export async function pairOwnerDevice(options: {
  url: string
  exec: Exec
  name: string
  fetchImpl?: typeof fetch
}): Promise<DeviceSession> {
  const output = await options.exec([
    "cognia-server",
    "pair",
    "--device-name",
    options.name,
    "--direct",
    "--no-qr",
  ])
  const payload = parsePairPayload(output)
  if (!payload || payload.mode !== "owner-invitation") {
    throw new Error(
      `cognia-server pair printed no Owner invitation payload: ${output.slice(0, 200)}`
    )
  }
  const keys = await newDeviceKeys()
  const deviceId = randomUUID()
  const registered = await registerDevice({
    baseUrl: options.url,
    tenantId: payload.tenant,
    invitation: payload.invitation,
    deviceId,
    displayName: options.name,
    keys,
    fetchImpl: options.fetchImpl,
  })
  if (registered.status !== 200) {
    throw new Error(`registering ${options.name} → ${registered.status}: ${brief(registered.body)}`)
  }
  return signedInSession(options.url, payload.tenant, deviceId, keys, options.fetchImpl)
}

async function signedInSession(
  url: string,
  tenantId: string,
  deviceId: string,
  keys: Awaited<ReturnType<typeof newDeviceKeys>>,
  fetchImpl?: typeof fetch
): Promise<DeviceSession> {
  const signedIn = await signInDevice({
    baseUrl: url,
    tenantId,
    deviceId,
    privateKey: keys.auth.privateKey,
    fetchImpl,
  })
  if (!signedIn.auth) {
    throw new Error(`signing ${deviceId} in → ${signedIn.status}: ${brief(signedIn.body)}`)
  }
  return createDeviceSession({
    baseUrl: url,
    tenantId,
    deviceId,
    privateKey: keys.auth.privateKey,
    auth: signedIn.auth,
    fetchImpl,
  }) as DeviceSession
}

export interface Person {
  subject: string
  userId: string
}

/** `subject:userId,…` as the compose smoke's COGNIA_SMOKE_PERSONS. */
export function parsePersonList(spec: string): Person[] {
  return spec
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject, userId, ...rest] = entry.split(":")
      if (!subject || !userId || rest.length)
        throw new Error(`person "${entry}" is not subject:userId`)
      return { subject, userId }
    })
}

/** Register one OIDC device for `person` (a fixture-minted token) and sign it in. */
export async function pairPersonDevice(options: {
  url: string
  tokenUrl: string
  logtoOrg: string
  person: Person
  fetchImpl?: typeof fetch
}): Promise<DeviceSession> {
  const fetchImpl = options.fetchImpl ?? fetch
  const config = (await bodyOf(await fetchImpl(`${options.url}/api/auth/config`))) as {
    deploymentMode?: string
    oidc?: { audience?: string }
  } | null
  if (config?.deploymentMode !== "multi-tenant" || typeof config.oidc?.audience !== "string") {
    throw new Error(`${options.url} is not a multi-tenant Host with an OIDC audience`)
  }
  const minted = await fetchImpl(options.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sub: options.person.subject,
      aud: config.oidc.audience,
      organization_id: options.logtoOrg,
      client_id: "native-headless-cloud",
      scope: "openid",
    }),
  })
  const token = ((await bodyOf(minted)) as { access_token?: string } | null)?.access_token
  if (minted.status !== 200 || typeof token !== "string") {
    throw new Error(
      `the token fixture minted nothing for ${options.person.subject} (${minted.status})`
    )
  }
  const keys = await newDeviceKeys()
  const deviceId = randomUUID()
  const registered = await registerDevice({
    baseUrl: options.url,
    tenantId: options.logtoOrg,
    bearer: token,
    deviceId,
    displayName: `load-${options.person.subject}`,
    keys,
    fetchImpl,
  })
  if (registered.status !== 200) {
    throw new Error(
      `registering ${options.person.subject}'s device → ${registered.status}: ${brief(registered.body)}`
    )
  }
  return signedInSession(options.url, options.logtoOrg, deviceId, keys, fetchImpl)
}

export interface HostStateScope {
  accountId: string
  runtimeTargetId: string
}

export interface HostStateHandle {
  scope: HostStateScope
  status: { hostId: string; hostGeneration: number }
}

export async function hostStateOf(
  session: DeviceSession,
  options: RpcOptions & { expectAccount?: string } = {}
): Promise<HostStateHandle> {
  const manifest = await rpc(
    session,
    "host_feature_manifest",
    {},
    { ...options, waitOutRateLimit: true }
  )
  const scope = (manifest.body as { hostStateScope?: HostStateScope } | null)?.hostStateScope
  if (manifest.status !== 200 || typeof scope?.accountId !== "string") {
    throw new Error(`host_feature_manifest → ${manifest.status}: ${brief(manifest.body)}`)
  }
  if (options.expectAccount !== undefined && scope.accountId !== options.expectAccount) {
    throw new Error(
      `HostState scope is ${scope.accountId}, not the person's partition ${options.expectAccount}`
    )
  }
  const status = await rpc(session, "host_state_status", scope, {
    ...options,
    waitOutRateLimit: true,
  })
  const body = status.body as { hostId?: string; hostGeneration?: number } | null
  if (status.status !== 200 || typeof body?.hostId !== "string") {
    throw new Error(`host_state_status → ${status.status}: ${brief(status.body)}`)
  }
  return { scope, status: { hostId: body.hostId, hostGeneration: Number(body.hostGeneration) } }
}

/** The longest admin lease a Host issues, s. */
export const LEASE_TTL_SECONDS = 1800
/** A lease is renewed this long before it expires. */
export const LEASE_RENEW_MARGIN_MS = 120_000

/** A lease's expiry in epoch ms, whether the Host wrote seconds or milliseconds. */
export function leaseExpiryMs(expiresAt: number): number {
  return expiresAt < 1e12 ? expiresAt * 1000 : expiresAt
}

/**
 * Answers a consent request from the console side: a service token minted
 * where the Host runs, sent to the loopback internal plane from there.
 */
export function consentResponder(exec: Exec, internalUrl: string) {
  return async (requestId: string): Promise<void> => {
    const token = (await exec(["cognia-server", "issue-service-token"])).trim()
    const output = await exec([
      "curl",
      "-sk",
      "-X",
      "POST",
      `${internalUrl}/internal/_rpc/host_consent_respond`,
      "-H",
      `Authorization: Bearer ${token}`,
      "-H",
      "Content-Type: application/json",
      "-H",
      `Idempotency-Key: ${randomUUID()}`,
      "-d",
      JSON.stringify({ requestId, approve: true }),
      "-w",
      "\n%{http_code}",
    ])
    const status = Number(output.trimEnd().split("\n").pop())
    if (status !== 200) throw new Error(`host_consent_respond ${requestId} → ${status}`)
  }
}

/** One device's admin lease for `host_state_submit`, renewed before it expires. */
export function createLeaseKeeper(options: {
  session: DeviceSession
  respondToConsent: (requestId: string) => Promise<void>
  rpcOptions?: RpcOptions
  now?: () => number
}) {
  const now = options.now ?? Date.now
  let current: { token: string; expiresAtMs: number } | null = null
  let renewing: Promise<string> | null = null
  const issue = async (): Promise<string> => {
    const args = { operations: ["host_state_submit"], ttlSeconds: LEASE_TTL_SECONDS }
    let lease = await rpc(options.session, "host_admin_lease_issue", args, {
      ...options.rpcOptions,
      waitOutRateLimit: true,
    })
    const refusal = JSON.stringify(lease.body ?? "")
    if (lease.status !== 200 && refusal.includes("REMOTE_CONSENT_REQUIRED")) {
      const code = /\(code\s+([A-Za-z0-9]+)\)/.exec(refusal)?.[1]
      if (!code)
        throw new Error(`the consent refusal carries no approval code: ${refusal.slice(0, 200)}`)
      await options.respondToConsent(code)
      lease = await rpc(options.session, "host_admin_lease_issue", args, {
        ...options.rpcOptions,
        waitOutRateLimit: true,
      })
    }
    const body = lease.body as { token?: string; expiresAt?: number } | null
    if (lease.status !== 200 || typeof body?.token !== "string") {
      throw new Error(`host_admin_lease_issue → ${lease.status}: ${brief(lease.body)}`)
    }
    current = {
      token: body.token,
      expiresAtMs:
        typeof body.expiresAt === "number"
          ? leaseExpiryMs(body.expiresAt)
          : now() + LEASE_TTL_SECONDS * 1000,
    }
    return current.token
  }
  return async (): Promise<string> => {
    if (current && current.expiresAtMs - now() > LEASE_RENEW_MARGIN_MS) return current.token
    renewing ??= issue().finally(() => {
      renewing = null
    })
    return renewing
  }
}

export interface EventStreamOptions {
  session: DeviceSession
  url: string
  channels: string[]
  onFrame: (type: string, payload: unknown) => void
  /** The Host could not replay from the last frame; the stream starts over. */
  onResync: () => void
  onReconnect: () => void
  /** A reconnect resumed: ms from the socket closing to the Host confirming the subscription again. */
  onResumed?: (ms: number) => void
  WebSocketImpl?: typeof WebSocket
  fetchImpl?: typeof fetch
}

/**
 * One `/ws/events` stream that answers pings, unpacks `event_batch` frames,
 * skips frames it has seen and reconnects with `since` until closed.
 */
export class EventStream {
  private socket: WebSocket | null = null
  private lastSeq: number | null = null
  private closed = false
  private failures = 0
  /** When the subscribed socket closed, until a new one subscribes. */
  private droppedAt: number | null = null

  private readonly options: EventStreamOptions

  constructor(options: EventStreamOptions) {
    this.options = options
  }

  /** Resolves once the Host confirmed the subscription. */
  async start(): Promise<void> {
    await this.connect()
  }

  close(): void {
    this.closed = true
    this.socket?.close()
  }

  private frame(frame: { type?: unknown; seq?: unknown; payload?: unknown }): void {
    if (typeof frame.seq === "number") {
      if (this.lastSeq !== null && frame.seq <= this.lastSeq) return
      this.lastSeq = frame.seq
    }
    if (typeof frame.type === "string") this.options.onFrame(frame.type, frame.payload)
  }

  private async connect(): Promise<void> {
    const ticket = await socketTicket({
      auth: await this.options.session.auth(),
      channel: "events",
      fetchImpl: this.options.fetchImpl,
    })
    if (!ticket.ticket) throw new Error(`socket ticket → ${ticket.status}: ${brief(ticket.body)}`)
    const since = this.lastSeq === null ? "" : `&since=${this.lastSeq}`
    const WebSocketImpl = this.options.WebSocketImpl ?? WebSocket
    const socket = new WebSocketImpl(
      `${this.options.url.replace(/^http/, "ws")}/ws/events?ticket=${encodeURIComponent(ticket.ticket)}${since}`
    )
    this.socket = socket
    await new Promise<void>((resolve, reject) => {
      let subscribed = false
      socket.addEventListener("open", () => {
        socket.send(
          JSON.stringify({ type: "subscribe", mode: "replace", channels: this.options.channels })
        )
      })
      socket.addEventListener("message", (event) => {
        let message: Record<string, unknown>
        try {
          message = JSON.parse(String(event.data))
        } catch {
          return
        }
        switch (message.type) {
          case "ping":
            socket.send(JSON.stringify({ type: "pong" }))
            return
          case "subscribed":
            subscribed = true
            this.failures = 0
            if (this.droppedAt !== null) {
              this.options.onResumed?.(performance.now() - this.droppedAt)
              this.droppedAt = null
            }
            resolve()
            return
          case "subscribe_error":
            reject(new Error(`the Host refused the subscription: ${brief(message)}`))
            return
          case "resync_required":
            this.lastSeq = null
            this.options.onResync()
            return
          case "event_batch":
            for (const frame of Array.isArray(message.frames) ? message.frames : [])
              this.frame(frame)
            return
          default:
            this.frame(message)
        }
      })
      socket.addEventListener("close", () => {
        // One that never subscribed is the caller's to retry.
        if (!subscribed) {
          reject(new Error("the event socket closed before it subscribed"))
          return
        }
        if (this.closed) return
        this.droppedAt = performance.now()
        this.options.onReconnect()
        this.retry()
      })
    })
  }

  private retry(): void {
    this.failures += 1
    const backoff = Math.min(5000, 250 * 2 ** Math.min(this.failures, 5))
    setTimeout(() => {
      if (this.closed) return
      this.connect().catch(() => this.retry())
    }, backoff)
  }
}

export interface LoadDevice {
  sender: Sender
  session: DeviceSession
  state: HostStateHandle
  /** Owner mode: the device's admin lease. */
  lease?: () => Promise<string>
  /** Per-sender conversations: the one the sender talks in. */
  conversation?: string
  clientId: string
  clientSeq: number
}

export interface HostTransportOptions {
  scenario: Scenario & { workload: HostChatTurnWorkload }
  devices: LoadDevice[]
  clock: SchedulerClock
  runId: string
  fetchImpl?: typeof fetch
}

/** The prompt a turn sends: `promptBytes` of plain text, numbered so no two are alike. */
export function promptOf(arrivalIndex: number, promptBytes: number): string {
  const head = `Load turn ${arrivalIndex}. Reply with one short sentence about the number ${arrivalIndex}.`
  if (head.length >= promptBytes) return head.slice(0, promptBytes)
  const filler = " The quick brown fox jumps over the lazy dog."
  return (head + filler.repeat(Math.ceil((promptBytes - head.length) / filler.length))).slice(
    0,
    promptBytes
  )
}

const REFUSED_OUTCOME = {
  "rate-limited": "rejected-rate-limit",
  "quota-exceeded": "rejected-quota",
  capacity: "rejected-capacity",
} as const satisfies Record<RefusalReason, Outcome>

export class HostTransport implements CapacityTransport {
  readonly tally = new Tally()
  readonly tracker: TurnTracker
  private reconnects = 0
  private resyncs = 0
  private readonly resumes: number[] = []
  private readonly streams: EventStream[] = []
  /** Which partition (audience) each conversation the run sent to belongs to. */
  private readonly channelAccounts = new Map<string, string>()

  private readonly options: HostTransportOptions

  constructor(options: HostTransportOptions) {
    this.options = options
    this.tracker = new TurnTracker({
      now: () => options.clock.now(),
      onEnd: (turn) => {
        if (turn.end) this.tally.ended(turn.end)
      },
    })
  }

  private rpcOptions(): RpcOptions {
    return { fetchImpl: this.options.fetchImpl, onRefusal: (reason) => this.tally.refused(reason) }
  }

  /** Watch each audience's events: the owner's once, each person's own. */
  async openStreams(url: string, WebSocketImpl?: typeof WebSocket): Promise<void> {
    const audiences = new Map<string, LoadDevice>()
    for (const device of this.options.devices) {
      if (!audiences.has(device.state.scope.accountId))
        audiences.set(device.state.scope.accountId, device)
    }
    for (const device of audiences.values()) {
      const stream = new EventStream({
        session: device.session,
        url,
        channels: ["host-state://action", "agent://message", "transcript://live"],
        WebSocketImpl,
        fetchImpl: this.options.fetchImpl,
        onFrame: (type, payload) => {
          if (type === "host-state://action") this.tracker.applyHostState(payload)
          else if (type === "agent://message") this.tracker.applyAgentMessage(payload)
          else if (type === "transcript://live") this.tracker.applyTranscriptLive(payload)
        },
        onReconnect: () => {
          this.reconnects += 1
        },
        onResumed: (ms) => {
          this.resumes.push(ms)
        },
        onResync: () => {
          this.resyncs += 1
          void this.readBack(device.state.scope.accountId)
        },
      })
      await stream.start()
      this.streams.push(stream)
    }
  }

  /** After a resync, read the open sends of one audience back from their snapshots. */
  private async readBack(accountId: string): Promise<void> {
    const device = this.options.devices.find((item) => item.state.scope.accountId === accountId)
    if (!device) return
    const channels = new Set(
      this.tracker
        .pending()
        .filter((turn) => this.channelAccounts.get(turn.channel) === accountId)
        .map((turn) => turn.channel)
    )
    for (const channel of channels) {
      const snapshot = await rpc(
        device.session,
        "host_state_snapshot",
        { ...device.state.scope, channel },
        this.rpcOptions()
      ).catch(() => null)
      const state = (snapshot?.body as { state?: unknown } | null)?.state
      if (snapshot?.status === 200 && state) this.tracker.applySnapshot(channel, state)
    }
  }

  close(): void {
    for (const stream of this.streams) stream.close()
  }

  openTurns(): number {
    return this.tracker.pending().length
  }

  settlement(): Settlement {
    return {
      duplicateSettles: this.tracker.stats.duplicateSettles,
      lostAfterAdmission: this.tracker.open().length,
      lateSettles: this.tracker.stats.lateSettles,
      eventStreamReconnects: this.reconnects,
      resyncs: this.resyncs,
      unansweredSends: this.tally.unanswered(),
      unansweredEnded: this.tracker.stats.answerLostEnded,
      resumeMs: [...this.resumes],
    }
  }

  async send(sender: Sender, arrival: PlannedArrival, sentAtMs: number): Promise<SentTurn> {
    const { scenario, clock } = this.options
    const workload = scenario.workload
    const device = this.options.devices[sender.index]
    const sendLagMs = Math.max(0, sentAtMs - arrival.atMs)
    const failed = (
      outcome: Observation["outcome"],
      status: number | null,
      extra: Partial<SentTurn> = {}
    ): SentTurn => ({
      observation: { outcome, status, admitted: false, sendLagMs, interTextMs: [] },
      ...extra,
    })
    const sessionId = device.conversation ?? `load-${this.options.runId}-${arrival.index}`
    const actions = []
    let createId: string | undefined
    if (!device.conversation) {
      device.clientSeq += 1
      const create = hostStateAction(
        device.state.scope,
        device.state.status,
        sessionId,
        device.clientSeq,
        { kind: "session.create", title: `Load ${arrival.index}`, seed: workload.model },
        undefined,
        device.clientId
      )
      createId = create.actionId
      actions.push(create)
    }
    device.clientSeq += 1
    const messageId = randomUUID()
    const enqueue = hostStateAction(
      device.state.scope,
      device.state.status,
      sessionId,
      device.clientSeq,
      {
        kind: "message.enqueue",
        messageId,
        text: promptOf(arrival.index, workload.promptBytes),
        attachments: [],
      },
      undefined,
      device.clientId
    )
    actions.push(enqueue)
    const channel = sessionStateChannel(device.state.scope.runtimeTargetId, sessionId)
    this.channelAccounts.set(channel, device.state.scope.accountId)
    const { turn, ended } = this.tracker.track({
      actionId: enqueue.actionId,
      messageId,
      sessionId,
      channel,
    })
    let adminLease: string | undefined
    try {
      adminLease = device.lease ? await device.lease() : undefined
    } catch {
      // Nothing reached the Host.
      this.tracker.untrack(enqueue.actionId)
      return failed("transport-error", null)
    }
    let answer: RpcAnswer
    try {
      answer = await rpc(
        device.session,
        "host_state_submit",
        { ...device.state.scope, ...(adminLease ? { adminLease } : {}), actions },
        this.rpcOptions()
      )
    } catch {
      // The connection broke: the Host may have taken the send. Its turn,
      // if any, still counts toward the cross-check.
      this.tracker.answerLost(enqueue.actionId)
      this.tally.answerLost(() => turn.confirmed || turn.end !== undefined)
      return failed("transport-error", null)
    }
    const answeredMs = clock.now() - sentAtMs
    const verdict = classifySubmit(answer.status, answer.headers, answer.body, {
      enqueue: enqueue.actionId,
      ...(createId ? { create: createId } : {}),
    })
    if (verdict.kind === "refused") {
      this.tracker.untrack(enqueue.actionId)
      return failed(REFUSED_OUTCOME[verdict.reason], verdict.status, {
        refusal: {
          reason: verdict.reason,
          retryAfter: verdict.retryAfter,
          latencyMs: answeredMs,
        },
      })
    }
    if (verdict.kind === "failed") {
      this.tracker.untrack(enqueue.actionId)
      return failed(verdict.outcome, verdict.status, {
        ...(verdict.status !== 200 ? { unexpectedStatus: verdict.status } : {}),
      })
    }
    const remaining = sentAtMs + scenario.requestTimeoutMs - clock.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = await Promise.race([
      ended.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), Math.max(0, remaining))
      }),
    ])
    clearTimeout(timer)
    const base = { status: 200, admitted: true, sendLagMs, admissionMs: answeredMs }
    if (timedOut || !turn.end) {
      this.tracker.timeOut(enqueue.actionId)
      return { observation: { ...base, outcome: "timeout", interTextMs: [] } }
    }
    const since = (atMs: number | undefined) => (atMs === undefined ? undefined : atMs - sentAtMs)
    return {
      observation: {
        ...base,
        outcome: turn.end === "completed" ? "completed" : "stream-error",
        ...(turn.startedAtMs !== undefined ? { firstByteMs: since(turn.startedAtMs) } : {}),
        ...(turn.textAtMs.length ? { firstTextMs: since(turn.textAtMs[0]) } : {}),
        interTextMs: interTextGaps(turn.textAtMs),
        ...(turn.endedAtMs !== undefined ? { completionMs: since(turn.endedAtMs) } : {}),
      },
    }
  }
}

/** Creates each per-sender conversation before the run, so the run times only messages. */
export async function createConversations(
  devices: LoadDevice[],
  runId: string,
  workload: HostChatTurnWorkload,
  fetchImpl?: typeof fetch
): Promise<void> {
  for (const device of devices) {
    const sessionId = `load-${runId}-${device.sender.name}`
    device.clientSeq += 1
    const create = hostStateAction(
      device.state.scope,
      device.state.status,
      sessionId,
      device.clientSeq,
      { kind: "session.create", title: `Load ${device.sender.name}`, seed: workload.model },
      undefined,
      device.clientId
    )
    const adminLease = device.lease ? await device.lease() : undefined
    const answer = await rpc(
      device.session,
      "host_state_submit",
      { ...device.state.scope, ...(adminLease ? { adminLease } : {}), actions: [create] },
      { fetchImpl, waitOutRateLimit: true }
    )
    const receipt = (
      answer.body as { results?: Array<{ actionId: string; outcome: string }> } | null
    )?.results?.find((item) => item.actionId === create.actionId)
    if (answer.status !== 200 || receipt?.outcome !== "applied") {
      throw new Error(
        `creating ${device.sender.name}'s conversation → ${answer.status}: ${brief(answer.body)}`
      )
    }
    device.conversation = sessionId
  }
}
