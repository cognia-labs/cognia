/**
 * Reads the discovery sources of this Host and runs their actions (ADR-0279).
 *
 * Results live in memory for a minute, and the last one that worked stays until
 * the endpoint or the account goes. Nothing here retries, signs in or starts a
 * read by itself.
 */

import { nanoid } from "nanoid"
import type { ExternalServiceRisk } from "@cognia/plugin-contract/types/external-service"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import type {
  DiscoveryReadResult,
  DiscoveryRecord,
  PluginDiscoveryActionDef,
  PluginDiscoveryReadDef,
  PluginDiscoverySourceDef,
} from "@cognia/plugin-contract/types/plugin/plugin-discovery-source"
import type { PluginEndpointDef } from "@cognia/plugin-contract/types/plugin/plugin-endpoint"
import { resolvePluginI18nText } from "@cognia/plugin-contract/lib/plugin/i18n/config-schema-text"
import { coerce, lt } from "semver"

import { pluginHoldsPermission } from "@/lib/plugin/api/permission-api"
import { loggers } from "@/lib/plugin/core/logger"
import { EndpointAddingError, endpointPlugin, findEndpoint } from "@/lib/plugin/endpoints/adding"
import { ENDPOINT_PERMISSIONS } from "@/lib/plugin/endpoints/api"
import {
  beginEndpointAction,
  canonicalizePaths,
  declareEndpoints,
  endEndpointAction,
  endpointHostPlatform,
  endpointTargetText,
  listEndpointGrants,
  type EndpointGrant,
  type EndpointHostPlatform,
} from "@/lib/plugin/endpoints/native"
import { endpointSignInStatus, needsSignIn } from "@/lib/plugin/endpoints/sign-in"
import { localizedPluginName } from "@/lib/plugin/i18n/manifest-text"
import { getPluginRuntimeAccountId } from "@/lib/plugin/security/account-runtime-gate"
import { usePluginStore } from "@/stores/plugin-runtime"

import { checkReadResult, failureCode, plainLine } from "./records"
import { getDiscoverySource } from "./registry"
import type {
  DiscoveryActionPreview,
  DiscoveryFailureCode,
  DiscoveryOverview,
  DiscoveryRecords,
  DiscoveryRecordView,
  DiscoverySource,
} from "./protocol"

export const READ_TIMEOUT_MS = 20_000
export const ACTION_TIMEOUT_MS = 120_000
export const FRESH_MS = 60_000
export const MAX_READS_AT_ONCE = 4
export const ACTION_TOKEN_TTL_MS = 5 * 60_000
const MAX_ACTION_TOKENS = 64

export interface ReadTarget {
  pluginId: string
  endpointId: string
  sourceId: string
  readId: string
}

interface LastRead extends DiscoveryReadResult {
  readAt: number
  /** An action has changed what the tool would answer. */
  stale?: boolean
}

interface RunningRead {
  /** The latest answer, or why there is none. */
  done: Promise<DiscoveryFailure | null>
  stop: AbortController
  waiting: number
}

interface DiscoveryFailure {
  code: DiscoveryFailureCode
  minimumVersion?: string
}

interface PendingAction extends ReadTarget {
  deviceId: string
  accountId: string | null
  action: PluginDiscoveryActionDef
  record: DiscoveryRecord
  expiresAt: number
}

const lastReads = new Map<string, LastRead>()
const running = new Map<string, RunningRead>()
const actions = new Map<string, PendingAction>()
let slots = MAX_READS_AT_ONCE
const busyEndpoints = new Set<string>()
const queue: (() => void)[] = []

/** The account changes: nothing of the old one may be shown or finished. */
export function resetDiscovery(): void {
  for (const read of running.values()) read.stop.abort()
  running.clear()
  lastReads.clear()
  actions.clear()
}

/** The endpoint is gone, or its target is another one. */
export function forgetEndpointReads(endpointId: string): void {
  for (const [key, read] of running) if (ofEndpoint(key, endpointId)) read.stop.abort()
  for (const key of lastReads.keys()) if (ofEndpoint(key, endpointId)) lastReads.delete(key)
}

