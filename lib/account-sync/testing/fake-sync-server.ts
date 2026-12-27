/**
 * An in-memory sync server for client tests (not shipped). It answers the
 * protocol §5.6 API for one space and enforces the same rules as
 * `cognia-services/services/sync-server` through `@cognia/sync-protocol`: `validateAppend`,
 * complete envelope sets, atomic recovery batches, device proofs, revoked
 * devices refused first, and the commit-then-reveal request state machine.
 *
 * It is honest. Tests play a malicious server by wrapping `fetch` and
 * rewriting answers.
 */

import {
  DEVICE_PROOF_HEADER,
  DeviceProofError,
  EnvelopeError,
  MAX_PENDING_REQUESTS,
  RECOVERY_SIGNER,
  REQUEST_TTL_MS,
  RegistryError,
  SERVER_TIME_HEADER,
  bodyDigest,
  checkEnvelopeSet,
  checkSealedNames,
  ecdsaVerify,
  enrollRequestSigningBytes,
  importEcdsaPublicKey,
  parseOp,
  verifyOpSignature,
  MAX_OPS_PER_PUSH,
  type Op,
  expectedRecipients,
  fromBase64Url,
  matchesSasCommit,
  canonicalJsonBytes,
  labelled,
  newRequestId,
  parseDeviceProof,
  transcriptHash,
  utf8,
  validateAppend,
  verifyDeviceProof,
  type DevicePlatform,
  type EpochEnvelope,
  type RegistryState,
  type SealedName,
  type SignedEntry,
} from "@cognia/sync-protocol"

import type { SnapshotManifest } from "../sync-api"

type State =
  | "pending"
  | "nonce_set"
  | "revealed"
  | "approved"
  | "denied"
  | "mismatch"
  | "cancelled"
  | "expired"
const OPEN: readonly State[] = ["pending", "nonce_set", "revealed"]

interface FakeRequest {
  requestId: string
  deviceId: string
  platform: DevicePlatform
  signPub: string
  encPub: string
  commit: string
  names: SealedName[]
  state: State
  createdAt: number
  expiresAt: number
  approverDeviceId: string | null
  nonceA: string | null
  nonceR: string | null
  entrySeq: number | null
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>
  ) {
    super(code)
  }
}

/** One stored push (protocol §7.3). */
export interface FakeOpBatch {
  firstSeq: number
  lastSeq: number
  deviceId: string
  ops: Op[]
}

/** A committed snapshot (protocol §8). Tests may alter one to play a damaged store. */
export interface FakeSnapshot {
  manifest: SnapshotManifest
  chunks: Uint8Array[]
}

export interface FakeSyncServerOptions {
  spaceId: string
  now?: () => number
  /** Ops after the newest snapshot that make another one due; never by default. */
  snapshotTailOps?: number
  /** A service from before snapshots: it does not know their routes. */
  withoutSnapshots?: boolean
  /**
   * Accept a request whose names are not sealed to exactly the active
   * devices, as a malicious server would forward a request built against a
   * list it forged.
   */
  skipNameCheck?: boolean
}

export interface FakeSyncServer {
  fetch: typeof fetch
  readonly entries: SignedEntry[]
  readonly envelopes: Map<string, EpochEnvelope>
  readonly requests: Map<string, FakeRequest>
  state(): RegistryState | null
  /** Calls answered so far, as `METHOD path`. */
  readonly calls: string[]
  /** The op log, in order. Tests may append to play a malicious server. */
  readonly batches: FakeOpBatch[]
  /** Committed snapshots, newest first: two at most, and the log starts after the older. */
  readonly snapshots: FakeSnapshot[]
  /** Socket tickets issued, by ticket. */
  readonly tickets: Map<string, string>
  /** Resolves the next time ops are stored. */
  nextPush(): Promise<void>
}

