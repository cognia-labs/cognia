/**
 * Clipboard History — built-in plugin.
 *
 * Maintains an encrypted rolling buffer of clipboard entries inside the
 * plugin's storage namespace (PluginStorageAPI.setSecure / getSecure) so the
 * user doesn't have to manage encryption keys separately. Buffer length,
 * privacy posture and the optional capture poller come from
 * `manifest.configSchema`.
 *
 * Every clipboard read goes through `ctx.clipboard.readText` — the host's
 * permission-guarded (`clipboard:read`) and rate-limited clipboard API. The
 * plugin never opens the OS clipboard itself.
 *
 * Config is read fresh: tools use the per-call `callCtx.config`; the poller and
 * the slash command follow the `onConfigChange` hook, which also restarts the
 * poller so a changed interval or privacy mode applies without a reload.
 *
 * Privacy mode keeps new entries OUT of storage: the most recent one lives in
 * memory only and is dropped when privacy mode ends, on reload and on disable.
 * Entries persisted before privacy mode was switched on stay until
 * `clipboard_history_clear` wipes them.
 *
 * Polling, explicit adds and the clear share one storage order: a clear empties
 * the buffer after any write already in flight, and whatever was captured or
 * read before it is never written back.
 *
 * Surfaces:
 *   * agent tool   `clipboard_history_list`        — read the buffer
 *   * agent tool   `clipboard_history_add`         — push an entry explicitly
 *   * agent tool   `clipboard_history_clear`       — wipe the buffer (approval)
 *   * slash command /clipboard-history             — show the buffer in chat
 */

import {
  definePlugin,
  definePluginManifest,
  definePluginTool,
  type PluginContext,
} from "@cognia/plugin-sdk"
import manifestJson from "../plugin.json"
import { ClipboardHistoryCard } from "./clipboard-history-card"

export const manifest = definePluginManifest(manifestJson)

const BUFFER_KEY = "buffer"
const DEFAULT_MAX_ENTRIES = 50
/**
 * Floor for a non-zero poll interval. The host rate-limits `clipboard:read`
 * to a 60-call bucket refilled at one call per second, so a faster poller
 * would drain the bucket and start failing.
 */
export const MIN_POLL_INTERVAL_MS = 1000
/** Entries the slash command prints; the rich card shows the whole buffer. */
const COMMAND_PREVIEW_ENTRIES = 10
const COMMAND_PREVIEW_CHARS = 80

export interface ClipboardEntry {
  text: string
  capturedAt: number
}

export interface ClipboardHistoryConfig {
  maxEntries: number
  privacyMode: boolean
  /** 0 disables automatic capture; otherwise ≥ MIN_POLL_INTERVAL_MS. */
  pollIntervalMs: number
}

/** Normalize a raw config snapshot (schema defaults, bounds, wrong types). */
export function normalizeConfig(raw: Record<string, unknown> | undefined): ClipboardHistoryConfig {
  const cfg = raw ?? {}
  const maxEntries =
    typeof cfg.maxEntries === "number" && Number.isFinite(cfg.maxEntries) && cfg.maxEntries >= 1
      ? Math.floor(cfg.maxEntries)
      : DEFAULT_MAX_ENTRIES
  const interval =
    typeof cfg.pollIntervalMs === "number" && Number.isFinite(cfg.pollIntervalMs)
      ? cfg.pollIntervalMs
      : 0
  return {
    maxEntries,
    privacyMode: cfg.privacyMode === true,
    pollIntervalMs: interval > 0 ? Math.max(Math.round(interval), MIN_POLL_INTERVAL_MS) : 0,
  }
}

/**
 * Wrap untrusted clipboard text as an inline code span so it cannot inject
 * markdown (links, headings, images) into the transcript: the fence is one
 * backtick longer than the longest run inside the text.
 */
export function toCodeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = "`".repeat(longestRun + 1)
  return `${fence} ${text} ${fence}`
}

