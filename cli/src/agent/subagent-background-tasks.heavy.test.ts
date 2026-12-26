/**
 * @jest-environment node
 */
// Production disk persistence is kept here rather than paid by every registry
// and journal unit test. No filesystem or database bootstrap is mocked.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

jest.setTimeout(30_000)

jest.mock("@/lib/db/seed", () => ({
  seedBuiltIns: jest.fn().mockResolvedValue(undefined),
}))

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { __resetCliDbForTesting, ensureCliDb, type CliDbHandle } from "../db/bootstrap"
import {
  __clearAllCliBackgroundRunsForTesting,
  __disposeCliBackgroundJournalForTesting,
  collectCliBackgroundResult,
  countInterruptedCliBackgroundRuns,
} from "./subagent-background-tasks"

const homes: string[] = []
let activeDb: CliDbHandle | undefined

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-bg-heavy-"))
  homes.push(home)
  return home
}

async function resetDb(): Promise<void> {
  await __disposeCliBackgroundJournalForTesting()
  await activeDb?.dispose()
  activeDb = undefined
  await getDb().delete()
  __resetDbForTesting()
  __resetCliDbForTesting()
  __clearAllCliBackgroundRunsForTesting()
}

afterEach(async () => {
  await resetDb()
  for (const home of homes.splice(0)) fs.rmSync(home, { force: true, recursive: true })
})

describe("CLI background journal disk persistence", () => {
  it("persists interrupted records and restores their result after a host restart", async () => {
    const home = makeHome()
    const handle = await ensureCliDb({ home })
    activeDb = handle
    await getDb().backgroundTasks.put({
      runId: "stale",
      kind: "subagent",
      subagentId: "reviewer",
      prompt: "check this",
      sessionId: "ses_1",
      host: "cli",
      status: "running",
      startedAt: 1000,
    })

    await expect(collectCliBackgroundResult("stale", { home })).resolves.toBe(
      "Background task interrupted because its host process stopped."
    )
    await expect(countInterruptedCliBackgroundRuns({ home })).resolves.toBe(1)
    await expect(getDb().backgroundTasks.get("stale")).resolves.toMatchObject({
      status: "interrupted",
    })
    await handle.flush()

    await resetDb()
    const restarted = await ensureCliDb({ home })
    activeDb = restarted
    // Read before anything reconciles again: this is what the first run stored.
    await expect(getDb().backgroundTasks.get("stale")).resolves.toMatchObject({
      runId: "stale",
      status: "interrupted",
    })
    await expect(collectCliBackgroundResult("stale", { home, owner: "ses_1" })).resolves.toBe(
      "Background task interrupted because its host process stopped."
    )
    await expect(countInterruptedCliBackgroundRuns({ home, owner: "ses_1" })).resolves.toBe(1)
    await restarted.dispose()
  })

  it("writes nothing when it reconciles an empty background journal on resume", async () => {
    const home = makeHome()
    const handle = await ensureCliDb({ home })
    activeDb = handle
    await handle.flush()
    // SQLite moves `data_version` for every commit another connection makes.
    const watcher = new DatabaseSync(path.join(home, "sqlite-db", "sqlite", "store.sqlite"), {
      readOnly: true,
    })
    const commits = () => watcher.prepare("PRAGMA data_version").get()!.data_version
    try {
      const before = commits()
      await expect(countInterruptedCliBackgroundRuns({ home })).resolves.toBe(0)
      await handle.flush()
      expect(commits()).toBe(before)

      // The watcher does see this store's writes.
      await getDb().backgroundTasks.put({
        runId: "stale",
        kind: "subagent",
        subagentId: "reviewer",
        prompt: "check this",
        sessionId: "ses_1",
        host: "cli",
        status: "running",
        startedAt: 1000,
      })
      await handle.flush()
      expect(commits()).not.toBe(before)
    } finally {
      watcher.close()
    }
  })
})