const readKey = ({ endpointId, sourceId, readId }: ReadTarget) =>
  JSON.stringify([endpointId, sourceId, readId])
const ofEndpoint = (key: string, endpointId: string) =>
  (JSON.parse(key) as string[])[0] === endpointId

/** Four reads at once, one for each endpoint. */
async function withSlot<T>(
  endpointId: string,
  signal: AbortSignal,
  run: () => Promise<T>
): Promise<T> {
  while (slots === 0 || busyEndpoints.has(endpointId)) {
    await new Promise<void>((resolve) => {
      queue.push(resolve)
      signal.addEventListener("abort", () => resolve(), { once: true })
    })
    signal.throwIfAborted()
  }
  slots -= 1
  busyEndpoints.add(endpointId)
  try {
    return await run()
  } finally {
    slots += 1
    busyEndpoints.delete(endpointId)
    for (const next of queue.splice(0)) next()
  }
}

/** Settles when `signal` aborts, also when `work` does not listen to it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    signal.addEventListener("abort", abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

function timeoutError(): Error {
  return Object.assign(new Error("the source took too long"), { code: "TIMEOUT" })
}
function cancelledError(): Error {
  return Object.assign(new Error("the read was cancelled"), { code: "CANCELLED" })
}

function withTimeout(stop: AbortController, ms: number): () => void {
  const timer = setTimeout(() => stop.abort(timeoutError()), ms)
  return () => clearTimeout(timer)
}

interface FoundRead {
  manifest: PluginManifest
  source: PluginDiscoverySourceDef
  read: PluginDiscoveryReadDef
  grant: EndpointGrant
}

/** The declaration and the endpoint of a read, or `EndpointAddingError("gone")`. */
async function findRead(target: ReadTarget): Promise<FoundRead> {
  const manifest = endpointPlugin(target.pluginId)
  const source = manifest?.discoverySources?.find(({ id }) => id === target.sourceId)
  const read = source?.reads.find(({ id }) => id === target.readId)
  if (!manifest || !source || !read) throw new EndpointAddingError("gone")
  await declareEndpoints(target.pluginId, manifest)
  const grant = await findEndpoint(target.pluginId, target.endpointId)
  if (!grant || grant.declarationId !== source.endpoint) throw new EndpointAddingError("gone")
  return { manifest, source, read, grant }
}

function failureOfState(state: EndpointGrant["state"]): DiscoveryFailure | null {
  if (state === "needs-confirmation") return { code: "confirmation-required" }
  if (state === "missing") return { code: "program-missing" }
  return null
}

/** A tool that does not say its version, or not in numbers, is not held up. */
function isOlder(version: string | undefined, minimum: string): boolean {
  const [has, needs] = [coerce(version), coerce(minimum)]
  return has !== null && needs !== null && lt(has, needs)
}

/** The loaded adapter. A plugin that was suspended because it was idle wakes. */
async function wake(pluginId: string, sourceId: string) {
  if (usePluginStore.getState().plugins[pluginId]?.status === "suspended") {
    const { getPluginManager } = await import("@/lib/plugin/core/manager")
    await getPluginManager().resumePlugin(pluginId, "discovery")
  }
  const source = getDiscoverySource(pluginId, sourceId)
  if (!source) throw new Error("the discovery source is not loaded")
  return source
}

