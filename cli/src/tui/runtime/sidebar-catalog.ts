/** Standalone TUI presence and presentation metadata. Transcripts remain the
 * source of resumable history; a live writer lease alone never means "working". */
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { z } from "zod"

import { defaultIsProcessAlive } from "../../agent/session-store/lease"
import { realSessionStoreFs as disk } from "../../agent/session-store/paths"
import { createSessionStore } from "../../agent/session-store/store"
import { sessionTranscriptPath } from "../../agent/transcript"
import { realCredentialsFs, writeAtomicFile } from "../../config/credentials"
import { listSessions } from "../components/sessions-list"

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

function readJson<T>(file: string, schema: z.ZodType<T>): T | undefined {
  try {
    const raw = disk.readFile(file)
    if (raw === null) return
    return schema.safeParse(JSON.parse(raw)).data
  } catch {
    // Ignore a malformed snapshot without hiding the other terminals.
    return
  }
}

function transcriptIndex(home: string) {
  const store = createSessionStore({ home })
  return () => {
    const summaries = listSessions(home, { readdir: disk.readdir })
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
  const history = transcriptIndex(home)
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

  return {
    // Local notifications merge into the previous disk scan. Only opening,
    // selecting history and the visible panel's timer read other terminals.
    list(scan = true): SidebarSession[] {
      if (persistent && scan) {
        external = history()
        if (writable) saved = load()
        for (const name of disk.readdir(peers)) {
          const file = path.join(peers, name)
          if (!name.endsWith(".json") || file === ownFile) continue
          const peer = readJson(file, presence)
          if (!peer) continue
          if (!defaultIsProcessAlive(peer.pid)) {
            disk.removeFile(file)
            continue
          }
          for (const row of peer.sessions) external.set(row.sessionId, { ...row, remote: true })
        }
      }
      const rows = new Map([...external, ...local])
      return [...rows.values()]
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
          (a, b) =>
            Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt
        )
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
    close() {
      unread.clear()
      local.clear()
      sync()
    },
  }
}
