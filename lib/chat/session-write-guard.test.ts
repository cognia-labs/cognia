import { assertSessionWritable, SessionHandoffLockedError } from "./session-write-guard"
import {
  fenceWorkspaceForRemoval,
  WorkspaceRemovalInProgressError,
} from "@/lib/workspace/workspace-removal-fence"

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
})