async function runRead(
  target: ReadTarget,
  { source, read, grant }: FoundRead,
  stop: AbortController
): Promise<DiscoveryFailure | null> {
  const startedAt = Date.now()
  const log = (outcome: string, rows: number, error?: unknown) =>
    loggers.manager.info(`[discovery] ${target.pluginId}:${source.id}:${read.id} ${outcome}`, {
      ms: Date.now() - startedAt,
      rows,
      ...(error === undefined ? {} : { detail: plainLine(String(error), 300) }),
    })
  try {
    return await withSlot(target.endpointId, stop.signal, async () => {
      const clear = withTimeout(stop, READ_TIMEOUT_MS)
      try {
        const loaded = await untilAborted(wake(target.pluginId, source.id), stop.signal)
        const onUnload = () => stop.abort(cancelledError())
        if (loaded.signal.aborted) onUnload()
        loaded.signal.addEventListener("abort", onUnload, { once: true })
        try {
          const answer = await untilAborted(
            Promise.resolve(
              loaded.adapter.read({
                readId: read.id,
                endpointId: target.endpointId,
                signal: stop.signal,
              })
            ),
            stop.signal
          )
          const result = checkReadResult(answer, read.records, grant.isThisHost)
          const minimumVersion = source.minimumToolVersion
          if (minimumVersion && isOlder(result.toolVersion, minimumVersion)) {
            log("unsupported-version", 0)
            return { code: "unsupported-version", minimumVersion }
          }
          lastReads.set(readKey(target), { ...result, readAt: Date.now() })
          log("ok", result.records.length)
          return null
        } finally {
          loaded.signal.removeEventListener("abort", onUnload)
        }
      } finally {
        clear()
      }
    })
  } catch (error) {
    const code = failureCode(error)
    // The text of another program can name paths. It stays in the plugin log.
    log(code, 0, code === "plugin-error" || code === "unexpected-output" ? error : undefined)
    return {
      code,
      ...(code === "unsupported-version" && source.minimumToolVersion
        ? { minimumVersion: source.minimumToolVersion }
        : {}),
    }
  }
}

/** Join the read that runs, or start one. It stops when nobody waits any more. */
async function join(
  target: ReadTarget,
  found: FoundRead,
  signal: AbortSignal
): Promise<DiscoveryFailure | null> {
  const key = readKey(target)
  let current = running.get(key)
  if (!current || current.stop.signal.aborted) {
    const stop = new AbortController()
    const started: RunningRead = { stop, waiting: 0, done: Promise.resolve(null) }
    started.done = runRead(target, found, stop).finally(() => {
      if (running.get(key) === started) running.delete(key)
    })
    running.set(key, started)
    current = started
  }
  const joined = current
  joined.waiting += 1
  try {
    return await untilAborted(joined.done, signal)
  } catch {
    return { code: "cancelled" }
  } finally {
    joined.waiting -= 1
    if (joined.waiting === 0) joined.stop.abort(cancelledError())
  }
}

interface ReadAnswer {
  last: LastRead | undefined
  failure: DiscoveryFailure | null
}

async function read(
  target: ReadTarget,
  options: { signal: AbortSignal; refresh?: boolean }
): Promise<ReadAnswer & { found: FoundRead }> {
  const found = await findRead(target)
  const key = readKey(target)
  let failure = failureOfState(found.grant.state)
  const last = lastReads.get(key)
  const fresh = last && !last.stale && Date.now() - last.readAt < FRESH_MS
  if (!failure && (options.refresh || !fresh)) {
    failure = options.signal.aborted
      ? { code: "cancelled" }
      : await join(target, found, options.signal)
  }
  return { found, failure, last: lastReads.get(key) }
}

/** The workspaces of this Host by the real path of their folders. */
async function hostWorkspaces(): Promise<{ id: string; path: string }[]> {
  const { useProjectStore } = await import("@/stores/project/project-store")
  let projects = useProjectStore.getState().projects
  if (projects.length === 0) {
    // A Host without a window has no hydrated store.
    const { getAllProjects } = await import("@/lib/db/projects")
    projects = await getAllProjects()
  }
  return projects
    .filter((project) => !project.isArchived)
    .flatMap(({ id, roots }) => (roots ?? []).map(({ path }) => ({ id, path })))
}

const onThisHost = (record: DiscoveryRecord): record is DiscoveryRecord & { path: string } =>
  (record.kind === "worktree" || record.kind === "project") && record.place === "this-host"

