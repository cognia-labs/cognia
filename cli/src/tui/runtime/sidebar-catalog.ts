/** Standalone TUI presence and presentation metadata. Transcripts remain the
 * source of resumable history; a live writer lease alone never means "working". */
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { z } from "zod"

import { externalLinkPath } from "../../agent/external-session-link"
import { defaultIsProcessAlive } from "../../agent/session-store/lease"
import { realSessionStoreFs as disk } from "../../agent/session-store/paths"
import { createSessionStore } from "../../agent/session-store/store"
import { sessionTranscriptPath } from "../../agent/transcript"
import { realCredentialsFs, writeAtomicFile } from "../../config/credentials"
import { listSessions, listSessionsAsync } from "../components/sessions-list"
import type { SessionSummary } from "../state/types"
import { createCheckpointStore, realCheckpointFs } from "./checkpoint-store"
import { measurePhase } from "./render-diagnostics"
import {
  forgetSessionBody,
  searchSessionBodies,
  type SessionBodySearcher,
} from "./session-body-index"

const edits = z.object({
  title: z.string().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
})
const metadata = edits.extend({
  workspace: z.string().optional(),
  branch: z.string().optional(),
})
const session = edits.extend({
  sessionId: z.string(),
  title: z.string(),
  workspace: z.string(),
  branch: z.string().optional(),
  updatedAt: z.number(),
  status: z.enum(["working", "ready", "needsYou", "inactive", "locked"]),
})
const presence = z.object({ pid: z.number().int().positive(), sessions: z.array(session) })
const settings = z.array(z.tuple([z.string(), metadata]))

export type SidebarSession = z.infer<typeof session> & { remote?: boolean; unread?: boolean }

/** One session as it stands right now (see `lookup`). */
export interface SidebarLookup {
  /** Another process writes it: a peer terminal shows it, or a live writer holds its lease. */
  held: boolean
  /** The project it was recorded in, when known. */
  workspace?: string
}

export type SidebarDeleteResult =
  { ok: true } | { ok: false; reason: "in-use" } | { ok: false; reason: "failed"; detail: string }

function readJson<T>(file: string, schema: z.ZodType<T>): T | undefined {
  try {
    const raw = measurePhase("diskRead", () => disk.readFile(file))
    if (raw === null) return
    return schema.safeParse(JSON.parse(raw)).data
  } catch {
    // Ignore a malformed snapshot without hiding the other terminals.
    return
  }
}

function transcriptIndex(home: string, store: ReturnType<typeof createSessionStore>) {
  return (summaries: SessionSummary[]) => {
    const canonical = new Map(store.list().map((record) => [record.sessionId, record]))
    const rows = new Map<string, SidebarSession>()
    for (const { sessionId, title, updatedAt } of summaries) {
      const record = canonical.get(sessionId)
      rows.set(sessionId, {
        sessionId,
        updatedAt,
        title: record?.name ?? title,
        workspace: record?.workspace ?? "",
        status: record?.locked ? "locked" : "inactive",
      })
    }
    return rows
  }
}

