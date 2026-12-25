/**
 * What the "Other tools" section shows (ADR-0279): the found things grouped by
 * what they are for, and one line on each source.
 *
 * Kept pure. The Host has checked and bounded every record. What is decided
 * here is only what this device knows better: its model sources and its saved
 * SSH hosts.
 */

import type { DiscoveryPlace } from "@cognia/plugin-contract/types/plugin/plugin-discovery-source"

import type {
  DiscoveryAction,
  DiscoveryFailureCode,
  DiscoveryOverview,
  DiscoveryRead,
  DiscoveryRecords,
  DiscoveryRecordView,
  DiscoverySource,
} from "@/lib/plugin/discovery/protocol"

/** One read of one source, as this page last saw it. */
export interface ReadState {
  loading: boolean
  /** Kept from before while a new read runs or when one fails. */
  answer?: DiscoveryRecords
  /** The Host itself did not answer. */
  failed?: boolean
}

export type ReadStates = ReadonlyMap<string, ReadState>

export function readKeyOf(source: DiscoverySource, read: DiscoveryRead): string {
  return JSON.stringify([source.endpointId, read.sourceId, read.readId])
}

/** Where a found thing comes from. Several tools can know the same folder. */
export interface FoundOrigin {
  source: DiscoverySource
  read: DiscoveryRead
  record: DiscoveryRecordView
  actions: DiscoveryAction[]
}

interface FoundBase {
  key: string
  name: string
  detail?: string
  origins: FoundOrigin[]
  /** Cognia already uses it, so it needs no first step. */
  inUse: boolean
}

export interface FoundService extends FoundBase {
  kind: "service"
  engine?: string
  models: string[]
  /** `http://127.0.0.1:11434`. Missing when no address belongs to it. */
  address?: string
}

export interface FoundFolder extends FoundBase {
  kind: "folder"
  path: string
  place: DiscoveryPlace
  branch?: string
  workspaceId?: string
}

export interface FoundHost extends FoundBase {
  kind: "host" | "environment"
  platform?: string
  sshAlias?: string
  /** The saved SSH host with this name, on this desktop. */
  sshHostId?: string
}

export type FoundItem = FoundService | FoundFolder | FoundHost

export interface FoundGroups {
  services: FoundService[]
  folders: FoundFolder[]
  hosts: FoundHost[]
  inUse: FoundItem[]
}

/** What this device knows about, to tell what is in use. */
export interface KnownHere {
  /** Addresses of the model sources, as {@link serviceOrigin} gives them. */
  modelOrigins: ReadonlySet<string>
  /** Saved SSH hosts, or none where the alias may mean another machine. */
  sshHosts: readonly { id: string; name: string; host: string }[]
}

/** The address without its path. The three names of the loopback are one. */
export function serviceOrigin(address: string | undefined): string | null {
  if (!address) return null
  try {
    const url = new URL(address)
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) url.hostname = "127.0.0.1"
    return url.origin
  } catch {
    return null
  }
}

function found(origin: FoundOrigin, key: string, known: KnownHere): FoundItem {
  const { record, source } = origin
  const base = {
    key,
    name: record.name,
    origins: [origin],
    ...(record.detail === undefined ? {} : { detail: record.detail }),
  }
  switch (record.kind) {
    case "service": {
      const address = source.kind === "http" ? source.target : undefined
      const at = serviceOrigin(address)
      return {
        ...base,
        kind: "service",
        models: record.models,
        inUse: at !== null && known.modelOrigins.has(at),
        ...(record.engine === undefined ? {} : { engine: record.engine }),
        ...(address === undefined ? {} : { address }),
      }
    }
    case "worktree":
    case "project":
      return {
        ...base,
        kind: "folder",
        path: record.path,
        place: record.place,
        inUse: record.workspaceId !== undefined,
        ...(record.kind === "worktree" && record.branch ? { branch: record.branch } : {}),
        ...(record.workspaceId === undefined ? {} : { workspaceId: record.workspaceId }),
      }
    case "host": {
      const alias = record.sshAlias
      const saved = alias
        ? known.sshHosts.find(({ name, host }) => name === alias || host === alias)
        : undefined
      return {
        ...base,
        kind: "host",
        inUse: saved !== undefined,
        ...(alias ? { sshAlias: alias } : {}),
        ...(record.platform ? { platform: record.platform } : {}),
        ...(saved ? { sshHostId: saved.id } : {}),
      }
    }
    case "environment":
      return {
        ...base,
        kind: "environment",
        inUse: false,
        ...(record.platform ? { platform: record.platform } : {}),
      }
  }
}