/** Mark the folders that are open as a workspace here. */
async function withWorkspaces(records: DiscoveryRecord[]): Promise<DiscoveryRecordView[]> {
  const local = records.filter(onThisHost)
  if (local.length === 0) return records
  const workspaces = await hostWorkspaces()
  const real = await canonicalizePaths([
    ...local.map(({ path }) => path),
    ...workspaces.map(({ path }) => path),
  ])
  const byPath = new Map<string, string>()
  workspaces.forEach(({ id }, index) => {
    const path = real[local.length + index]
    if (path && !byPath.has(path)) byPath.set(path, id)
  })
  const workspaceOf = new Map(local.map((record, index) => [record, byPath.get(real[index] ?? "")]))
  return records.map((record) => {
    const workspaceId = workspaceOf.get(record as DiscoveryRecord & { path: string })
    return workspaceId ? { ...record, workspaceId } : record
  })
}

export async function readDiscoveryRecords(
  target: ReadTarget,
  options: { signal: AbortSignal; locale: string; refresh?: boolean }
): Promise<DiscoveryRecords> {
  const { found, last, failure } = await read(target, options)
  const texts = recordTexts(found.manifest, options.locale)
  return {
    records: last ? await withWorkspaces(last.records.map(texts)) : [],
    complete: last?.complete ?? false,
    ...(last ? { readAt: last.readAt } : {}),
    ...(last?.toolVersion ? { toolVersion: last.toolVersion } : {}),
    ...(failure ? { failure } : {}),
  }
}

/** The plugins with a source, with what the user granted them. */
async function pluginsWithSources(): Promise<
  { manifest: PluginManifest; endpoints: PluginEndpointDef[]; grants: EndpointGrant[] }[]
> {
  const plugins = Object.keys(usePluginStore.getState().plugins).flatMap((id) => {
    const manifest = endpointPlugin(id)
    return manifest?.discoverySources?.length ? [manifest] : []
  })
  return Promise.all(
    plugins.map(async (manifest) => {
      const used = new Set(manifest.discoverySources?.map(({ endpoint }) => endpoint))
      const endpoints = (manifest.endpoints ?? []).filter(
        ({ id, kind }) =>
          used.has(id) && pluginHoldsPermission(manifest.id, ENDPOINT_PERMISSIONS[kind])
      )
      if (endpoints.length === 0) return { manifest, endpoints, grants: [] }
      await declareEndpoints(manifest.id, manifest)
      const known = new Set(endpoints.map(({ id }) => id))
      const grants = (await listEndpointGrants(manifest.id)).filter(({ declarationId }) =>
        known.has(declarationId)
      )
      return { manifest, endpoints, grants }
    })
  )
}

function text(manifest: Pick<PluginManifest, "i18n">, locale: string) {
  return (def: { label: string; labelKey?: string }) =>
    resolvePluginI18nText(def.label, def.labelKey, manifest.i18n, locale)
}

/** A record as its reader sees it: the plugin's own texts in their language. */
function recordTexts(manifest: Pick<PluginManifest, "i18n">, locale: string) {
  const own = (literal: string, key: string | undefined) =>
    plainLine(resolvePluginI18nText(literal, key, manifest.i18n, locale)) ?? literal
  return ({ nameKey, detailKey, ...record }: DiscoveryRecord): DiscoveryRecord => ({
    ...record,
    name: own(record.name, nameKey),
    ...(record.detail === undefined ? {} : { detail: own(record.detail, detailKey) }),
  })
}

/** What the user called the endpoint, or the plugin's own name for it. */
function endpointLabel(manifest: PluginManifest, grant: EndpointGrant, locale: string): string {
  const def = manifest.endpoints?.find(({ id }) => id === grant.declarationId)
  // The Host stores the untranslated name when the user gave none.
  return def && grant.label === def.label ? text(manifest, locale)(def) : grant.label
}

