/**
 * HTTP and WebSocket workspace runtime server.
 *
 * Exposes browser control RPCs, agent supervisor endpoints, live screencast media streaming,
 * and a replayable runtime event journal.
 */

import crypto from "node:crypto"
import http from "node:http"

import { resolveCommand } from "./agent-commands.mjs"
import { authorizeRuntimeOperation } from "./member-partition.mjs"
import { PRIVATE_PROTOCOL_VERSION, protocolEnvelope } from "./protocol.mjs"

const MAX_CONTROL_BODY_BYTES = 4 * 1024 * 1024

/** How long accepted work may still run once the runtime starts to stop. */
const DRAIN_MS = 5_000
/** How long the last answers may take to leave before their connections are cut. */
const FLUSH_MS = 1_000

/**
 * Operations that only end accepted work or read how it ended. They answer
 * while the runtime drains; every other one is refused.
 */
const DRAINING_OPS = new Set([
  "agent.events",
  "agent.status",
  "agent.list",
  "agent.kill",
  "agent.kill-all",
  "browser.cancel",
  "browser.session.close",
  "browser.screencast.ack",
  "browser.screencast.stop",
  "browser.submission.drain",
  "browser.submission.resolve",
])

/** The runtime is stopping: the same request succeeds once its replacement is up. */
const UNAVAILABLE_CODES = new Set([
  "runtime_draining",
  "browser_runtime_shutting_down",
  "agent_supervisor_closing",
])
/** The request was sound, but something it needs is taken or not ready. */
const BUSY_CODES = new Set([
  "agent_already_running",
  "agent_stopped_while_starting",
  "browser_action_in_progress",
  "browser_dialog_pending",
  "browser_download_not_ready",
  "browser_page_quota_exceeded",
  "browser_profile_in_use",
  "browser_session_exists",
  "browser_session_quota_exceeded",
])
/** Our own code names a failure of this runtime, not of the request. */
const INTERNAL_CODES = new Set([
  "agent_start_failed",
  "browser_recording_unavailable",
  "browser_screencast_timeout",
  "browser_snapshot_failed",
  "browser_user_chrome_connect_failed",
])

function refusal(code, message) {
  return Object.assign(new Error(message), { code })
}

/**
 * What a failed operation answers. Every refusal of ours carries a lower-case
 * code; anything else (a Playwright error, a Node `ENOENT` or `ERR_*`) broke
 * inside the runtime and is reported as `runtime_error`.
 */
function failureOf(error) {
  const code =
    typeof error?.code === "string" && /^[a-z][a-z0-9_]*$/.test(error.code) ? error.code : null
  const status =
    code === null || INTERNAL_CODES.has(code)
      ? 500
      : UNAVAILABLE_CODES.has(code)
        ? 503
        : BUSY_CODES.has(code)
          ? 409
          : code === "request_too_large"
            ? 413
            : 400
  return {
    status,
    body: {
      code: code ?? "runtime_error",
      message: error instanceof Error ? error.message : String(error),
      ...(status === 503 ? { retryable: true } : {}),
    },
  }
}

function authorized(request, secret) {
  const value = request.headers.authorization ?? ""
  const expected = `Bearer ${secret}`
  const actualBytes = Buffer.from(value)
  const expectedBytes = Buffer.from(expected)
  return (
    actualBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(actualBytes, expectedBytes)
  )
}

function json(response, status, value) {
  const body = Buffer.from(JSON.stringify(value))
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
  })
  response.end(body)
}

async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_CONTROL_BODY_BYTES) {
      throw refusal("request_too_large", "control request is too large")
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    return null
  }
}

/** The `after` cursor of a poll: a sequence this runtime handed out, or 0. */
function cursorParam(url) {
  const after = Number(url.searchParams.get("after") ?? 0)
  if (!Number.isSafeInteger(after) || after < 0) {
    throw refusal("invalid_cursor", "after must be a non-negative integer")
  }
  return after
}

function waitParam(url) {
  const waitMs = Number(url.searchParams.get("waitMs") ?? 0)
  return Number.isFinite(waitMs) ? Math.max(0, Math.min(MAX_MEDIA_WAIT_MS, waitMs)) : 0
}

const SENSITIVE_EVENT_FIELDS = ["password"]

