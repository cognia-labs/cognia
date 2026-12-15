import {
  assertSessionMoveTarget,
  assertSessionWorkspaceLeaseFree,
  assertSessionWritable,
  SessionHandoffLockedError,
} from "./session-write-guard"
import { metadataWithRemovalMarker } from "@/lib/workspace/workspace-removal"
import {
  fenceWorkspaceForRemoval,
  WorkspaceRemovalInProgressError,
} from "@/lib/workspace/workspace-removal-fence"

it("requires a live destination when committing a session move", () => {
  expect(() => assertSessionMoveTarget("dest", undefined)).toThrow("Workspace dest is unavailable")
  expect(() => assertSessionMoveTarget("dest", { id: "dest", isArchived: true })).toThrow()
  expect(() => assertSessionMoveTarget("dest", { id: "dest", isArchived: false })).not.toThrow()
})

describe("assertSessionWritable", () => {
  it("allows an ordinary session", () => {
    expect(() => assertSessionWritable({ id: "session-1" }, "send-message")).not.toThrow()
  })

  it("rejects every mutation kind while a handoff lock exists", () => {
    const session = {
      id: "session-1",
      handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
    } as const

    for (const operation of [
      "send-message",
      "continue-run",
      "title",
      "metadata",
      "workspace-move",
      "branch",
      "delete",
    ] as const) {
      expect(() => assertSessionWritable(session, operation)).toThrow(SessionHandoffLockedError)
    }
  })

  it("refuses writes to a session whose workspace is being removed, except deleting it", () => {
    const release = fenceWorkspaceForRemoval("project-a")
    try {
      const session = { id: "session-1", projectId: "project-a" }
      for (const operation of [
        "send-message",
        "continue-run",
        "title",
        "metadata",
        "workspace-move",
        "branch",
      ] as const) {
        expect(() => assertSessionWritable(session, operation)).toThrow(
          WorkspaceRemovalInProgressError
        )
      }
      expect(() => assertSessionWritable(session, "delete")).not.toThrow()
      expect(() =>
        assertSessionWritable({ id: "other", projectId: "project-b" }, "send-message")
      ).not.toThrow()
    } finally {
      release()
    }
    expect(() =>
      assertSessionWritable({ id: "session-1", projectId: "project-a" }, "send-message")
    ).not.toThrow()
  })

  it("refuses writes when another process holds a durable removal lease on db.projects (F27)", async () => {
    const db = {
      projects: {
        get: jest.fn(async (id: string) =>
          id === "project-leased"
            ? {
                metadata: metadataWithRemovalMarker(undefined, {
                  mode: "detach",
                  startedAt: 1,
                  done: [],
                  schedules: [],
                  residue: [],
                  lease: { ownerId: "other-tab", expiresAt: Date.now() + 60_000 },
                }),
              }
            : undefined
        ),
      },
    }
    await expect(
      assertSessionWorkspaceLeaseFree(
        { id: "session-1", projectId: "project-leased" },
        "send-message",
        db
      )
    ).rejects.toBeInstanceOf(WorkspaceRemovalInProgressError)
    await expect(
      assertSessionWorkspaceLeaseFree(
        { id: "session-1", projectId: "project-leased" },
        "delete",
        db
      )
    ).resolves.toBeUndefined()
    await expect(
      assertSessionWorkspaceLeaseFree(
        { id: "session-1", projectId: "project-free" },
        "send-message",
        db
      )
    ).resolves.toBeUndefined()
  })
})