export function createFakeSyncServer(options: FakeSyncServerOptions): FakeSyncServer {
  const now = options.now ?? Date.now
  const spaceId = options.spaceId
  const entries: SignedEntry[] = []
  const envelopes = new Map<string, EpochEnvelope>()
  const requests = new Map<string, FakeRequest>()
  const calls: string[] = []
  const batches: FakeOpBatch[] = []
  const snapshots: FakeSnapshot[] = []
  let upload: { id: string; deviceId: string; chunks: Uint8Array[] } | null = null
  let snapshotCount = 0
  const deviceSeqs = new Map<string, number>()
  const tickets = new Map<string, string>()
  let pushWaiters: (() => void)[] = []
  let state: RegistryState | null = null

  function lastServerSeq(): number {
    return batches.at(-1)?.lastSeq ?? floor()
  }
  /** Ops at or below this are only in snapshots. */
  function floor(): number {
    return snapshots[1]?.manifest.upToSeq ?? 0
  }
  function snapshotDue(): boolean {
    const covered = snapshots[0]?.manifest.upToSeq ?? 0
    return lastServerSeq() - covered >= (options.snapshotTailOps ?? Infinity)
  }
  function expire(): void {
    for (const request of requests.values()) {
      if (OPEN.includes(request.state) && request.expiresAt <= now()) request.state = "expired"
    }
  }

  function ready(): RegistryState {
    if (!state) throw new Refusal(409, "space_empty")
    return state
  }

  async function proven(
    request: Request,
    body: string | Uint8Array,
    signPubFor: (id: string) => string | null
  ): Promise<string> {
    let parsed
    try {
      parsed = parseDeviceProof(request.headers.get(DEVICE_PROOF_HEADER))
    } catch (error) {
      if (error instanceof DeviceProofError) throw new Refusal(401, error.code)
      throw error
    }
    const signPub = signPubFor(parsed.payload.deviceId)
    if (!signPub) throw new Refusal(401, "device_unknown")
    const url = new URL(request.url)
    try {
      await verifyDeviceProof(parsed, signPub, {
        spaceId,
        method: request.method,
        path: url.pathname + url.search,
        bodySha256: await bodyDigest(typeof body === "string" ? utf8(body) : body),
        now: now(),
      })
    } catch (error) {
      if (error instanceof DeviceProofError) throw new Refusal(401, error.code)
      throw error
    }
    return parsed.payload.deviceId
  }

  async function active(request: Request, body: string | Uint8Array): Promise<string> {
    const current = ready()
    const deviceId = await proven(request, body, (id) => current.devices[id]?.signPub ?? null)
    if (current.devices[deviceId]!.status === "revoked") throw new Refusal(403, "device_revoked")
    return deviceId
  }

  function requestOf(id: string): FakeRequest {
    expire()
    const found = requests.get(id)
    if (!found) throw new Refusal(404, "request_unknown")
    return found
  }

  function inState(request: FakeRequest, ...states: State[]): void {
    if (request.state === "expired") throw new Refusal(410, "request_expired")
    if (!states.includes(request.state)) throw new Refusal(409, "request_state")
  }

  async function append(
    before: RegistryState | null,
    elements: unknown[]
  ): Promise<{ next: RegistryState; signed: SignedEntry[] }> {
    let next = before
    const signed: SignedEntry[] = []
    for (const element of elements) {
      try {
        const result = await validateAppend(next, element, spaceId)
        next = result.state
        signed.push(result.signed)
      } catch (error) {
        if (error instanceof RegistryError) {
          throw new Refusal(
            error.code === "bad_link" ? 409 : 400,
            error.code === "bad_link" ? "head_moved" : "invalid_entry"
          )
        }
        throw error
      }
    }
    if (next!.pendingRecoveryRotate !== null) throw new Refusal(400, "invalid_entry")
    return { next: next!, signed }
  }

  function envelopeSet(
    values: unknown,
    epoch: number,
    recipients: { recipient: string; encPub: string }[]
  ): EpochEnvelope[] {
    try {
      if (!Array.isArray(values)) throw new EnvelopeError("envelopes must be an array")
      return checkEnvelopeSet(values, epoch, recipients)
    } catch (error) {
      if (error instanceof EnvelopeError) throw new Refusal(400, "envelopes_incomplete")
      throw error
    }
  }

  async function route(request: Request): Promise<unknown> {
    const url = new URL(request.url)
    const path = url.pathname
    const method = request.method
    const chunkMatch = /^\/snapshots\/(snp_[0-9A-Z]{26})\/chunks\/(\d+)$/.exec(path)
    if (method === "PUT" && chunkMatch) {
      const bytes = new Uint8Array(await request.arrayBuffer())
      const deviceId = await active(request, bytes)
      if (upload?.id !== chunkMatch[1] || upload.deviceId !== deviceId)
        throw new Refusal(404, "snapshot_unknown")
      upload.chunks[Number(chunkMatch[2])] = bytes
      return { ok: true }
    }
    const body = method === "GET" ? "" : await request.text()
    const json = () => JSON.parse(body) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!request.headers.get("authorization")?.startsWith("Bearer "))
      throw new Refusal(401, "unauthorized")
    const requestMatch = /^\/enroll\/requests\/(req_[0-9A-Z]{26})(\/(nonce|reveal|deny))?$/.exec(
      path
    )

    if (method === "GET" && path === "/space") {
      return state
        ? {
            state: "ready",
            genesisHash: state.genesisHash,
            head: state.head,
            epoch: state.epoch,
          }
        : { state: "empty" }
    }
    if (method === "GET" && path === "/registry") {
      const after = Number(url.searchParams.get("after") ?? "-1")
      return { entries: entries.slice(after + 1), head: state?.head ?? null, more: false }
    }
    if (method === "POST" && path === "/space/genesis") {
      if (state) throw new Refusal(409, "space_exists")
      const { entry, envelopes: values } = json()
      const { next, signed } = await append(null, [entry])
      const list = envelopeSet(values, 1, expectedRecipients(next))
      entries.push(...signed)
      for (const envelope of list) envelopes.set(envelope.recipient, envelope)
      state = next
      return { head: next.head, epoch: next.epoch }
    }
    if (method === "POST" && path === "/registry") {
      const current = ready()
      const parsed = json()
      const first = parsed.entries?.[0]?.entry
      const joining = first?.type === "add-device" && first.via === "recovery" ? first.device : null
      const deviceId = await proven(
        request,
        body,
        (id) => current.devices[id]?.signPub ?? (joining?.deviceId === id ? joining.signPub : null)
      )
      if (current.devices[deviceId]?.status === "revoked") throw new Refusal(403, "device_revoked")
      if (!Array.isArray(parsed.entries) || parsed.entries.length < 1 || parsed.entries.length > 2)
        throw new Refusal(400, "bad_request")
      const { next, signed } = await append(current, parsed.entries)
      const head = signed[0]!
      if (
        signed.length === 2 &&
        !(head.entry.type === "add-device" && head.entry.via === "recovery")
      )
        throw new Refusal(400, "invalid_entry")
      const signers = head.sigs
        .map((sig) => sig.signer)
        .filter((signer) => signer !== RECOVERY_SIGNER)
      if (!signers.includes(deviceId)) throw new Refusal(403, "bad_proof")
      const approval =
        head.entry.type === "add-device" && head.entry.via === "approval" ? head.entry : null
      if (approval) {
        const pending = requestOf(approval.requestId)
        inState(pending, "revealed")
        if (pending.approverDeviceId !== deviceId) throw new Refusal(409, "request_state")
        const expected = await transcriptHash({
          spaceId,
          genesisHash: current.genesisHash,
          requestId: pending.requestId,
          deviceId: pending.deviceId,
          platform: pending.platform,
          signPub: pending.signPub,
          encPub: pending.encPub,
          commit: pending.commit,
          approverDeviceId: deviceId,
        })
        if (
          approval.device.deviceId !== pending.deviceId ||
          approval.device.signPub !== pending.signPub ||
          approval.transcriptHash !== expected
        ) {
          throw new Refusal(400, "invalid_entry")
        }
      }
      const list =
        next.epoch > current.epoch
          ? envelopeSet(parsed.envelopes, next.epoch, expectedRecipients(next))
          : envelopeSet(parsed.envelopes, next.epoch, [
              { recipient: approval!.device.deviceId, encPub: approval!.device.encPub },
            ])
      entries.push(...signed)
      if (next.epoch > current.epoch) envelopes.clear()
      for (const envelope of list) envelopes.set(envelope.recipient, envelope)
      if (approval) {
        const pending = requests.get(approval.requestId)!
        pending.state = "approved"
        pending.entrySeq = head.entry.seq
      }
      state = next
      return { head: next.head, epoch: next.epoch }
    }
    if (method === "GET" && path === "/envelopes/recovery") {
      ready()
      return { envelope: envelopes.get(RECOVERY_SIGNER) }
    }
    if (method === "GET" && path === "/envelopes/self") {
      const deviceId = await active(request, body)
      const envelope = envelopes.get(deviceId)
      if (!envelope) throw new Refusal(404, "envelopes_incomplete")
      return { envelope }
    }
    if (method === "POST" && path === "/enroll/requests") {
      const current = ready()
      expire()
      if (
        [...requests.values()].filter((r) => OPEN.includes(r.state)).length >= MAX_PENDING_REQUESTS
      ) {
        throw new Refusal(429, "too_many_requests")
      }
      const parsed = json()
      const { pop, ...rest } = parsed
      if (current.devices[parsed.deviceId] || current.usedKeys.includes(parsed.signPub))
        throw new Refusal(400, "bad_request")
      try {
        if (!options.skipNameCheck) checkSealedNames(parsed.names, current)
      } catch {
        throw new Refusal(400, "bad_request")
      }
      if (
        !(await ecdsaVerify(
          fromBase64Url(parsed.signPub),
          fromBase64Url(pop),
          enrollRequestSigningBytes(rest)
        ))
      ) {
        throw new Refusal(401, "bad_proof")
      }
      const created: FakeRequest = {
        requestId: newRequestId(),
        deviceId: parsed.deviceId,
        platform: parsed.platform,
        signPub: parsed.signPub,
        encPub: parsed.encPub,
        commit: parsed.commit,
        names: parsed.names,
        state: "pending",
        createdAt: now(),
        expiresAt: now() + REQUEST_TTL_MS,
        approverDeviceId: null,
        nonceA: null,
        nonceR: null,
        entrySeq: null,
      }
      requests.set(created.requestId, created)
      return { requestId: created.requestId, expiresAt: created.expiresAt }
    }
    if (method === "GET" && path === "/enroll/requests") {
      const viewer = await active(request, body)
      expire()
      return {
        requests: [...requests.values()].map((r) => ({
          requestId: r.requestId,
          deviceId: r.deviceId,
          platform: r.platform,
          signPub: r.signPub,
          encPub: r.encPub,
          commit: r.commit,
          name: r.names.find((name) => name.recipient === viewer) ?? null,
          state: r.state,
          open: OPEN.includes(r.state),
          createdAt: r.createdAt,
          expiresAt: r.expiresAt,
          approverDeviceId: r.approverDeviceId,
          nonceR:
            r.approverDeviceId === viewer && (r.state === "revealed" || r.state === "approved")
              ? r.nonceR
              : null,
          entrySeq: r.entrySeq,
        })),
      }
    }
    if (requestMatch) {
      const pending = requestOf(requestMatch[1]!)
      const action = requestMatch[3]
      const own = () =>
        proven(request, body, (id) => (id === pending.deviceId ? pending.signPub : null))
      if (method === "GET" && !action) {
        await own()
        return {
          requestId: pending.requestId,
          state: pending.state,
          expiresAt: pending.expiresAt,
          approverDeviceId: pending.approverDeviceId,
          nonceA: ["nonce_set", "revealed", "approved"].includes(pending.state)
            ? pending.nonceA
            : null,
          entrySeq: pending.entrySeq,
        }
      }
      if (method === "DELETE" && !action) {
        await own()
        inState(pending, ...OPEN)
        pending.state = "cancelled"
        return { state: "cancelled" }
      }
      if (method === "POST" && action === "reveal") {
        await own()
        inState(pending, "nonce_set")
        const nonceR = json().nonceR as string
        if (!(await matchesSasCommit(fromBase64Url(nonceR), pending.commit)))
          throw new Refusal(400, "bad_request")
        pending.state = "revealed"
        pending.nonceR = nonceR
        return { state: "revealed" }
      }
      if (method === "POST" && action === "nonce") {
        const deviceId = await active(request, body)
        inState(pending, "pending")
        pending.state = "nonce_set"
        pending.approverDeviceId = deviceId
        pending.nonceA = json().nonceA
        return { state: "nonce_set" }
      }
      if (method === "POST" && action === "deny") {
        const deviceId = await active(request, body)
        const reason = json().reason as "denied" | "mismatch"
        if (reason === "mismatch") inState(pending, "revealed")
        else inState(pending, ...OPEN)
        if (pending.state !== "pending" && pending.approverDeviceId !== deviceId)
          throw new Refusal(409, "request_state")
        pending.state = reason
        return { state: reason }
      }
    }
    if (method === "POST" && path === "/ops") {
      const current = ready()
      const deviceId = await active(request, body)
      const raw = json().ops
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OPS_PER_PUSH)
        throw new Refusal(400, "bad_request")
      let ops: Op[]
      try {
        ops = raw.map(parseOp)
      } catch {
        throw new Refusal(400, "bad_request")
      }
      const last = deviceSeqs.get(deviceId) ?? 0
      for (let i = 0; i < ops.length; i++) {
        if (ops[i]!.deviceId !== deviceId) throw new Refusal(400, "bad_request")
        if (i > 0 && ops[i]!.deviceSeq !== ops[i - 1]!.deviceSeq + 1)
          throw new Refusal(400, "bad_request")
      }
      const fresh = ops.filter((op) => op.deviceSeq > last)
      if (fresh.length === 0) return { deviceSeq: last, firstSeq: null, lastSeq: null }
      if (fresh[0]!.deviceSeq !== last + 1)
        throw new Refusal(409, "seq_gap", { expected: last + 1 })
      if (fresh.some((op) => op.epoch !== current.epoch))
        throw new Refusal(409, "epoch_stale", { epoch: current.epoch })
      const key = await importEcdsaPublicKey(fromBase64Url(current.devices[deviceId]!.signPub))
      for (const op of fresh)
        if (!(await verifyOpSignature(key, spaceId, op))) throw new Refusal(400, "bad_request")
      const firstSeq = lastServerSeq() + 1
      const batch = { firstSeq, lastSeq: firstSeq + fresh.length - 1, deviceId, ops: fresh }
      batches.push(batch)
      deviceSeqs.set(deviceId, fresh.at(-1)!.deviceSeq)
      const waiting = pushWaiters
      pushWaiters = []
      for (const wake of waiting) wake()
      return { deviceSeq: fresh.at(-1)!.deviceSeq, firstSeq, lastSeq: batch.lastSeq }
    }
    if (method === "GET" && path === "/ops") {
      await active(request, body)
      const after = Number(url.searchParams.get("after") ?? "0")
      const wait = Number(url.searchParams.get("wait") ?? "0")
      if (after < floor()) throw new Refusal(410, "snapshot_required")
      if (wait > 0 && lastServerSeq() <= after) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait * 1000)
          // A waiting pull must not keep a test process alive after its engine stopped.
          ;(timer as { unref?: () => void }).unref?.()
          const answer = () => {
            clearTimeout(timer)
            resolve()
          }
          pushWaiters.push(answer)
          request.signal.addEventListener("abort", answer, { once: true })
        })
        // What a real fetch does with an answer nobody waits for any more.
        if (request.signal.aborted) throw request.signal.reason
      }
      return {
        batches: batches.filter((batch) => batch.lastSeq > after),
        more: false,
        lastSeq: lastServerSeq(),
        registryHead: state?.head ?? null,
        ...(snapshotDue() && !upload ? { snapshotDue: true } : {}),
      }
    }
    if (options.withoutSnapshots && path.startsWith("/snapshots"))
      throw new Refusal(404, "not_found")
    if (method === "GET" && path === "/snapshots") {
      await active(request, body)
      return { snapshots: snapshots.map(({ manifest }) => manifest) }
    }
    if (method === "POST" && path === "/snapshots") {
      const deviceId = await active(request, body)
      if (upload && upload.deviceId !== deviceId) throw new Refusal(409, "snapshot_busy")
      if (!snapshotDue()) throw new Refusal(409, "snapshot_not_due")
      const id = `snp_${String(++snapshotCount).padStart(26, "0")}`
      upload = { id, deviceId, chunks: [] }
      return { snapshotId: id, expiresAt: now() + 600_000 }
    }
    if (method === "GET" && chunkMatch) {
      await active(request, body)
      const found = snapshots.find(({ manifest }) => manifest.snapshotId === chunkMatch[1])
      const bytes = found?.chunks[Number(chunkMatch[2])]
      if (!bytes) throw new Refusal(404, "snapshot_unknown")
      return bytes
    }
    if (method === "POST" && path.startsWith("/snapshots/")) {
      const deviceId = await active(request, body)
      if (upload?.id !== path.slice("/snapshots/".length) || upload.deviceId !== deviceId)
        throw new Refusal(404, "snapshot_unknown")
      const manifest = json().manifest as SnapshotManifest
      const { sig, ...unsigned } = manifest
      if (manifest.epoch !== ready().epoch)
        throw new Refusal(409, "epoch_stale", { epoch: ready().epoch })
      const stored = await Promise.all(
        upload.chunks.map(async (bytes) => ({
          size: bytes.length,
          sha256: await bodyDigest(bytes),
        }))
      )
      const signed = await ecdsaVerify(
        fromBase64Url(ready().devices[deviceId]!.signPub),
        fromBase64Url(sig),
        labelled("op-sig", canonicalJsonBytes({ kind: "snapshot-manifest", ...unsigned }))
      )
      if (
        !signed ||
        manifest.snapshotId !== upload.id ||
        manifest.spaceId !== spaceId ||
        manifest.createdBy !== deviceId ||
        manifest.upToSeq < (snapshots[0]?.manifest.upToSeq ?? 0) ||
        manifest.upToSeq > lastServerSeq() ||
        JSON.stringify(manifest.chunks) !== JSON.stringify(stored)
      )
        throw new Refusal(400, "bad_request")
      snapshots.unshift({ manifest, chunks: upload.chunks })
      snapshots.splice(2)
      upload = null
      batches.splice(0, batches.filter((batch) => batch.lastSeq <= floor()).length)
      return { ok: true }
    }
    if (method === "POST" && path === "/socket/ticket") {
      const deviceId = await active(request, body)
      const ticket = `ticket-${tickets.size + 1}`
      tickets.set(ticket, deviceId)
      return { ticket, expiresAt: now() + 60_000 }
    }
    throw new Refusal(404, "not_found")
  }

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    calls.push(`${request.method} ${new URL(request.url).pathname}`)
    const headers = { [SERVER_TIME_HEADER]: String(now()), "content-type": "application/json" }
    try {
      const answer = await route(request)
      return answer instanceof Uint8Array
        ? new Response(answer.slice().buffer, { status: 200, headers })
        : new Response(JSON.stringify(answer), { status: 200, headers })
    } catch (error) {
      if (error instanceof Refusal)
        return new Response(JSON.stringify({ ...error.details, error: error.code }), {
          status: error.status,
          headers,
        })
      throw error
    }
  }) as typeof fetch

  return {
    fetch: fetchImpl,
    entries,
    envelopes,
    requests,
    calls,
    batches,
    snapshots,
    tickets,
    state: () => state,
    nextPush: () => new Promise<void>((resolve) => pushWaiters.push(resolve)),
  }
}