/**
 * In-memory event ring served by `GET /v1/events?after=N[&sessionId=S]`.
 *
 * A read answers `{events, cursor, gap}`. `cursor` is where the next read goes
 * on from: the newest sequence, even when the newest events belong to another
 * session. `gap` means events this reader never saw are gone, because the ring
 * dropped them or the cursor comes from an earlier runtime. The reader has to
 * read the present state again before it moves its cursor.
 *
 * Events published with `sensitive: true` (local-mode `credential.submitted`)
 * carry a secret for exactly one hand-off to the authenticated host: the
 * secret fields are scrubbed as soon as a reader acknowledges the event by
 * polling with `after >= event.sequence`, or after `sensitiveTtlMs`,
 * whichever comes first. The `sensitive` marker itself is never served.
 */
export class RuntimeEventJournal {
  constructor(maxEvents = 512, { sensitiveTtlMs = 60_000, now = () => Date.now() } = {}) {
    this.maxEvents = maxEvents
    this.sensitiveTtlMs = sensitiveTtlMs
    this.now = now
    this.sequence = 0
    /** The newest sequence the ring has dropped. */
    this.dropped = 0
    this.events = []
    this.sensitive = new Map()
    /** One wake-up per waiting read, with the session it reads for. */
    this.waiters = new Map()
    this.closed = false
  }

  publish(event) {
    const { sensitive, ...rest } = event
    this.sequence += 1
    const entry = { sequence: this.sequence, timestamp: this.now(), ...rest }
    this.events.push(entry)
    if (sensitive === true) this.sensitive.set(entry.sequence, entry)
    if (this.events.length > this.maxEvents) {
      for (const dropped of this.events.splice(0, this.events.length - this.maxEvents)) {
        this.dropped = dropped.sequence
        this.scrub(dropped)
      }
    }
    for (const [wake, sessionId] of [...this.waiters]) {
      if (sessionId === null || sessionId === entry.sessionId) wake()
    }
  }

  close() {
    this.closed = true
    for (const wake of [...this.waiters.keys()]) wake()
  }

  scrub(entry) {
    if (!this.sensitive.delete(entry.sequence)) return
    for (const field of SENSITIVE_EVENT_FIELDS) delete entry[field]
    entry.scrubbed = true
  }

  after(sequence, sessionId = null) {
    const at = this.now()
    const mine = (entry) => sessionId === null || entry.sessionId === sessionId
    for (const entry of [...this.sensitive.values()]) {
      if (
        (entry.sequence <= sequence && mine(entry)) ||
        at - entry.timestamp >= this.sensitiveTtlMs
      ) {
        this.scrub(entry)
      }
    }
    return {
      events: this.events.filter((entry) => entry.sequence > sequence && mine(entry)),
      cursor: this.sequence,
      gap: sequence < this.dropped || sequence > this.sequence,
    }
  }

  async waitAfter(sequence, waitMs, { signal, sessionId = null } = {}) {
    const ready = this.after(sequence, sessionId)
    if (ready.events.length > 0 || ready.gap || waitMs <= 0 || signal?.aborted || this.closed) {
      return ready
    }
    await new Promise((resolve) => {
      let timer = null
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", done)
        this.waiters.delete(done)
        resolve()
      }
      this.waiters.set(done, sessionId)
      timer = setTimeout(done, waitMs)
      signal?.addEventListener("abort", done, { once: true })
    })
    return this.after(sequence, sessionId)
  }
}

