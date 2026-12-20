"use client"

import { useCallback, useEffect, useSyncExternalStore } from "react"

import {
  reconcilePiAuthVerdict,
  type PiAuthVerdict,
  type PiListedModel,
} from "@cognia/agent-pi/auth"
import type { ExternalAgentConfig } from "@cognia/plugin-contract/types/agent/external-agent"

/**
 * Extract non-secret provider hints from the agent config (`--provider`,
 * `--model <provider>/<id>`, `metadata.selectedModel`) and Pi's `settings.json`
 * `defaultProvider`.
 *
 * Never reads `auth.json` (ADR-0119). Probing these providers alongside
 * `pi --list-models` lets the credential card surface broken stored
 * `!command` / expired credentials that Pi 1.6.1+ omits from `--list-models`.
 */
export function extractConfiguredPiProviders(
  config: Pick<ExternalAgentConfig, "process" | "metadata"> | undefined,
  defaultProvider?: string
): string[] {
  const providers = new Set<string>()
  const add = (raw: unknown) => {
    if (typeof raw !== "string") return
    const trimmed = raw.trim()
    // First char must be alphanumeric so CLI flags (e.g. `--api-key`, `--credentials`)
    // can never be injected into `pi auth check` / `pi auth login`.
    if (trimmed && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)) providers.add(trimmed)
  }
  const addFromQualifiedModel = (raw: unknown) => {
    if (typeof raw !== "string") return
    const slash = raw.indexOf("/")
    if (slash > 0) add(raw.slice(0, slash))
  }
  add(defaultProvider)
  addFromQualifiedModel(config?.metadata?.selectedModel)
  const args = config?.process?.args ?? []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--") break
    if (arg === "--provider") {
      const next = args[i + 1]
      if (next && !next.startsWith("-")) {
        add(next)
        i++
      }
    } else if (arg.startsWith("--provider=")) {
      add(arg.slice("--provider=".length))
    } else if (arg === "--model") {
      const next = args[i + 1]
      if (next && !next.startsWith("-")) {
        addFromQualifiedModel(next)
        i++
      }
    } else if (arg.startsWith("--model=")) {
      addFromQualifiedModel(arg.slice("--model=".length))
    }
  }
  return [...providers].sort()
}

function usesGlobalPiSettings(config: ExternalAgentConfig | undefined): boolean {
  if (!config) return true
  if (config.stateIsolation === "isolated") return false
  if (config.process?.env?.PI_CODING_AGENT_DIR?.trim()) return false
  const args = config.process?.args ?? []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") break
    if (args[i] === "--agent-dir" && args[i + 1]?.trim()) return false
  }
  return true
}