export function createSidebarCatalog(home: string, persistent = true) {
  const local = new Map<string, SidebarSession>()
  const unread = new Set<string>()
  const store = createSessionStore({ home })
  const history = transcriptIndex(home, store)
  let external = new Map<string, SidebarSession>()
  const root = path.join(home, "tui-sidebar")
  const peers = path.join(root, os.hostname())
  const ownFile = path.join(peers, `${randomUUID()}.json`)
  const settingsFile = path.join(root, "sessions.json")
  const load = () => new Map(readJson(settingsFile, settings))
  let saved = new Map<string, z.infer<typeof metadata>>()

  // Presence is optional. On a read-only CLI home, keep local interactions
  // available and stop attempting writes until the next launch.
  let writable = persistent
  function persist(write: () => void) {
    if (!writable) return
    try {
      fs.mkdirSync(peers, { recursive: true, mode: 0o700 })
      write()
    } catch {
      writable = false
      disk.removeFile(ownFile)
    }
  }

  function save(id: string, patch: z.infer<typeof metadata>) {
    persist(() =>
      realCredentialsFs.withLock!(settingsFile + ".lock", () => {
        saved = load()
        saved.set(id, { ...saved.get(id), ...patch })
        writeAtomicFile(settingsFile, JSON.stringify([...saved]), 0o600)
      })
    )
    if (!writable) saved.set(id, { ...saved.get(id), ...patch })
  }

  function sync() {
    if (!local.size) {
      if (writable) disk.removeFile(ownFile)
      return
    }
    persist(() =>
      writeAtomicFile(
        ownFile,
        JSON.stringify({ pid: process.pid, sessions: [...local.values()] }),
        0o600
      )
    )
  }

  /** The sessions the other live terminals on this host show, by id. */
  function peerSessions(): Map<string, SidebarSession> {
    const rows = new Map<string, SidebarSession>()
    for (const name of measurePhase("diskRead", () => disk.readdir(peers))) {
      const file = path.join(peers, name)
      if (!name.endsWith(".json") || file === ownFile) continue
      const peer = readJson(file, presence)
      if (!peer) continue
      if (!defaultIsProcessAlive(peer.pid)) {
        disk.removeFile(file)
        continue
      }
      for (const row of peer.sessions) rows.set(row.sessionId, { ...row, remote: true })
    }
    return rows
  }

  function lookup(id: string): SidebarLookup {
    if (!persistent)
      return {
        held: false,
        ...(local.get(id)?.workspace ? { workspace: local.get(id)!.workspace } : {}),
      }
    const peer = peerSessions().get(id)
    const canonical = store.summary(id)
    if (writable) saved = load()
    const workspace =
      peer?.workspace ||
      saved.get(id)?.workspace ||
      canonical?.workspace ||
      local.get(id)?.workspace
    return {
      held: Boolean(peer) || canonical?.locked === true,
      ...(workspace ? { workspace } : {}),
    }
  }

  /** Take a fresh transcript scan, with the saved edits and other terminals. */
  function adopt(summaries: SessionSummary[]) {
    external = history(summaries)
    if (writable) saved = load()
    for (const [id, row] of peerSessions()) external.set(id, row)
  }

  /** The last scan merged with this terminal's panes, pinned first, newest first. */
  function rows(): SidebarSession[] {
    const merged = new Map([...external, ...local])
    return [...merged.values()]
      .map((row) => {
        const { workspace, branch, ...patch } = saved.get(row.sessionId) ?? {}
        return {
          ...row,
          unread: unread.has(row.sessionId),
          workspace: row.workspace || workspace || "",
          branch: row.branch ?? branch,
          ...patch,
        }
      })
      .sort(
        (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt
      )
  }

  // Only saved sessions have text to search; a home that keeps none
  // (`--no-session`, tests) offers no message-text search.
  const searchBodies: SessionBodySearcher | undefined = persistent
    ? (query, sessionIds, options) => searchSessionBodies(home, query, sessionIds, options)
    : undefined

  return {
    /** Search what the listed sessions said (G02); absent when nothing is saved. */
    searchBodies,
    // Local notifications merge into the previous disk scan. Only opening,
    // selecting history and the visible panel's timer read other terminals.
    list(scan = true): SidebarSession[] {
      if (persistent && scan) adopt(listSessions(home, { readdir: disk.readdir }))
      return rows()
    },
    /**
     * The visible panel's periodic rescan. Reads the transcripts in slices that
     * hand the event loop back, so typing stays responsive while a long or
     * cold history is read; until it settles the panel keeps the last rows.
     */
    async refresh(signal?: AbortSignal): Promise<SidebarSession[]> {
      if (persistent) adopt(await listSessionsAsync(home, { readdir: disk.readdir }, signal))
      return rows()
    },
    publish(row: SidebarSession) {
      const prior = saved.get(row.sessionId)
      if (
        writable &&
        (prior?.workspace !== row.workspace || prior.branch !== row.branch) &&
        disk.exists(sessionTranscriptPath(home, row.sessionId))
      ) {
        save(row.sessionId, { workspace: row.workspace, branch: row.branch })
      }
      local.set(row.sessionId, row)
      sync()
    },
    setUnread(id: string, value: boolean) {
      if (value === unread.has(id)) return false
      if (value) unread.add(id)
      else unread.delete(id)
      return true
    },
    remove(id: string) {
      unread.delete(id)
      if (local.delete(id)) sync()
    },
    edit(id: string, patch: z.infer<typeof edits>) {
      save(id, patch)
    },
    /**
     * The names and archive state the panel keeps for sessions, so every list
     * of past sessions (`/sessions`, `/continue`) shows the title a rename gave
     * and treats an archived session the way the panel's "All" view does.
     */
    presentation(): Map<string, z.infer<typeof edits>> {
      if (persistent && writable) saved = load()
      return new Map(
        [...saved].map(([id, { title, pinned, archived }]) => [
          id,
          {
            ...(title !== undefined ? { title } : {}),
            ...(pinned !== undefined ? { pinned } : {}),
            ...(archived !== undefined ? { archived } : {}),
          },
        ])
      )
    },
    /**
     * Where one session stands at this moment, without scanning the history:
     * opening, resuming and deleting a session decide from this when they act,
     * not from a row the panel listed seconds ago.
     */
    lookup,
    /**
     * Delete a session's history for good. Ownership is re-read here, at the
     * moment of deletion: a peer terminal that opened the session since the
     * row was focused, or a live writer holding its lease, keeps it. Everything
     * keyed by the id goes with it: the transcript, its external-agent link,
     * the canonical store (which re-checks the lease itself), the `/rewind`
     * checkpoints and the panel metadata. The caller closes a pane of its own
     * that shows the session first, so nothing rewrites the transcript after.
     */
    delete(id: string): SidebarDeleteResult {
      if (lookup(id).held) return { ok: false, reason: "in-use" }
      try {
        if (store.summary(id)) {
          const removed = store.delete(id)
          if (!removed.ok) {
            if (removed.error.code === "session_locked") return { ok: false, reason: "in-use" }
            if (removed.error.code !== "session_not_found")
              return { ok: false, reason: "failed", detail: removed.error.message }
          }
        }
        fs.rmSync(sessionTranscriptPath(home, id), { force: true })
        fs.rmSync(externalLinkPath(home, id), { force: true })
        forgetSessionBody(home, id)
        createCheckpointStore({ home, fs: realCheckpointFs }).forget(id)
      } catch (error) {
        return {
          ok: false,
          reason: "failed",
          detail: error instanceof Error ? error.message : String(error),
        }
      }
      unread.delete(id)
      if (local.delete(id)) sync()
      persist(() =>
        realCredentialsFs.withLock!(settingsFile + ".lock", () => {
          saved = load()
          if (saved.delete(id)) writeAtomicFile(settingsFile, JSON.stringify([...saved]), 0o600)
        })
      )
      if (!writable) saved.delete(id)
      return { ok: true }
    },
    close() {
      unread.clear()
      local.clear()
      sync()
    },
  }
}