function browserAuditMetadata(type, payload = {}) {
  const metadata = {}
  if (typeof payload.sessionId === "string") metadata.sessionId = payload.sessionId
  if (type === "browser.session.create") {
    metadata.sessionId = typeof payload.id === "string" ? payload.id : undefined
    metadata.hasProxy = Boolean(payload.proxy)
    metadata.persistentProfile = typeof payload.profileId === "string"
    metadata.grantedDomains = Array.isArray(payload.grants)
      ? payload.grants.filter((domain) => typeof domain === "string")
      : []
    // Local-mode shape only; never host paths or the DevTools endpoint.
    if (payload.kind === "local" || payload.kind === "user-chrome") metadata.kind = payload.kind
    if (typeof payload.headless === "boolean") metadata.headless = payload.headless
    if (Array.isArray(payload.extensionPaths))
      metadata.extensionCount = payload.extensionPaths.length
    if (typeof payload.allowFileUrls === "boolean") metadata.allowFileUrls = payload.allowFileUrls
  } else if (type === "browser.submission.configure" && typeof payload.mode === "string") {
    metadata.submissionMode = payload.mode
  } else if (type === "browser.submission.resolve" && typeof payload.decision === "string") {
    metadata.submissionDecision = payload.decision
  } else if (type === "browser.navigate" && typeof payload.url === "string") {
    try {
      metadata.navigationDomain = new URL(payload.url).hostname
    } catch {
      metadata.navigationDomain = "invalid"
    }
  } else if (
    (type === "browser.act" || type === "browser.act-at") &&
    typeof payload.action === "string"
  ) {
    metadata.action = payload.action
  } else if (type === "browser.files.set" || type === "browser.filechooser.set") {
    metadata.fileCount = Array.isArray(payload.paths) ? payload.paths.length : 0
  } else if (type === "browser.cookies.set") {
    // Never the cookie names, values or domains — only how many were sent.
    metadata.cookieCount = Array.isArray(payload.cookies) ? payload.cookies.length : 0
  } else if (type === "browser.cookies.list" || type === "browser.cookies.clear") {
    metadata.scoped = typeof payload.domain === "string" && payload.domain.length > 0
  } else if (type === "browser.credential.fill") {
    // Never the username or password.
    metadata.pageScoped = typeof payload.pageId === "string"
  } else if (
    type === "browser.storage.get" ||
    type === "browser.storage.set" ||
    type === "browser.storage.clear"
  ) {
    // Never the key or value.
    metadata.area = payload.area === "session" ? "session" : "local"
  } else if (
    type === "browser.download.cancel" ||
    type === "browser.download.delete" ||
    type === "browser.download.save"
  ) {
    if (typeof payload.downloadId === "string") metadata.downloadId = payload.downloadId
  } else if (type === "browser.network.request") {
    if (typeof payload.requestId === "string") metadata.requestId = payload.requestId
  } else if (type === "browser.extension.open") {
    if (typeof payload.extensionId === "string") metadata.extensionId = payload.extensionId
    if (payload.page === "popup" || payload.page === "options")
      metadata.extensionPage = payload.page
  } else if (type === "browser.extensions.reload") {
    metadata.extensionCount = Array.isArray(payload.extensionPaths)
      ? payload.extensionPaths.length
      : 0
  } else if (type === "browser.emulate") {
    metadata.emulated = [
      "device",
      "viewport",
      "userAgent",
      "colorScheme",
      "locale",
      "timezone",
      "geolocation",
      "offline",
      "reset",
    ].filter((field) => payload[field] !== undefined)
  }
  return metadata
}

/**
 * Ops whose `pageId` names the page to act on rather than being the subject
 * of the op itself (`browser.page.activate` / `.close`). They run inside
 * `browser.withPageTarget`, so "the page" means the named tab and not the one
 * in front (ADR-0214: tabs owned by tasks in one shared session).
 */
const PAGE_ADDRESSABLE_OPS = new Set([
  "browser.submission.drain",
  "browser.navigate",
  "browser.snapshot",
  "browser.act",
  "browser.act-at",
  "browser.press-key",
  "browser.scroll",
  "browser.evaluate",
  "browser.recording.control",
  "browser.recording.ref",
  "browser.console",
  "browser.network",
  "browser.network.request",
  "browser.back",
  "browser.forward",
  "browser.reload",
  "browser.stop",
  "browser.page",
  "browser.page.create",
  "browser.drag",
  "browser.dialog.handle",
  "browser.wait.text",
  "browser.wait.selector",
  "browser.wait.network-idle",
  "browser.wait.load",
  "browser.screenshot",
  "browser.files.set",
  "browser.set-zoom",
  "browser.find",
  "browser.find.clear",
  "browser.select-mode",
  "browser.selection.drain",
  "browser.selection.clear",
  "browser.selection.for-ref",
  "browser.adjust",
  "browser.input",
  "browser.cancel",
  "browser.forms.detect-login",
  "browser.credential.fill",
  "browser.pdf",
  "browser.emulate",
  "browser.storage.get",
  "browser.storage.set",
  "browser.storage.clear",
])

