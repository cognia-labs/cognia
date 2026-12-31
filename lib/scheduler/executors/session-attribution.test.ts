/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import { scheduledSessionAttribution } from "./session-attribution"

const project = (id: string, createdAt: number) =>
  ({
    id,
    name: id,
    roots: [],
    createdAt: new Date(createdAt),
    updatedAt: new Date(createdAt),
  }) as never

describe("scheduledSessionAttribution", () => {
  beforeEach(async () => void (await getDb().projects.clear()))

  it("puts the session in the task's workspace and names the task and run", async () => {
    expect(
      await scheduledSessionAttribution(
        { id: "t1", name: "Morning digest", projectId: "proj-a" },
        "run-9"
      )
    ).toEqual({
      projectId: "proj-a",
      origin: { kind: "scheduled-task", taskId: "t1", taskName: "Morning digest", runId: "run-9" },
    })
  })

  it("files a task without a workspace in one place, whichever is open", async () => {
    await getDb().projects.bulkPut([project("second", 2), project("first", 1)])
    for (const activeProjectId of ["second", "first"]) {
      await saveSettings({ activeProjectId })
      const out = await scheduledSessionAttribution({ id: "t1", name: "n" })
      expect(out.projectId).toBe("first")
      expect(out.origin).toEqual({ kind: "scheduled-task", taskId: "t1", taskName: "n" })
    }
  })
})
