/** @jest-environment jsdom */

import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { setActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { WebStubTransport } from "@/lib/tauri/transport-web"
import { setPreferredSchedulerHostTarget } from "./scheduler-host-target"
import {
  __clearScheduledTaskDraftForTesting,
  consumeScheduledTaskDraft,
  DRAFT_TTL_MS,
  stageScheduledTaskDraft,
} from "./task-draft-handoff"

beforeEach(() => {
  __clearScheduledTaskDraftForTesting()
})

afterEach(() => {
  __clearScheduledTaskDraftForTesting()
  setPreferredSchedulerHostTarget(null)
  setActiveRemoteTransport(null)
  clearAccountDatabaseSelection()
})

describe("scheduled-task draft handoff", () => {
  it.each(["another account", "account round trip", "relock"])(
    "discards the prompt and summary after %s",
    (change) => {
      activateAccountDatabase("draft-a")
      stageScheduledTaskDraft(
        { type: "chat", payload: { prompt: "Private prompt" } },
        { summary: "Private summary" }
      )
      if (change === "relock") clearAccountDatabaseSelection()
      else activateAccountDatabase("draft-b")
      if (change !== "another account") activateAccountDatabase("draft-a")
      expect(consumeScheduledTaskDraft()).toBeNull()
    }
  )

  it("drops a draft when management switches away and back on the same transport", () => {
    setActiveRemoteTransport(new WebStubTransport())
    setPreferredSchedulerHostTarget("local")
    stageScheduledTaskDraft({ name: "Local" })
    setPreferredSchedulerHostTarget("paired")
    setPreferredSchedulerHostTarget("local")
    expect(consumeScheduledTaskDraft()).toBeNull()
  })

  it("drops a draft on a remote connection round trip between reads", () => {
    stageScheduledTaskDraft({ name: "Desktop" })
    setActiveRemoteTransport(new WebStubTransport())
    setActiveRemoteTransport(null)
    expect(consumeScheduledTaskDraft()).toBeNull()
  })

  it("keeps a fresh draft when the same management target is reselected", () => {
    setPreferredSchedulerHostTarget("local")
    stageScheduledTaskDraft({ name: "Local" })
    setPreferredSchedulerHostTarget("local")
    expect(consumeScheduledTaskDraft()?.input.name).toBe("Local")
  })

  it("releases each host subscription on replacement, consumption, invalidation and expiry", () => {
    jest.useFakeTimers()
    const target: EventTarget = window
    const add = jest.spyOn(target, "addEventListener")
    const remove = jest.spyOn(target, "removeEventListener")
    const event = "cognia:companion-config-changed"
    const active = () => {
      const installed = add.mock.calls.filter(([type]) => type === event)
      const released = remove.mock.calls.filter(([type]) => type === event)
      return installed.filter(([, handler]) => !released.some(([, off]) => off === handler))
    }
    try {
      stageScheduledTaskDraft({ name: "Old" })
      stageScheduledTaskDraft({ name: "New" })
      expect(active()).toHaveLength(1)
      expect(consumeScheduledTaskDraft()?.input.name).toBe("New")
      expect(active()).toHaveLength(0)
      stageScheduledTaskDraft({ name: "Before switch" })
      activateAccountDatabase("draft-c")
      expect(active()).toHaveLength(0)
      stageScheduledTaskDraft({ name: "Expired" })
      jest.advanceTimersByTime(DRAFT_TTL_MS + 1)
      expect(active()).toHaveLength(0)
      expect(consumeScheduledTaskDraft()).toBeNull()
    } finally {
      add.mockRestore()
      remove.mockRestore()
      jest.useRealTimers()
    }
  })

  it("hands the staged draft to the first consumer", () => {
    stageScheduledTaskDraft({ name: "Morning triage", type: "chat" }, { summary: "every morning" })

    const taken = consumeScheduledTaskDraft()
    expect(taken?.input.name).toBe("Morning triage")
    expect(taken?.summary).toBe("every morning")
  })

  it("only hands it over once", () => {
    stageScheduledTaskDraft({ name: "One" })
    expect(consumeScheduledTaskDraft()).not.toBeNull()
    // A StrictMode double-effect or a back-navigation must not reopen the
    // sheet with a draft the user already saw.
    expect(consumeScheduledTaskDraft()).toBeNull()
  })

  it("keeps only the newest draft", () => {
    stageScheduledTaskDraft({ name: "Old" })
    stageScheduledTaskDraft({ name: "New" })
    expect(consumeScheduledTaskDraft()?.input.name).toBe("New")
  })

  it("drops a draft nobody picked up in time", () => {
    stageScheduledTaskDraft({ name: "Stale" }, { nowMs: 0 })
    expect(consumeScheduledTaskDraft({ nowMs: DRAFT_TTL_MS + 1 })).toBeNull()
  })

  it("keeps a draft that is still inside the window", () => {
    stageScheduledTaskDraft({ name: "Fresh" }, { nowMs: 0 })
    expect(consumeScheduledTaskDraft({ nowMs: DRAFT_TTL_MS - 1 })?.input.name).toBe("Fresh")
  })

  it("returns null when nothing was staged", () => {
    expect(consumeScheduledTaskDraft()).toBeNull()
  })
})