/** Build the RPC method dispatcher routing requests to browser, supervisor, media, and journal handlers. */
export function createDispatcher(browser, supervisor, media, eventJournal, partitionKey = null) {
  const operations = {
    "browser.session.create": (payload) => browser.createSession(payload),
    "browser.session.close": ({ sessionId }) => {
      // Also support small/legacy services without lifecycle subscriptions.
      media.release(sessionId)
      return browser.closeSession(sessionId)
    },
    "browser.profile.delete": ({ profileId }) => browser.deleteProfile(profileId),
    "browser.navigate": ({ sessionId, url }) => browser.navigate(sessionId, url),
    "browser.snapshot": ({ sessionId, options }) => browser.snapshot(sessionId, options),
    "browser.act": ({ sessionId, ref, action, args }) =>
      browser.act(sessionId, ref, action, args ?? {}),
    "browser.act-at": ({ sessionId, x, y, action, button, modifiers }) =>
      browser.actAt(sessionId, { x, y, action, button, modifiers }),
    "browser.press-key": ({ sessionId, key, ref }) => browser.pressKey(sessionId, key, ref),
    "browser.scroll": ({ sessionId, ...args }) => browser.scroll(sessionId, args),
    "browser.evaluate": ({ sessionId, expression, credentialFillApproved }) =>
      browser.evaluate(
        sessionId,
        expression,
        credentialFillApproved === true ? { credentialFillApproved: true } : undefined
      ),
    "browser.recording.control": ({ sessionId, action }) =>
      browser.recordingControl(sessionId, action),
    "browser.recording.ref": ({ sessionId, selector, role, name, row }) =>
      browser.resolveRecordedTarget(sessionId, selector, { role, name, row }),
    "browser.console": ({ sessionId, readerId }) => browser.readConsole(sessionId, readerId),
    "browser.network": ({ sessionId, readerId }) => browser.readNetwork(sessionId, readerId),
    "browser.back": ({ sessionId }) => browser.back(sessionId),
    "browser.forward": ({ sessionId }) => browser.forward(sessionId),
    "browser.reload": ({ sessionId }) => browser.reload(sessionId),
    "browser.stop": ({ sessionId }) => browser.stop(sessionId),
    "browser.page": ({ sessionId }) => browser.getPage(sessionId),
    "browser.pages": ({ sessionId }) => browser.listPages(sessionId),
    "browser.page.create": ({ sessionId, url, activate }) =>
      activate === false
        ? browser.createPage(sessionId, url, { activate: false })
        : browser.createPage(sessionId, url),
    "browser.page.activate": ({ sessionId, pageId }) => browser.activatePage(sessionId, pageId),
    "browser.page.close": ({ sessionId, pageId, runBeforeUnload }) =>
      browser.closePage(sessionId, pageId, { runBeforeUnload: runBeforeUnload === true }),
    "browser.drag": ({ sessionId, sourceRef, targetRef }) =>
      browser.drag(sessionId, sourceRef, targetRef),
    "browser.dialog.handle": ({ sessionId, accept, promptText }) =>
      browser.handleDialog(sessionId, {
        accept,
        ...(promptText === undefined ? {} : { promptText }),
      }),
    "browser.wait.text": ({ sessionId, text, options }) =>
      browser.waitForText(sessionId, text, options),
    "browser.wait.selector": ({ sessionId, selector, options }) =>
      browser.waitForSelector(sessionId, selector, options),
    "browser.wait.network-idle": ({ sessionId, options }) =>
      browser.waitForNetworkIdle(sessionId, options),
    "browser.wait.load": ({ sessionId, options }) => browser.waitForLoad(sessionId, options),
    "browser.screenshot": ({ sessionId, options }) => browser.screenshot(sessionId, options),
    "browser.files.set": ({ sessionId, ref, paths }) => browser.setFiles(sessionId, ref, paths),
    "browser.filechooser.set": ({ sessionId, chooserId, paths }) =>
      browser.setFileChooserFiles(sessionId, chooserId, paths),
    "browser.downloads": ({ sessionId }) => browser.listDownloads(sessionId),
    "browser.download.cancel": ({ sessionId, downloadId }) =>
      browser.cancelDownload(sessionId, downloadId),
    "browser.download.delete": ({ sessionId, downloadId }) =>
      browser.deleteDownload(sessionId, downloadId),
    "browser.download.save": ({ sessionId, downloadId, targetPath }) =>
      browser.saveDownload(sessionId, downloadId, targetPath),
    "browser.extensions.reload": ({ extensionPaths }) => browser.reloadExtensions(extensionPaths),
    "browser.extension.open": ({ sessionId, extensionId, page, path, activate }) =>
      browser.openExtensionPage(sessionId, {
        extensionId,
        page,
        path,
        ...(activate === false ? { activate } : {}),
      }),
    "browser.cookies.set": ({ sessionId, cookies }) => browser.setCookies(sessionId, cookies),
    "browser.cookies.list": ({ sessionId, domain }) => browser.listCookies(sessionId, { domain }),
    "browser.cookies.clear": ({ sessionId, domain }) => browser.clearCookies(sessionId, { domain }),
    "browser.forms.detect-login": ({ sessionId, pageId }) =>
      browser.detectLoginForms(sessionId, { pageId }),
    "browser.credential.fill": ({ sessionId, pageId, username, password, origin }) =>
      browser.fillCredential(sessionId, { pageId, username, password, origin }),
    "browser.pdf": ({ sessionId, options }) => browser.pdf(sessionId, options ?? {}),
    "browser.emulate": ({ sessionId, ...options }) => browser.emulate(sessionId, options),
    "browser.storage.get": ({ sessionId, area, key, pageId }) =>
      browser.storageGet(sessionId, { area, key, pageId }),
    "browser.storage.set": ({ sessionId, area, key, value, pageId }) =>
      browser.storageSet(sessionId, { area, key, value, pageId }),
    "browser.storage.clear": ({ sessionId, area, pageId }) =>
      browser.storageClear(sessionId, { area, pageId }),
    "browser.network.request": ({ sessionId, requestId }) =>
      browser.networkRequest(sessionId, requestId),
    "browser.tabs.finalize": ({ sessionId }) => browser.finalizeTabs(sessionId),
    "browser.set-zoom": ({ sessionId, zoom }) => browser.setZoom(sessionId, zoom),
    "browser.find": ({ sessionId, query, options }) => browser.find(sessionId, query, options),
    "browser.find.clear": ({ sessionId }) => browser.findClear(sessionId),
    "browser.select-mode": ({ sessionId, on, labels }) =>
      browser.setSelectMode(sessionId, on, labels),
    "browser.selection.drain": ({ sessionId }) => browser.drainSelection(sessionId),
    "browser.selection.clear": ({ sessionId }) => browser.clearSelection(sessionId),
    "browser.selection.for-ref": ({ sessionId, ref }) => browser.selectionForRef(sessionId, ref),
    "browser.adjust": ({ sessionId, action, input }) => browser.adjust(sessionId, action, input),
    "browser.screencast.start": async ({ sessionId, quality, streamId }) => {
      if (browser.isScreencastConsumerRetired?.(sessionId, streamId)) return { started: false }
      media.release(sessionId)
      const publish = media.publisher(sessionId)
      try {
        await browser.startScreencast(sessionId, publish, { quality, streamId })
        return { started: true }
      } catch (error) {
        media.release(sessionId, publish)
        throw error
      }
    },
    "browser.screencast.stop": async ({ sessionId, streamId }) => {
      const publish = media.sessions.get(sessionId)?.publish
      const stopped = await browser.stopScreencastConsumer(sessionId, streamId, () => {
        if (publish) media.release(sessionId, publish)
      })
      return { stopped }
    },
    "browser.screencast.ack": ({ sessionId, sequence, retireStreamId }) => {
      if (retireStreamId !== undefined) {
        const publish = media.sessions.get(sessionId)?.publish
        return browser.stopScreencastConsumer(sessionId, retireStreamId, () => {
          if (publish) media.release(sessionId, publish)
        })
      }
      return browser.ackScreencastFrame(sessionId, sequence)
    },
    "browser.input": ({ sessionId, input }) => browser.dispatchInput(sessionId, input),
    "browser.submission.configure": ({ sessionId, mode }) =>
      browser.configureSubmissionGuard(sessionId, mode),
    "browser.submission.drain": ({ sessionId, waitMs }) =>
      browser.drainSubmissions(sessionId, { waitMs }),
    "browser.submission.resolve": ({ sessionId, holdId, decision }) =>
      browser.resolveSubmission(sessionId, holdId, decision),
    "browser.cancel": ({ sessionId, controlEpoch }) =>
      browser.cancelAction(sessionId, controlEpoch),
    ...(supervisor
      ? {
          // What `agent.spawn` would start, so the Host can refuse an agent
          // this runtime has no CLI for before starting anything.
          "agent.resolve": async ({ command, env, cwd } = {}) => ({
            command,
            path: await resolveCommand(command, {
              envPath: typeof env?.PATH === "string" ? env.PATH : (supervisor.baseEnv?.PATH ?? ""),
              cwd: await supervisor.resolveCwd(cwd ?? supervisor.workspaceRoot),
            }),
          }),
          "agent.spawn": (payload) => supervisor.spawn(payload),
          "agent.events": (payload) => supervisor.events(payload),
          "agent.send": ({ id, message, streamId }) => supervisor.send(id, message, streamId),
          "agent.kill": ({ id, streamId }) => supervisor.kill(id, streamId),
          "agent.kill-all": () => supervisor.killAll(),
          "agent.status": ({ id }) => supervisor.status(id),
          "agent.list": () => supervisor.list(),
        }
      : {}),
  }
  return async (type, payload) => {
    const safePayload = payload ?? {}
    const multiTenant =
      Boolean(partitionKey || supervisor?.multiTenant) ||
      /^(multi[-_]?tenant|cloud)$/i.test(String(process.env.COGNIA_DEPLOYMENT_MODE ?? "").trim())
    if (multiTenant && type === "agent.kill-all") {
      throw Object.assign(
        new Error(
          "Multi-tenant runtime operation denied: agent_kill_all_forbidden_in_multi_tenant"
        ),
        { code: "agent_kill_all_forbidden_in_multi_tenant" }
      )
    }
    if (multiTenant) {
      // The authenticated Host channel terminates at one partition. Member
      // input never supplies credentials, filesystem roots or a target audience.
      const forbidden = [
        "partition",
        "partitionTicket",
        "targetPartitionKey",
        "downloadsDir",
        "uploadRoots",
        "extensionPaths",
        "cdpEndpoint",
        "allowFileUrls",
        "userDataDir",
        "executablePath",
        "profileDir",
        "profilePath",
      ]
      if (
        !partitionKey ||
        !type.startsWith("browser.") ||
        type.startsWith("browser.recording.") ||
        [safePayload, safePayload.options, safePayload.config].some(
          (part) => part && forbidden.some((key) => Object.hasOwn(part, key))
        )
      ) {
        throw Object.assign(new Error("private runtime scope refused"), {
          code: "runtime_scope_forbidden",
        })
      }
    } else if (safePayload.partitionTicket) {
      const verdict = authorizeRuntimeOperation({
        audience: safePayload.partitionTicket.audience,
        operation: type,
        ticketPartitionKey: safePayload.partitionTicket.partitionKey,
        targetPartitionKey: safePayload.targetPartitionKey,
        ticketRevoked: Boolean(safePayload.partitionTicket.revoked),
        expiresAtMs: safePayload.partitionTicket.expiresAtMs,
      })
      if (!verdict.allowed) {
        throw Object.assign(new Error(`Multi-tenant runtime operation denied: ${verdict.code}`), {
          code: verdict.code,
        })
      }
    }
    browser.assertSessionOperation?.(safePayload.sessionId, type, safePayload)
    const operation = Object.hasOwn(operations, type) ? operations[type] : undefined
    if (!operation)
      throw Object.assign(new Error("unknown control operation"), { code: "unknown_operation" })
    // A submission drain runs after every agent action and long-polls in the
    // background: it would flood the journal, and it changes nothing.
    const shouldAudit =
      type.startsWith("browser.") &&
      type !== "browser.input" &&
      type !== "browser.screencast.ack" &&
      type !== "browser.submission.drain"
    const startedAt = Date.now()
    try {
      const addressed =
        PAGE_ADDRESSABLE_OPS.has(type) &&
        typeof safePayload.pageId === "string" &&
        typeof safePayload.sessionId === "string" &&
        typeof browser.withPageTarget === "function"
      const invoke = () =>
        addressed
          ? browser.withPageTarget(safePayload.sessionId, safePayload.pageId, () =>
              operation(safePayload)
            )
          : operation(safePayload)
      const result =
        safePayload.controlEpoch !== undefined &&
        type !== "browser.cancel" &&
        type.startsWith("browser.")
          ? await browser.withControlEpoch(safePayload.sessionId, safePayload.controlEpoch, invoke)
          : await invoke()
      if (shouldAudit) {
        eventJournal.publish({
          kind: "runtime.operation",
          operation: type,
          status: "ok",
          durationMs: Date.now() - startedAt,
          ...browserAuditMetadata(type, safePayload),
        })
      }
      return result
    } catch (error) {
      if (shouldAudit) {
        eventJournal.publish({
          kind: "runtime.operation",
          operation: type,
          status: "error",
          errorCode: typeof error?.code === "string" ? error.code : "runtime_error",
          durationMs: Date.now() - startedAt,
          ...browserAuditMetadata(type, safePayload),
        })
      }
      throw error
    }
  }
}

