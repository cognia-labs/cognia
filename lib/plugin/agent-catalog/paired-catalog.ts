/**
 * The plugin tools and skills of the paired Host, as this device's chats use
 * them.
 *
 * Skills go into the same registry a local plugin's skills do, so the pickers
 * and a character's attached skills find them. Tools stay here: they are added
 * to a turn that runs on the Host (`withPairedHostTools`), marked `runsOnHost`,
 * and the Host runs them. Nothing else on this device can run one.
 *
 * The Host sends no event when a plugin adds a tool, so the catalog is read when
 * the Host connects, when the mirrored plugin rows change, and again behind a
 * turn that finds it old. A read of an unchanged catalog carries only its
 * revision. The Host checks every entry again when it admits the turn, so an old
 * list costs a missing tool, never a wrong one.
 */

import type { PluginSkillDef } from "@cognia/plugin-contract/types/plugin/plugin-skill"
import { loggers } from "@cognia/logging"

import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import {
  getSkill,
  registerSkill,
  unregisterSkillById,
} from "@/lib/plugin/registries/skill-registry"
import { hostAdvertisesOperation } from "@/lib/runtime/operation-availability"
import { getRuntimeSnapshot, subscribeRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import {
  getRuntimeTargetScopeKey,
  subscribeRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"

import {
  isHostAgentCatalogAnswer,
  PLUGIN_AGENT_CATALOG_COMMAND,
  type HostAgentSkill,
  type HostAgentTool,
} from "./protocol"

/** How long a turn waits for the first read. It goes on without plugins after that. */
const FIRST_READ_TIMEOUT_MS = 3_000
/** A turn that finds the catalog older than this has it read again behind it. */
const STALE_AFTER_MS = 60_000
/** Mirrored rows arrive in bursts while a plugin starts. */
const ROW_CHANGE_DELAY_MS = 500

export type PairedHostTool = HostAgentTool & { runsOnHost: true }

interface HeldCatalog {
  /** The Host, account and pairing this was read from. */
  scope: string
  revision: string
  checkedAt: number
  tools: readonly PairedHostTool[]
}

let held: HeldCatalog | null = null
let registered: Array<{ id: string; skill: PluginSkillDef }> = []
let reading: { scope: string; done: Promise<void> } | null = null

function canRead(): boolean {
  return (
    isMirroredPluginClient() &&
    hostAdvertisesOperation(getRuntimeSnapshot(), PLUGIN_AGENT_CATALOG_COMMAND)
  )
}

function current(): HeldCatalog | null {
  return held?.scope === getRuntimeTargetScopeKey() ? held : null
}

function replaceSkills(skills: readonly HostAgentSkill[]): void {
  for (const { id, skill } of registered) {
    // A plugin running on this device may have taken the id over since.
    if (getSkill(id) === skill) unregisterSkillById(id)
  }
  registered = []
  for (const { pluginId, markdown, ...skill } of skills) {
    if (getSkill(skill.id)) continue
    const entry: PluginSkillDef = { ...skill, source: { kind: "inline", markdown } }
    registerSkill(skill.id, entry, { pluginId })
    registered.push({ id: skill.id, skill: entry })
  }
}

function forget(): void {
  held = null
  replaceSkills([])
}

async function read(scope: string): Promise<void> {
  const known = current()
  const { transport } = await import("@/lib/tauri/transport-instance")
  const answer = await transport.call<unknown>(
    PLUGIN_AGENT_CATALOG_COMMAND,
    known ? { knownRevision: known.revision } : {}
  )
  // The device moved to another Host while this one answered.
  if (scope !== getRuntimeTargetScopeKey()) return
  if (!isHostAgentCatalogAnswer(answer)) throw new Error("the Host answered no plugin catalog")
  if ("unchanged" in answer) {
    if (known) held = { ...known, checkedAt: Date.now() }
    return
  }
  held = {
    scope,
    revision: answer.revision,
    checkedAt: Date.now(),
    tools: answer.tools.map((tool) => ({ ...tool, runsOnHost: true as const })),
  }
  replaceSkills(answer.skills)
}

/** Read the Host's catalog now. Never rejects; a failed read keeps what is held. */
export function refreshPairedAgentCatalog(): Promise<void> {
  const scope = getRuntimeTargetScopeKey()
  if (held && held.scope !== scope) forget()
  if (!canRead()) return Promise.resolve()
  if (reading?.scope === scope) return reading.done
  const done = read(scope)
    .catch((error) => {
      loggers.plugin.warn("the paired Host's plugin catalog could not be read", {
        error: String(error),
      })
    })
    .finally(() => {
      if (reading?.done === done) reading = null
    })
  reading = { scope, done }
  return done
}

/** Call before a turn resolves its tools and skills. */
export async function preparePairedAgentCatalog(): Promise<void> {
  if (!canRead()) return
  const catalog = current()
  if (catalog) {
    if (Date.now() - catalog.checkedAt > STALE_AFTER_MS) void refreshPairedAgentCatalog()
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    refreshPairedAgentCatalog(),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FIRST_READ_TIMEOUT_MS)
    }),
  ])
  clearTimeout(timer)
}