async function describeSource(
  manifest: PluginManifest,
  grant: EndpointGrant,
  locale: string
): Promise<DiscoverySource> {
  const label = text(manifest, locale)
  const sources = (manifest.discoverySources ?? []).filter(
    ({ endpoint }) => endpoint === grant.declarationId
  )
  const signIn =
    grant.target.kind === "mcp" && grant.state === "ready"
      ? await endpointSignInStatus(manifest.id, grant.id).catch(() => null)
      : null
  return {
    pluginId: manifest.id,
    pluginName: localizedPluginName(manifest, locale),
    declarationId: grant.declarationId,
    endpointId: grant.id,
    kind: grant.target.kind,
    label: endpointLabel(manifest, grant, locale),
    target: endpointTargetText(grant.target),
    state: grant.state === "ready" && needsSignIn(grant.id) ? "sign-in-required" : grant.state,
    isThisHost: grant.isThisHost,
    ...(signIn?.signedIn && signIn.expiresAtMs ? { signInExpiresAtMs: signIn.expiresAtMs } : {}),
    reads: sources.flatMap((source) =>
      source.reads.map((def) => ({
        sourceId: source.id,
        readId: def.id,
        label: label(def),
        records: def.records,
        contactsOtherMachines: def.contactsOtherMachines === true,
      }))
    ),
    actions: sources.flatMap((source) =>
      (source.actions ?? []).map((def) => ({
        sourceId: source.id,
        actionId: def.id,
        label: label(def),
        records: def.records,
        risk: def.risk,
      }))
    ),
  }
}

const existsOn = (def: PluginEndpointDef, platform: EndpointHostPlatform) =>
  def.kind !== "program" || def.program[platform] !== undefined

/** What can be added here and what the user added. Nothing is read. */
export async function discoveryOverview(locale: string): Promise<DiscoveryOverview> {
  const platform = await endpointHostPlatform()
  const plugins = await pluginsWithSources()
  return {
    platform,
    // The native side does not look for programs on Windows yet.
    supported: platform !== "windows",
    kinds: plugins.flatMap(({ manifest, endpoints }) =>
      endpoints
        .filter((def) => existsOn(def, platform))
        .map((def) => ({
          pluginId: manifest.id,
          pluginName: localizedPluginName(manifest, locale),
          declarationId: def.id,
          kind: def.kind,
          label: text(manifest, locale)(def),
        }))
    ),
    sources: await Promise.all(
      plugins.flatMap(({ manifest, grants }) =>
        grants.map((grant) => describeSource(manifest, grant, locale))
      )
    ),
  }
}

/**
 * Which of these folders the sources know, with the names of the sources. Runs
 * the reads that return folders, except those that contact other machines.
 */
export async function discoveryWorktreeSources(
  paths: readonly string[],
  options: { signal: AbortSignal; locale: string }
): Promise<{ path: string; labels: string[] }[]> {
  if (paths.length === 0 || (await endpointHostPlatform()) === "windows") return []
  const targets = (await pluginsWithSources()).flatMap(({ manifest, grants }) =>
    grants
      .filter(({ state, isThisHost }) => state === "ready" && isThisHost)
      .flatMap((grant) =>
        (manifest.discoverySources ?? [])
          .filter(({ endpoint }) => endpoint === grant.declarationId)
          .flatMap((source) =>
            source.reads
              .filter(
                ({ records, contactsOtherMachines }) =>
                  !contactsOtherMachines &&
                  (records.includes("worktree") || records.includes("project"))
              )
              .map((def) => ({
                label: endpointLabel(manifest, grant, options.locale),
                target: {
                  pluginId: manifest.id,
                  endpointId: grant.id,
                  sourceId: source.id,
                  readId: def.id,
                },
              }))
          )
      )
  )
  const answers = await Promise.all(
    targets.map(async ({ label, target }) => {
      const answer = await read(target, options).catch(() => null)
      return (answer?.last?.records ?? []).filter(onThisHost).map(({ path }) => ({ label, path }))
    })
  )
  const found = answers.flat()
  if (found.length === 0) return []
  const real = await canonicalizePaths([...paths, ...found.map(({ path }) => path)])
  const labels = new Map<string, Set<string>>()
  found.forEach(({ label }, index) => {
    const path = real[paths.length + index]
    if (path) labels.set(path, (labels.get(path) ?? new Set()).add(label))
  })
  return paths.flatMap((path, index) => {
    const known = labels.get(real[index] ?? "")
    return known ? [{ path, labels: [...known] }] : []
  })
}