/** The longest a media read may wait for a frame (`?waitMs=`). */
export const MAX_MEDIA_WAIT_MS = 1_000

/** In-memory store retaining the latest screencast frame per session with long-poll waiters. */
export class MediaLatestStore {
  constructor() {
    this.sessions = new Map()
    // An HTTP cursor belongs to this runtime, not to a reusable session id.
    this.sequence = 0
    this.closed = false
  }

  ensure(sessionId) {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = { frame: null, waiters: new Set(), owned: false, released: false }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  publisher(sessionId) {
    if (this.closed) return () => undefined
    const state = this.ensure(sessionId)
    state.owned = true
    if (state.publish) return state.publish
    state.publish = (bytes) => {
      if (state.released || this.closed || this.sessions.get(sessionId) !== state) return
      // `encodeMediaFrame` produces a freshly allocated immutable Buffer per frame;
      // avoid a redundant full-frame copy on the hot 60 FPS publish path.
      const frameBytes = Buffer.isBuffer(bytes)
        ? bytes
        : ArrayBuffer.isView(bytes)
          ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : Buffer.from(bytes)
      state.frame = { sequence: ++this.sequence, bytes: frameBytes }
      for (const wake of [...state.waiters]) wake()
    }
    return state.publish
  }

  release(sessionId, publisher) {
    const state = this.sessions.get(sessionId)
    if (!state || (publisher && state.publish !== publisher)) return
    this.sessions.delete(sessionId)
    state.released = true
    state.frame = null
    for (const wake of [...state.waiters]) wake()
  }

  clear() {
    this.closed = true
    for (const sessionId of this.sessions.keys()) this.release(sessionId)
  }

  latest(sessionId, after) {
    const frame = this.sessions.get(sessionId)?.frame
    return frame && frame.sequence > after ? frame : null
  }

  /** Wait only within the captured generation; release must end old polls. */
  async next(sessionId, after, waitMs, signal) {
    const ready = this.latest(sessionId, after)
    if (ready || waitMs <= 0 || signal?.aborted || this.closed) return ready
    const state = this.ensure(sessionId)
    await new Promise((resolve) => {
      let timer = null
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", done)
        state.waiters.delete(done)
        if (!state.owned && state.waiters.size === 0 && this.sessions.get(sessionId) === state) {
          this.sessions.delete(sessionId)
        }
        resolve()
      }
      state.waiters.add(done)
      timer = setTimeout(done, waitMs)
      signal?.addEventListener("abort", done, { once: true })
    })
    if (state.released || signal?.aborted) return null
    return state.frame && state.frame.sequence > after ? state.frame : null
  }
}