/** Two tools that name one folder of this Host mean the same folder. */
function mergeFolder(into: FoundFolder, next: FoundFolder): void {
  into.origins.push(...next.origins)
  into.branch ??= next.branch
  into.workspaceId ??= next.workspaceId
  into.inUse ||= next.inUse
}

export function groupFound(
  overview: DiscoveryOverview,
  states: ReadStates,
  known: KnownHere
): FoundGroups {
  const groups: FoundGroups = { services: [], folders: [], hosts: [], inUse: [] }
  const folders = new Map<string, FoundFolder>()
  const items: FoundItem[] = []
  for (const source of overview.sources) {
    for (const read of source.reads) {
      const records = states.get(readKeyOf(source, read))?.answer?.records ?? []
      for (const record of records) {
        const actions = source.actions.filter(
          (action) => action.sourceId === read.sourceId && action.records.includes(record.kind)
        )
        const key = JSON.stringify([source.endpointId, read.sourceId, read.readId, record.id])
        const item = found({ source, read, record, actions }, key, known)
        if (item.kind === "folder" && item.place === "this-host") {
          const same = folders.get(item.path)
          if (same) {
            mergeFolder(same, item)
            continue
          }
          folders.set(item.path, item)
        }
        items.push(item)
      }
    }
  }
  for (const item of items) {
    if (item.inUse) groups.inUse.push(item)
    else if (item.kind === "service") groups.services.push(item)
    else if (item.kind === "folder") groups.folders.push(item)
    else groups.hosts.push(item)
  }
  return groups
}

/** The names of the sources of a thing, each once. */
export function originLabels(item: FoundItem): string[] {
  return [...new Set(item.origins.map(({ source }) => source.label))]
}

/** The one step that can help a source which has nothing new to show. */
export type SourceRemedy = "retry" | "choose-again" | "confirm" | "sign-in" | "model-settings"

export type SourceStatusCode =
  | DiscoveryFailureCode
  /** The Host did not answer. */
  | "host-failed"
  | "reading"
  | "read"
  | "partial"
  /** Its reads only start with a click. */
  | "on-request"

export interface SourceStatus {
  code: SourceStatusCode
  remedy?: SourceRemedy
  /** The last read that worked. */
  readAt?: number
  minimumVersion?: string
  toolVersion?: string
}

const REMEDY: Record<DiscoveryFailureCode, SourceRemedy> = {
  "program-missing": "choose-again",
  "confirmation-required": "confirm",
  "sign-in-required": "sign-in",
  "access-denied": "retry",
  "not-running": "retry",
  "unsupported-version": "retry",
  "unexpected-output": "retry",
  unreachable: "retry",
  timeout: "retry",
  cancelled: "retry",
  "plugin-error": "retry",
}

function remedyOf(source: DiscoverySource, code: DiscoveryFailureCode): SourceRemedy {
  if (code === "access-denied") {
    if (source.kind === "mcp") return "sign-in"
    if (source.kind === "http") return "model-settings"
  }
  return REMEDY[code]
}

export function sourceStatus(source: DiscoverySource, states: ReadStates): SourceStatus {
  const own = source.reads.flatMap((read) => {
    const state = states.get(readKeyOf(source, read))
    return state ? [state] : []
  })
  const answers = own.flatMap(({ answer }) => (answer ? [answer] : []))
  const readAt = Math.max(0, ...answers.map((answer) => answer.readAt ?? 0)) || undefined
  const toolVersion = answers.find((answer) => answer.toolVersion)?.toolVersion
  const facts = {
    ...(readAt === undefined ? {} : { readAt }),
    ...(toolVersion === undefined ? {} : { toolVersion }),
  }
  const fault = (code: DiscoveryFailureCode, minimumVersion?: string): SourceStatus => ({
    ...facts,
    code,
    remedy: remedyOf(source, code),
    ...(minimumVersion === undefined ? {} : { minimumVersion }),
  })
  if (source.state === "missing") return fault("program-missing")
  if (source.state === "needs-confirmation") return fault("confirmation-required")
  if (source.state === "sign-in-required") return fault("sign-in-required")
  if (own.some(({ loading }) => loading)) return { ...facts, code: "reading" }
  const failure = answers.find((answer) => answer.failure)?.failure
  if (failure) return fault(failure.code, failure.minimumVersion)
  if (own.some(({ failed }) => failed)) return { ...facts, code: "host-failed", remedy: "retry" }
  if (answers.length === 0) return { ...facts, code: "on-request" }
  return { ...facts, code: answers.every(({ complete }) => complete) ? "read" : "partial" }
}
