import {
  buildStartSlice,
  isUserScheduledTask,
  nextStartStep,
  startProgress,
  type StartSourceInput,
} from "./build-start"

import type { ScheduledTaskType } from "@/types/scheduler"

const NOW = 1_900_000_000_000

/** A new desktop: a chooser, seeded group chats, a local scheduler, nothing done. */
const NEW_DESKTOP: StartSourceInput = {
  canOpenFolder: true,
  hasRootedWorkspace: false,
  hasGroupChat: true,
  groupChatStarted: false,
  schedulerLocal: true,
  hasScheduledTask: false,
}

describe("buildStartSlice", () => {
  it("lists the three steps in order, none done, on a new desktop", () => {
    expect(buildStartSlice(NEW_DESKTOP, NOW)).toEqual({
      updatedAt: NOW,
      steps: [
        { id: "folder", done: false },
        { id: "group-chat", done: false, create: false },
        { id: "schedule", done: false },
      ],
    })
  })

  it("marks the folder step done once a workspace has a root folder", () => {
    const slice = buildStartSlice({ ...NEW_DESKTOP, hasRootedWorkspace: true }, NOW)
    expect(slice.steps[0]).toEqual({ id: "folder", done: true })
  })

  it("marks the group-chat step done once a group-chat conversation has a message", () => {
    const slice = buildStartSlice({ ...NEW_DESKTOP, groupChatStarted: true }, NOW)
    expect(slice.steps[1]).toEqual({ id: "group-chat", done: true, create: false })
  })

  it("marks the schedule step done once the scheduler holds a task", () => {
    const slice = buildStartSlice({ ...NEW_DESKTOP, hasScheduledTask: true }, NOW)
    expect(slice.steps[2]).toEqual({ id: "schedule", done: true })
  })

  it("asks the group-chat door to create one when no group chat exists", () => {
    const slice = buildStartSlice({ ...NEW_DESKTOP, hasGroupChat: false }, NOW)
    expect(slice.steps[1]).toEqual({ id: "group-chat", done: false, create: true })
  })

  it("does not ask to create a group chat for a step already taken", () => {
    // The group chat was deleted after its conversation: the step stays done.
    const slice = buildStartSlice(
      { ...NEW_DESKTOP, hasGroupChat: false, groupChatStarted: true },
      NOW
    )
    expect(slice.steps[1]).toEqual({ id: "group-chat", done: true, create: false })
  })

  describe("steps this device cannot take", () => {
    it("leaves out the folder step on a browser with no chooser and no host", () => {
      const slice = buildStartSlice({ ...NEW_DESKTOP, canOpenFolder: false }, NOW)
      expect(slice.steps.map((s) => s.id)).toEqual(["group-chat", "schedule"])
    })

    it("keeps a folder step that is already done, chooser or not", () => {
      const slice = buildStartSlice(
        { ...NEW_DESKTOP, canOpenFolder: false, hasRootedWorkspace: true },
        NOW
      )
      expect(slice.steps[0]).toEqual({ id: "folder", done: true })
    })

    it("leaves out the schedule step when scheduled tasks run on another host", () => {
      // This device cannot read them, so it cannot tell whether one exists.
      const slice = buildStartSlice(
        { ...NEW_DESKTOP, schedulerLocal: false, hasScheduledTask: true },
        NOW
      )
      expect(slice.steps.map((s) => s.id)).toEqual(["folder", "group-chat"])
    })

    it("always keeps the group-chat step: a group chat can always be created", () => {
      const slice = buildStartSlice(
        { ...NEW_DESKTOP, canOpenFolder: false, schedulerLocal: false, hasGroupChat: false },
        NOW
      )
      expect(slice.steps).toEqual([{ id: "group-chat", done: false, create: true }])
    })
  })
})

describe("startProgress", () => {
  it("counts the done steps against the listed ones", () => {
    expect(startProgress(buildStartSlice(NEW_DESKTOP, NOW))).toEqual({ done: 0, total: 3 })
    expect(
      startProgress(
        buildStartSlice({ ...NEW_DESKTOP, hasRootedWorkspace: true, hasScheduledTask: true }, NOW)
      )
    ).toEqual({ done: 2, total: 3 })
  })

  it("counts only the steps this device lists", () => {
    const slice = buildStartSlice({ ...NEW_DESKTOP, schedulerLocal: false }, NOW)
    expect(startProgress(slice)).toEqual({ done: 0, total: 2 })
  })
})

describe("nextStartStep", () => {
  it("is the first step not yet taken", () => {
    expect(nextStartStep(buildStartSlice(NEW_DESKTOP, NOW))?.id).toBe("folder")
    expect(
      nextStartStep(buildStartSlice({ ...NEW_DESKTOP, hasRootedWorkspace: true }, NOW))?.id
    ).toBe("group-chat")
  })

  it("is null once every listed step is done", () => {
    const slice = buildStartSlice(
      {
        ...NEW_DESKTOP,
        hasRootedWorkspace: true,
        groupChatStarted: true,
        hasScheduledTask: true,
      },
      NOW
    )
    expect(nextStartStep(slice)).toBeNull()
  })

  it("is null for an empty list", () => {
    expect(nextStartStep({ updatedAt: NOW, steps: [] })).toBeNull()
  })
})

describe("isUserScheduledTask", () => {
  it("counts a task the user set up, and one an agent made in their conversation", () => {
    expect(isUserScheduledTask({ type: "chat", createdBy: { kind: "user" } })).toBe(true)
    expect(
      isUserScheduledTask({ type: "chat", createdBy: { kind: "agent", sessionId: "s1" } })
    ).toBe(true)
    // Rows from before authorship was recorded are the user's.
    expect(isUserScheduledTask({ type: "chat" })).toBe(true)
  })

  it("does not count the upkeep a new device's scheduler seeds", () => {
    const upkeep: ScheduledTaskType[] = [
      "conversation-auto-archive",
      "files-trash-purge",
      "harness-evolution-sweep",
      "provider-diagnostics-refresh",
    ]
    for (const type of upkeep) {
      // These rows say `user`: authorship defaults to it when nothing set one.
      expect(isUserScheduledTask({ type, createdBy: { kind: "user" } })).toBe(false)
    }
    expect(isUserScheduledTask({ type: "connection:housekeeping:clock" })).toBe(false)
    expect(isUserScheduledTask({ type: "chat", tags: ["system:bot-trigger"] })).toBe(false)
  })

  it("does not count a task a plugin created", () => {
    expect(
      isUserScheduledTask({ type: "plugin", createdBy: { kind: "plugin", pluginId: "gov" } })
    ).toBe(false)
  })
})