async function readPiDefaultProvider(): Promise<string | undefined> {
  try {
    const { readAgentConfig } = await import("@/lib/native/agent-config")
    const result = await readAgentConfig("pi")
    const parsed = result?.parsed
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const value = (parsed as Record<string, unknown>).defaultProvider
    return typeof value === "string" && value.trim() ? value.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * What the Pi credential diagnostic found (ADR-0119).
 *
 * `providers` is deliberately separate from `listing`: an empty provider list
 * under `listing: "ok"` is the real diagnosis this card exists to deliver.
 * Pi is running but cannot reach a single model, which otherwise only surfaces
 * as a failed first prompt. The same empty array under `listing: "unreadable"`
 * means the listing itself failed and says nothing about credentials.
 */
export interface PiAuthStatus {
  listing: "ok" | "unreadable" | "idle"
  verdicts: PiAuthVerdict[]
  /**
   * Every model Pi can run right now, from the same `--list-models` pass
   * that produced the provider set. Read by the card and by the composer's
   * model picker before a session exists, when the RPC `get_available_models`
   * has no process to ask.
   */
  models: PiListedModel[]
}

const EMPTY_STATUS: PiAuthStatus = { listing: "idle", verdicts: [], models: [] }

interface AgentProbe {
  status: PiAuthStatus
  loading: boolean
  available: boolean
  /** True once this agent has an answer, definitive or not. */
  settled: boolean
}

const IDLE: AgentProbe = { status: EMPTY_STATUS, loading: false, available: false, settled: false }

/**
 * One probe per agent, shared by every mount that asks about it.
 *
 * The probe is expensive in a way component state cannot express: `pi
 * --list-models` plus one `pi auth check --provider <id>` per provider, each a
 * sandboxed process spawn. The answer is about the agent, not about the
 * component looking at it, so it lives beside the agent.
 *
 * Per-mount state was fine while the only reader was one settings card. It
 * stopped being fine the moment the same verdict was wanted next to every row
 * of the runtime picker and on every card in the manager: N rows times M
 * providers spawned on every open, and again on the next open, for a fact that
 * had not moved. Keeping it here means the second reader is free and reopening
 * a menu costs nothing.
 */
const probes = new Map<string, AgentProbe>()
const listeners = new Map<string, Set<() => void>>()
const inFlight = new Map<string, Promise<void>>()
const issued = new Map<string, number>()

function probeOf(agentId: string): AgentProbe {
  return probes.get(agentId) ?? IDLE
}

function publish(agentId: string, next: AgentProbe): void {
  probes.set(agentId, next)
  for (const listener of listeners.get(agentId) ?? []) listener()
}

function subscribeToAgent(agentId: string, listener: () => void): () => void {
  const set = listeners.get(agentId) ?? new Set<() => void>()
  set.add(listener)
  listeners.set(agentId, set)
  return () => {
    set.delete(listener)
    if (set.size === 0) listeners.delete(agentId)
  }
}

/**
 * Run `pi --list-models` and then one `pi auth check` per provider it reports.
 *
 * Never on mount-without-connection, never concurrently with itself, and never
 * twice for an agent that already has an answer: each call spawns short-lived
 * `pi` processes through the sandboxed launcher, so this must not become
 * something that polls. Read-only by construction, since the adapter pins
 * `--no-refresh`, so the probe cannot mutate Pi's credential store.
 */
async function runProbe(agentId: string, connected: boolean, force: boolean): Promise<void> {
  if (!connected) {
    // A disconnect invalidates the answer rather than staling it: the next
    // connect may be a different process with different credentials.
    if (probes.has(agentId)) publish(agentId, IDLE)
    issued.set(agentId, (issued.get(agentId) ?? 0) + 1)
    inFlight.delete(agentId)
    return
  }
  const pending = inFlight.get(agentId)
  if (pending && !force) return pending
  if (!force && probeOf(agentId).settled) return

  const ticket = (issued.get(agentId) ?? 0) + 1
  issued.set(agentId, ticket)
  const publishCurrent = (next: AgentProbe) => {
    if (issued.get(agentId) === ticket) publish(agentId, next)
  }

  const run = (async () => {
    const [{ getExternalAgentManager }, { piRpcExtension }] = await Promise.all([
      import("@/lib/ai/agent/external/manager"),
      import("@cognia/agent-pi/rpc-client"),
    ])
    const manager = getExternalAgentManager()
    const adapter = manager.getAdapterExtension(agentId, piRpcExtension)
    if (!adapter) {
      // Every agent except Pi. Settled, so the next mount does not look again.
      publishCurrent({ ...IDLE, settled: true })
      return
    }
    publishCurrent({ ...probeOf(agentId), available: true, loading: true })
    try {
      const agentConfig = manager.getAgent?.(agentId)?.config
      // Only read the user's global `~/.pi/agent/settings.json` when this agent
      // actually uses it; isolated or `--agent-dir` / `PI_CODING_AGENT_DIR`
      // agents must never inherit global provider state.
      const [listing, defaultProvider] = await Promise.all([
        adapter.listAgentModels(),
        usesGlobalPiSettings(agentConfig) ? readPiDefaultProvider() : Promise.resolve(undefined),
      ])
      if (listing.status !== "ok") {
        publishCurrent({
          status: { listing: "unreadable", verdicts: [], models: [] },
          loading: false,
          available: true,
          settled: true,
        })
        return
      }
      const listedProviders = [...new Set(listing.models.map((model) => model.provider))].sort()
      const configuredProviders = extractConfiguredPiProviders(agentConfig, defaultProvider)
      const allProviders = [...new Set([...listedProviders, ...configuredProviders])].sort()
      // Sequential on purpose: each check is a process spawn under the sandbox
      // launcher, and a user with many providers should not fan out a dozen at
      // once just to render a list of badges.
      //
      // Reconciled ONLY against `listedProviders`: `auth check` cannot see a
      // provider an extension registers and answers `provider_not_found` for
      // it, whereas a configured provider hidden from `--list-models` (e.g. a
      // failing `!command` or expired credential) must stay `not_ready`/`invalid`.
      const verdicts: PiAuthVerdict[] = []
      for (const provider of allProviders) {
        verdicts.push(
          reconcilePiAuthVerdict(await adapter.checkProviderAuth(provider), listedProviders)
        )
      }
      publishCurrent({
        status: { listing: "ok", verdicts, models: listing.models },
        loading: false,
        available: true,
        settled: true,
      })
    } catch {
      // A spawn that never started, because `pi` is gone from PATH or this
      // host has no sandbox launcher, is exactly "could not check", and it
      // must be caught here: the effect below calls this as `void`, so a
      // rejection would escape as an unhandled promise rejection instead of
      // reaching the user as a diagnosis.
      publishCurrent({
        status: { listing: "unreadable", verdicts: [], models: [] },
        loading: false,
        available: true,
        settled: true,
      })
    }
  })().finally(() => {
    if (inFlight.get(agentId) === run) inFlight.delete(agentId)
  })

  inFlight.set(agentId, run)
  return run
}

/** Test seam: forget every shared probe so a case starts from nothing. */
export function __resetPiAuthStatusForTests(): void {
  probes.clear()
  inFlight.clear()
  issued.clear()
  listeners.clear()
}

export function usePiAuthStatus(
  agentId: string,
  connected: boolean
): {
  status: PiAuthStatus
  loading: boolean
  available: boolean
  refresh: () => Promise<void>
} {
  const probe = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeToAgent(agentId, listener), [agentId]),
    useCallback(() => probeOf(agentId), [agentId]),
    () => IDLE
  )

  useEffect(() => {
    void runProbe(agentId, connected, false)
  }, [agentId, connected])

  const refresh = useCallback(() => runProbe(agentId, connected, true), [agentId, connected])

  return { status: probe.status, loading: probe.loading, available: probe.available, refresh }
}