function previewText(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > COMMAND_PREVIEW_CHARS ? `${flat.slice(0, COMMAND_PREVIEW_CHARS)}…` : flat
}

const definition = definePlugin({
  manifest,
  activate: async (ctx: PluginContext) => {
    ctx.logger.info("clipboard-history activated")

    let config = normalizeConfig(ctx.config)
    /** Privacy mode's only copy: the latest capture, never written to storage. */
    let memoryLatest: ClipboardEntry | null = null
    let pollHandle: ReturnType<typeof setInterval> | null = null
    let disposed = false
    /** Last poll failure, so a persistently failing read logs once, not every tick. */
    let lastPollError: string | null = null
    /**
     * Clipboard text the poller last dealt with. Without it, text the user just
     * cleared (or copied in privacy mode) is recorded again by the next tick,
     * because it is still on the clipboard.
     */
    let lastPolledText: string | null = null
    /** Bumped by every clear; work started under an older value must not write. */
    let clears = 0
    /** Tail of the add queue: each add reads the buffer its predecessor wrote. */
    let adds: Promise<unknown> = Promise.resolve()
    /**
     * Tail of the storage writes. Separate from `adds` so a clear waits for a
     * write in flight, but not for an add that is still reading.
     */
    let writes: Promise<unknown> = Promise.resolve()

    const settled = (work: Promise<unknown>) =>
      work.then(
        () => undefined,
        () => undefined
      )

    const readBuffer = async (): Promise<ClipboardEntry[]> => {
      await writes
      const raw = await ctx.storage.getSecure<ClipboardEntry[]>(BUFFER_KEY)
      return Array.isArray(raw) ? raw : []
    }

    /** Write in order; false when a clear overtook the work that asked for it. */
    const writeBuffer = (buffer: ClipboardEntry[], startedAt: number): Promise<boolean> => {
      const write = writes.then(async () => {
        if (startedAt !== clears) return false
        await ctx.storage.setSecure(BUFFER_KEY, buffer)
        return true
      })
      writes = settled(write)
      return write
    }

    const clearHistory = async (): Promise<void> => {
      clears += 1
      memoryLatest = null
      await writeBuffer([], clears)
    }

    /** The in-memory entry belongs to privacy mode and ends with it. */
    const endPrivacyUnless = (cfg: ClipboardHistoryConfig) => {
      if (!cfg.privacyMode) memoryLatest = null
    }

    /** Persisted entries plus privacy mode's in-memory latest (newest last). */
    const visibleEntries = async (cfg: ClipboardHistoryConfig): Promise<ClipboardEntry[]> => {
      endPrivacyUnless(cfg)
      const buffer = await readBuffer()
      if (memoryLatest && buffer[buffer.length - 1]?.text !== memoryLatest.text) {
        return [...buffer, memoryLatest]
      }
      return buffer
    }

    /** Record `text`; returns whether it was new and whether it was persisted. */
    const pushIfNew = async (
      cfg: ClipboardHistoryConfig,
      text: string
    ): Promise<{ added: boolean; persisted: boolean }> => {
      if (!text) return { added: false, persisted: false }
      endPrivacyUnless(cfg)
      if (cfg.privacyMode) {
        if (memoryLatest?.text === text) return { added: false, persisted: false }
        memoryLatest = { text, capturedAt: Date.now() }
        return { added: true, persisted: false }
      }
      const startedAt = clears
      const entry = { text, capturedAt: Date.now() }
      const add = adds.then(async () => {
        const buffer = await readBuffer()
        if (buffer[buffer.length - 1]?.text === text) return false
        return writeBuffer([...buffer, entry].slice(-cfg.maxEntries), startedAt)
      })
      adds = settled(add)
      const persisted = await add
      return { added: persisted, persisted }
    }

    const pollClipboard = async (): Promise<void> => {
      const startedAt = clears
      const startedPrivate = config.privacyMode
      const text = await ctx.clipboard.readText()
      if (disposed || text === lastPolledText) return
      // Read before a clear or before privacy mode ended: seen, but not kept.
      const outdated = startedAt !== clears || (startedPrivate && !config.privacyMode)
      if (!outdated) await pushIfNew(config, text)
      lastPolledText = text
    }

    const stopPolling = () => {
      if (pollHandle) clearInterval(pollHandle)
      pollHandle = null
    }

    const startPolling = () => {
      stopPolling()
      if (config.pollIntervalMs <= 0) return
      pollHandle = setInterval(() => {
        // The interval body runs detached — without the catch a rejected
        // clipboard read/persist would be a silent unhandled rejection.
        void pollClipboard().then(
          () => {
            lastPollError = null
          },
          (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err)
            if (message === lastPollError) return
            lastPollError = message
            ctx.logger.warn(`clipboard-history poll failed: ${message}`)
          }
        )
      }, config.pollIntervalMs)
    }
    startPolling()
    ctx.lifecycle.onDispose(() => {
      disposed = true
      stopPolling()
    }, "clipboard-history:poll")

    // ADR-0127: rich chat card for `clipboard_history_list` (entries with
    // relative time + per-entry copy) instead of raw JSON.
    ctx.toolResult.registerToolResultRenderer("clipboard_history_list", ClipboardHistoryCard)

    ctx.agent.registerTool(
      definePluginTool({
        name: "clipboard_history_list",
        definition: {
          name: "clipboard_history_list",
          description:
            "Return the recent clipboard history buffer (newest last). In privacy mode only the latest capture is held, in memory.",
          parametersSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        execute: async (_args, callCtx) => {
          const cfg = normalizeConfig(callCtx.config)
          return {
            ok: true as const,
            privacyMode: cfg.privacyMode,
            entries: await visibleEntries(cfg),
          }
        },
      })
    )

    ctx.agent.registerTool(
      definePluginTool({
        name: "clipboard_history_add",
        definition: {
          name: "clipboard_history_add",
          description:
            "Push a clipboard entry into the history buffer explicitly. In privacy mode the entry is kept in memory only.",
          parametersSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
            additionalProperties: false,
          },
        },
        execute: async (args, callCtx) => {
          const text = typeof args.text === "string" ? args.text : ""
          if (!text) return { ok: false as const, error: "`text` must be a non-empty string." }
          const result = await pushIfNew(normalizeConfig(callCtx.config), text)
          return { ok: true as const, ...result }
        },
      })
    )

    ctx.agent.registerTool(
      definePluginTool({
        name: "clipboard_history_clear",
        definition: {
          name: "clipboard_history_clear",
          description:
            "Permanently empty the clipboard history buffer (persisted entries and the in-memory latest).",
          // Irreversible deletion of the user's saved history.
          requiresApproval: true,
          parametersSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        execute: async () => {
          await clearHistory()
          return { ok: true as const }
        },
      })
    )

    // The slash command is DECLARED in plugin.json (`commands[]`) and handled
    // here; the manager owns registration and teardown.
    return {
      onConfigChange: (next: Record<string, unknown>) => {
        config = normalizeConfig(next)
        endPrivacyUnless(config)
        startPolling()
      },
      onCommand: async (command: string) => {
        if (command !== "clipboard-history") return false
        const entries = await visibleEntries(config)
        if (entries.length === 0) {
          return { handled: true, message: ctx.i18n.t("command.empty") }
        }
        const recent = entries.slice(-COMMAND_PREVIEW_ENTRIES).reverse()
        const lines = recent.map(
          (entry, index) =>
            `${index + 1}. ${ctx.i18n.formatRelativeTime(new Date(entry.capturedAt))} — ${toCodeSpan(
              previewText(entry.text)
            )}`
        )
        const header = ctx.i18n.t("command.header", { shown: recent.length, total: entries.length })
        const note = config.privacyMode ? `\n\n${ctx.i18n.t("command.privacyNote")}` : ""
        return { handled: true, message: `${header}\n\n${lines.join("\n")}${note}` }
      },
    }
  },
})

export default definition