/** What will happen, built from this Host's own last read. */
export async function previewDiscoveryAction(
  request: ReadTarget & { actionId: string; recordId: string; deviceId: string; locale: string }
): Promise<DiscoveryActionPreview> {
  const { actionId, recordId, deviceId, locale, ...target } = request
  const { manifest, source, grant } = await findRead(target)
  const record = lastReads.get(readKey(target))?.records.find(({ id }) => id === recordId)
  const action = source.actions?.find(({ id }) => id === actionId)
  if (!record || !action?.records.includes(record.kind) || grant.state !== "ready") {
    throw new EndpointAddingError("gone")
  }
  const now = Date.now()
  for (const [token, { expiresAt }] of actions) if (expiresAt <= now) actions.delete(token)
  for (const token of actions.keys()) {
    if (actions.size < MAX_ACTION_TOKENS) break
    actions.delete(token)
  }
  const token = nanoid(32)
  actions.set(token, {
    ...target,
    deviceId,
    accountId: getPluginRuntimeAccountId(),
    action,
    record,
    expiresAt: now + ACTION_TOKEN_TTL_MS,
  })
  return {
    token,
    pluginName: localizedPluginName(manifest, locale),
    sourceLabel: endpointLabel(manifest, grant, locale),
    actionLabel: text(manifest, locale)(action),
    risk: action.risk,
    recordName: recordTexts(manifest, locale)(record).name,
    ...("path" in record ? { recordPath: record.path } : {}),
  }
}

const RISKS: readonly ExternalServiceRisk[] = ["read", "write", "destructive"]

/** Run what a preview showed, once. */
export async function runDiscoveryAction(request: {
  token: string
  deviceId: string
}): Promise<{ message?: string }> {
  const pending = actions.get(request.token)
  if (
    !pending ||
    pending.deviceId !== request.deviceId ||
    pending.expiresAt <= Date.now() ||
    pending.accountId !== getPluginRuntimeAccountId()
  ) {
    throw new EndpointAddingError("expired")
  }
  actions.delete(request.token)
  const { source, grant } = await findRead(pending)
  const action = source.actions?.find(({ id }) => id === pending.action.id)
  // A later read may have shown that the record is gone or is another one now.
  const record = lastReads.get(readKey(pending))?.records.find(({ id }) => id === pending.record.id)
  if (
    grant.state !== "ready" ||
    !action ||
    RISKS.indexOf(action.risk) > RISKS.indexOf(pending.action.risk) ||
    JSON.stringify(record) !== JSON.stringify(pending.record)
  ) {
    throw new EndpointAddingError("gone")
  }
  const { adapter } = await wake(pending.pluginId, pending.sourceId)
  if (!adapter.runAction) throw new Error("the plugin does not run actions")
  const stop = new AbortController()
  const clear = withTimeout(stop, ACTION_TIMEOUT_MS)
  const actionRunId = await beginEndpointAction(
    pending.pluginId,
    pending.endpointId,
    pending.action.risk
  )
  try {
    const answer = await untilAborted(
      Promise.resolve(
        adapter.runAction({
          actionId: action.id,
          endpointId: pending.endpointId,
          record: pending.record,
          actionRunId,
          signal: stop.signal,
        })
      ),
      stop.signal
    )
    const message = plainLine(answer?.message, 300)
    return message ? { message } : {}
  } finally {
    clear()
    // The next look at the page reads again.
    for (const [key, last] of lastReads) {
      if (ofEndpoint(key, pending.endpointId)) lastReads.set(key, { ...last, stale: true })
    }
    await endEndpointAction(actionRunId).catch(() => undefined)
  }
}
