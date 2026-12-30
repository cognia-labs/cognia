/** @jest-environment jsdom */

jest.mock("@/lib/db/schema", () => ({
  getDb: jest.fn(),
  captureDatabaseScope: () => ({ isActive: () => true }),
  onActiveDatabaseChange: () => () => {},
}))

import { getDb } from "@/lib/db/schema"
import {
  __clearScheduledTaskDraftForTesting,
  consumeScheduledTaskDraft,
} from "@/lib/scheduler/task-draft-handoff"
import {
  onWorkspaceDialogRequest,
  type WorkspaceDialogRequestDetail,
} from "@/lib/workspace/workspace-dialog-request"
import { useUIStore } from "@/stores/ui"

import { MOBILE_SCHEDULER_ROUTE, runGlanceStartStep } from "./start-steps"

const getDbMock = getDb as unknown as jest.Mock

interface TeamRow {
  id: string
  updatedAt?: number
}

/** A `teams` table whose `updatedAt` index skips rows without one, as Dexie's does. */
function teamsTable(rows: TeamRow[]) {
  const indexed = rows
    .filter((row) => row.updatedAt !== undefined)
    .sort((a, b) => a.updatedAt! - b.updatedAt!)
  return {
    orderBy: jest.fn(() => ({ last: jest.fn(async () => indexed.at(-1)) })),
    toCollection: jest.fn(() => ({ first: jest.fn(async () => rows[0]) })),
  }
}

describe("runGlanceStartStep", () => {
  const navigate = jest.fn()
  let unsubscribeHost: (() => void) | null = null

  beforeEach(() => {
    navigate.mockReset()
    getDbMock.mockReset()
    __clearScheduledTaskDraftForTesting()
    useUIStore.setState({ selectedGuild: { kind: "dm" }, chatHomeEpoch: 0 })
  })

  afterEach(() => {
    unsubscribeHost?.()
    unsubscribeHost = null
  })

  describe("folder", () => {
    it("asks the workspace dialog host for Open folder", async () => {
      const requests: WorkspaceDialogRequestDetail[] = []
      unsubscribeHost = onWorkspaceDialogRequest((detail) => requests.push(detail))
      await expect(
        runGlanceStartStep("folder", { navigate, platform: "desktop" })
      ).resolves.toBeNull()
      expect(requests).toEqual([{ kind: "openFolder" }])
      expect(navigate).not.toHaveBeenCalled()
    })

    it("says the command is unavailable when no dialog host listens", async () => {
      await expect(runGlanceStartStep("folder", { navigate, platform: "mobile" })).resolves.toBe(
        "errors.commandUnavailable"
      )
      expect(navigate).not.toHaveBeenCalled()
    })
  })

  describe("group-chat", () => {
    it("opens the welcome of the most recently updated group chat", async () => {
      getDbMock.mockReturnValue({
        teams: teamsTable([
          { id: "team-old", updatedAt: 10 },
          { id: "team-new", updatedAt: 30 },
          { id: "team-mid", updatedAt: 20 },
        ]),
      })
      await expect(
        runGlanceStartStep("group-chat", { navigate, platform: "desktop" })
      ).resolves.toBeNull()
      const ui = useUIStore.getState()
      expect(ui.selectedGuild).toEqual({ kind: "team", teamId: "team-new" })
      // The "New chat" intent: the welcome, not the latest conversation.
      expect(ui.chatHomeEpoch).toBeGreaterThan(0)
      expect(navigate).toHaveBeenCalledWith("/")
    })

    it("falls back to any group chat when none has an update time", async () => {
      getDbMock.mockReturnValue({ teams: teamsTable([{ id: "team-a" }]) })
      await runGlanceStartStep("group-chat", { navigate, platform: "mobile" })
      expect(useUIStore.getState().selectedGuild).toEqual({ kind: "team", teamId: "team-a" })
      expect(navigate).toHaveBeenCalledWith("/")
    })

    it("goes to Settings › Group chats to create one when there is none", async () => {
      getDbMock.mockReturnValue({ teams: teamsTable([]) })
      await expect(
        runGlanceStartStep("group-chat", { navigate, platform: "desktop" })
      ).resolves.toBeNull()
      expect(navigate).toHaveBeenCalledWith("/settings?section=teams")
      expect(useUIStore.getState().selectedGuild).toEqual({ kind: "dm" })
      expect(useUIStore.getState().chatHomeEpoch).toBe(0)
    })
  })

  describe("schedule", () => {
    it("opens the desktop scheduler with a blank draft for its create sheet", async () => {
      await expect(
        runGlanceStartStep("schedule", { navigate, platform: "desktop" })
      ).resolves.toBeNull()
      expect(navigate).toHaveBeenCalledWith("/scheduler")
      expect(consumeScheduledTaskDraft()).toEqual({ input: {}, summary: undefined })
      expect(getDbMock).not.toHaveBeenCalled()
    })

    it("goes straight to the phone's scheduler, which is the page that takes the draft", async () => {
      await runGlanceStartStep("schedule", { navigate, platform: "mobile" })
      expect(navigate).toHaveBeenCalledWith(MOBILE_SCHEDULER_ROUTE)
      expect(MOBILE_SCHEDULER_ROUTE).toBe("/me/scheduler")
      expect(consumeScheduledTaskDraft()).toEqual({ input: {}, summary: undefined })
      expect(getDbMock).not.toHaveBeenCalled()
    })
  })
})