/** The Host's plugin tools, or none while no Host that offers them is paired. */
export function pairedHostTools(): readonly PairedHostTool[] {
  return canRead() ? (current()?.tools ?? []) : []
}

/**
 * `manifest` with the Host's plugin tools added. A tool this device runs itself
 * keeps its name.
 */
export function withPairedHostTools<T extends { name: string }>(
  manifest: readonly T[]
): Array<T | PairedHostTool> {
  const names = new Set(manifest.map((tool) => tool.name))
  return [...manifest, ...pairedHostTools().filter((tool) => !names.has(tool.name))]
}

export interface PairedCatalogFollowerDeps {
  /** Calls `onChange` after the mirrored plugin rows changed. */
  watchPlugins?: (onChange: () => void) => () => void
}

function watchPluginRows(onChange: () => void): () => void {
  let stopped = false
  let stop: (() => void) | undefined
  void (async () => {
    const [{ liveQuery }, { listPlugins }] = await Promise.all([
      import("dexie"),
      import("@/lib/db/plugins"),
    ])
    if (stopped) return
    let last: string | undefined
    const subscription = liveQuery(async () =>
      (await listPlugins())
        .map((row) => [row.id, row.version, row.enabled, row.lifecycle?.revision].join(":"))
        .join("|")
    ).subscribe({
      next: (signature) => {
        const changed = last !== undefined && last !== signature
        last = signature
        if (changed) onChange()
      },
      error: () => undefined,
    })
    stop = () => subscription.unsubscribe()
  })().catch(() => undefined)
  return () => {
    stopped = true
    stop?.()
  }
}

/** Keep the catalog of whichever Host this device is paired to. */
export function followPairedAgentCatalog(deps: PairedCatalogFollowerDeps = {}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let readable = canRead()
  const onConnection = () => {
    const next = canRead()
    const moved = held !== null && held.scope !== getRuntimeTargetScopeKey()
    if (next === readable && !moved) return
    readable = next
    void refreshPairedAgentCatalog()
  }
  const stops = [
    subscribeRuntimeSnapshot(onConnection),
    subscribeRuntimeTargetContext(onConnection),
    (deps.watchPlugins ?? watchPluginRows)(() => {
      clearTimeout(timer)
      timer = setTimeout(() => void refreshPairedAgentCatalog(), ROW_CHANGE_DELAY_MS)
    }),
  ]
  void refreshPairedAgentCatalog()
  return () => {
    clearTimeout(timer)
    for (const stop of stops) stop()
    forget()
  }
}

export function __resetPairedAgentCatalogForTesting(): void {
  forget()
  reading = null
}