/**
 * `supervisor` is optional: the desktop's local-mode entrypoint (ADR-0201)
 * hosts only the browser service, and then serves no `agent.*` operations.
 * `agentBundle` is the staged agent bundle (`readAgentBundle`), reported on
 * health so a runtime without agent CLIs says so.
 */
export function createRuntimeServer({
  secret,
  partitionKey = null,
  browserService,
  supervisor = null,
  agentBundle = null,
  eventJournal = new RuntimeEventJournal(),
  drainMs = DRAIN_MS,
}) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("workspace runtime secret must be at least 32 characters")
  }
  const media = new MediaLatestStore()
  const unsubscribe = browserService.subscribeEvents?.((event) => {
    if (event.type === "session.closed") media.release(event.sessionId)
  })
  let closing = null
  // Accepted control operations that are still running, and every open answer.
  const working = new Set()
  const answering = new Set()
  const shared =
    supervisor?.multiTenant ||
    /^(multi[-_]?tenant|cloud)$/i.test(String(process.env.COGNIA_DEPLOYMENT_MODE ?? "").trim())
  if ((shared || partitionKey != null) && !/^wrt_[a-f0-9]{24}_g[1-9][0-9]*$/.test(partitionKey)) {
    throw new Error("a private runtime requires a bound member partition")
  }
  const dispatch = createDispatcher(browserService, supervisor, media, eventJournal, partitionKey)
  const server = http.createServer(async (request, response) => {
    if (!authorized(request, secret)) {
      json(response, 401, { code: "unauthorized" })
      return
    }
    if (partitionKey && request.headers["x-cognia-partition-key"] !== partitionKey) {
      json(response, 403, { code: "runtime_partition_mismatch" })
      return
    }
    answering.add(response)
    response.once("close", () => answering.delete(response))
    if (closing) response.setHeader("connection", "close")
    try {
      const url = new URL(request.url, "http://runtime.invalid")
      if (request.method === "GET" && url.pathname === "/v1/health") {
        const warmPool =
          typeof browserService.warmPoolStats === "function"
            ? browserService.warmPoolStats()
            : undefined
        // Readiness, not liveness: a 503 here still comes from a live process.
        const state = closing ? "draining" : "ready"
        json(response, closing ? 503 : 200, {
          version: PRIVATE_PROTOCOL_VERSION,
          status: state,
          browser: state,
          supervisor: supervisor ? state : "absent",
          ...(supervisor
            ? {
                agentBundle: agentBundle
                  ? {
                      releaseTag: agentBundle.releaseTag,
                      libc: agentBundle.libc,
                      commands: agentBundle.commands,
                    }
                  : null,
              }
            : {}),
          ...(browserService.mode === "local" ? { mode: "local" } : {}),
          ...(warmPool && warmPool.maxSize > 0 ? { warmPool } : {}),
        })
        return
      }
      if (request.method === "GET" && url.pathname === "/v1/events") {
        const after = cursorParam(url)
        const abandoned = new AbortController()
        response.on("close", () => abandoned.abort())
        const { events, cursor, gap } = await eventJournal.waitAfter(after, waitParam(url), {
          signal: abandoned.signal,
          sessionId: url.searchParams.get("sessionId"),
        })
        if (response.destroyed) return
        json(response, 200, {
          ...protocolEnvelope("events", events),
          cursor,
          ...(gap ? { gap: true } : {}),
        })
        return
      }
      const mediaMatch = request.method === "GET" && url.pathname.match(/^\/v1\/media\/([^/]+)$/)
      if (mediaMatch) {
        let sessionId
        try {
          sessionId = decodeURIComponent(mediaMatch[1])
        } catch {
          throw refusal("invalid_session_id", "media session id is not valid percent-encoding")
        }
        const abandoned = new AbortController()
        response.on("close", () => abandoned.abort())
        const frame = await media.next(
          sessionId,
          cursorParam(url),
          waitParam(url),
          abandoned.signal
        )
        if (response.destroyed) return
        if (!frame) {
          response.writeHead(204, { "cache-control": "no-store" })
          response.end()
          return
        }
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": frame.bytes.length,
          "x-cognia-media-sequence": String(frame.sequence),
          "cache-control": "no-store",
        })
        response.end(frame.bytes)
        return
      }
      if (request.method === "POST" && url.pathname === "/v1/control") {
        const envelope = await readJson(request)
        if (envelope?.version !== PRIVATE_PROTOCOL_VERSION || typeof envelope.type !== "string") {
          throw refusal("invalid_envelope", "control request is not a supported envelope")
        }
        const settling = DRAINING_OPS.has(envelope.type)
        if (closing && !settling) {
          throw refusal("runtime_draining", "the workspace runtime is stopping")
        }
        const operation = dispatch(envelope.type, envelope.payload)
        if (!settling) {
          working.add(operation)
          const settled = () => working.delete(operation)
          operation.then(settled, settled)
        }
        const result = await operation
        json(response, 200, protocolEnvelope("result", result ?? null, envelope.requestId))
        return
      }
      json(response, 404, { code: "not_found" })
    } catch (error) {
      if (response.headersSent || response.destroyed) {
        response.destroy()
        return
      }
      const { status, body } = failureOf(error)
      json(response, status, body)
    }
  })

  /** Accepted work, for as long as it may still take. */
  async function drain() {
    if (working.size === 0) return
    let timer
    await Promise.race([
      Promise.allSettled([...working]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, drainMs)
      }),
    ])
    clearTimeout(timer)
  }

  /** Stop listening, and let the answers still on their way leave. */
  async function stopServer() {
    const stopped = new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
    const cut = setTimeout(() => server.closeAllConnections?.(), FLUSH_MS)
    try {
      await stopped
    } finally {
      clearTimeout(cut)
    }
  }

  async function shutDown() {
    for (const response of answering) {
      if (!response.headersSent) response.setHeader("connection", "close")
    }
    // No session is worth starting now, so one still launching is refused too.
    browserService.beginShutdown?.()
    await drain()
    // Together, so neither a hung Chromium nor an agent that ignores SIGTERM
    // keeps the other running past the supervisor's grace period. Events and
    // agent output stay readable until both are done.
    const [browsers, agents] = await Promise.allSettled([
      browserService.closeAll(),
      supervisor?.close(),
    ])
    media.clear()
    eventJournal.close()
    unsubscribe?.()
    await stopServer()
    for (const outcome of [browsers, agents]) {
      if (outcome.status === "rejected") throw outcome.reason
    }
  }

  return {
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once("error", reject)
        server.listen(port, host, () => resolve(server.address()))
      })
    },
    // From the first call on, the runtime is not ready and starts nothing new.
    close() {
      closing ??= shutDown()
      return closing
    },
  }
}
