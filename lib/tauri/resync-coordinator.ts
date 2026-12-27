import { loggers } from "@cognia/logging"

const tauriLog = loggers.native.child("tauri")

export type ResyncResolver = () => Promise<void>

export interface ResyncRegistration {
  /**
   * The transport whose Host this resolver reads. A gap on another transport
   * (a management channel to a second Host) neither runs nor waits for it.
   * Left out, the resolver answers for every transport.
   */
  owner?: unknown
  /**
   * For a reader that keeps its own durable cursor and catches up whenever it
   * next reads. Its failure is logged and the stream resumes, because holding
   * every other reader's events back would recover nothing for it.
   */
  optional?: boolean
}

interface RegisteredResolver extends ResyncRegistration {
  resolve: ResyncResolver
}

const RESYNC_NOTICE_TYPE = "resync_required"

export interface ResyncNotice {
  type: typeof RESYNC_NOTICE_TYPE
  domains: readonly string[]
}

/**
 * What a transport hands every channel listener once a gap has been recovered.
 * It is not a business payload: a listener that only signals "read again" may
 * act on it, and one that applies its payload has to skip it.
 */
export function createResyncNotice(domains: readonly string[]): ResyncNotice {
  return { type: RESYNC_NOTICE_TYPE, domains }
}

export function isResyncNotice(payload: unknown): payload is ResyncNotice {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { type?: unknown }).type === RESYNC_NOTICE_TYPE
  )
}

function eventDomain(event: string): string {
  const scheme = event.indexOf("://")
  if (scheme > 0) return event.slice(0, scheme)
  const colon = event.indexOf(":")
  return colon > 0 ? event.slice(0, colon) : event
}

/**
 * Maps remote event domains to authoritative snapshot/read recovery.
 *
 * The `*` resolver is the companion bootstrap's refresh of every synchronized
 * table. Named resolvers own the domains whose authoritative state lives
 * elsewhere, and answer for a domain ahead of `*`.
 */
export class ResyncCoordinator {
  private readonly resolvers = new Map<string, RegisteredResolver>()

  constructor(
    private readonly onOptionalFailure: (domain: string, error: unknown) => void = () => {}
  ) {}

  register(
    domain: string,
    resolver: ResyncResolver,
    registration: ResyncRegistration = {}
  ): () => void {
    if (!domain.trim()) throw new Error("ResyncCoordinator: domain is required")
    if (this.resolvers.has(domain)) {
      throw new Error(`ResyncCoordinator: resolver already registered for '${domain}'`)
    }
    const entry: RegisteredResolver = { ...registration, resolve: resolver }
    this.resolvers.set(domain, entry)
    return () => {
      if (this.resolvers.get(domain) === entry) this.resolvers.delete(domain)
    }
  }

  hasResolverForEvent(event: string): boolean {
    return this.resolvers.has(eventDomain(event)) || this.resolvers.has("*")
  }

  /**
   * Run the resolvers for `domains`, rejecting a domain nothing can recover.
   *
   * `*` means the Host lost track of every domain, so every resolver answers
   * it, not only the one registered under that name: a desktop driving a
   * remote Host mirrors no tables and has named resolvers alone.
   *
   * `source` is the transport that saw the gap. While nothing required has
   * registered for it, a resync asks nothing of anyone: resolvers are
   * installed after the Host's manifest is read, and the bootstrap that
   * installs them reads the authoritative snapshot itself, so no state derived
   * from the event stream exists yet. Rejecting there failed the transport
   * that very manifest read needed — a phone whose saved cursor outlived a
   * Host restart reconnected and resynced forever.
   */
  async resolve(domains: readonly string[], source?: unknown): Promise<void> {
    const applicable = new Map(
      [...this.resolvers].filter(
        ([, entry]) => source === undefined || entry.owner === undefined || entry.owner === source
      )
    )
    const requested = domains.length ? [...new Set(domains)] : ["*"]
    const selected = new Map<string, RegisteredResolver>()
    if (requested.includes("*")) {
      for (const [domain, entry] of applicable) selected.set(domain, entry)
    } else {
      const bootstrapped = [...applicable.values()].some((entry) => !entry.optional)
      for (const domain of requested) {
        const name = applicable.has(domain) ? domain : "*"
        const entry = applicable.get(name)
        if (entry) selected.set(name, entry)
        else if (bootstrapped) {
          throw new Error(`ResyncCoordinator: no authoritative resolver for '${domain}'`)
        }
      }
    }
    await Promise.all(
      [...selected].map(async ([domain, entry]) => {
        try {
          await entry.resolve()
        } catch (error) {
          if (!entry.optional) throw error
          this.onOptionalFailure(domain, error)
        }
      })
    )
  }
}

export const remoteEventResyncCoordinator = new ResyncCoordinator((domain, error) => {
  tauriLog.warn("a reader with its own cursor could not catch up yet", {
    domain,
    error: error instanceof Error ? error.message : String(error),
  })
})
