import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { ScheduledTask } from "@/types/scheduler"

import {
  authorizationAfterEdit,
  localAuthorization,
  scheduleAuthorization,
} from "./local-authorization"

const PERSON = { kind: "local-person" } as const
const task = (over: Partial<ScheduledTask> = {}) =>
  ({
    id: "t",
    name: "Nightly",
    payload: { agentId: "codex", prompt: "Fix it" },
    projectId: "p",
    ...over,
  }) as ScheduledTask

describe("who a scheduled task runs as", () => {
  it("records the person only with the Host's proof", () => {
    expect(localAuthorization(LOCAL_PERSON_RUN)).toEqual({ authorizedBy: PERSON })
    expect(localAuthorization(undefined)).toEqual({})
    // What a wire payload or a plugin could send instead of the symbol.
    for (const claim of ["user", true, PERSON, Symbol("host-local-person-run")])
      expect(localAuthorization(claim as never)).toEqual({})
  })

  it("admits a run as the person only from the record, never from the creator", () => {
    expect(scheduleAuthorization(task({ authorizedBy: PERSON }))).toBe(LOCAL_PERSON_RUN)
    expect(scheduleAuthorization(task({ createdBy: { kind: "user" } }))).toBeUndefined()
  })

  it("lets the person's own edit arm a task somebody else created", () => {
    const current = task({ createdBy: { kind: "agent", sessionId: "s" } })
    expect(authorizationAfterEdit(current, {}, LOCAL_PERSON_RUN)).toEqual({ authorizedBy: PERSON })
  })

  it.each([
    ["the prompt", { payload: { agentId: "codex", prompt: "Something else" } }],
    ["the workspace", { projectId: "other" }],
    ["the workspace, cleared", { projectId: undefined }],
  ])("withdraws the record when anyone else changes %s", (_name, edits) => {
    const next = { ...task({ authorizedBy: PERSON }) }
    Object.assign(next, authorizationAfterEdit(next, edits, undefined))
    expect(next.authorizedBy).toBeUndefined()
  })

  it("keeps the record when anyone else changes only when or how often it runs", () => {
    const current = task({ authorizedBy: PERSON })
    for (const edits of [
      { name: "Renamed" },
      { status: "paused" as const },
      { trigger: { type: "interval" as const, intervalMs: 60_000 } },
      { payload: { agentId: "codex", prompt: "Fix it" } },
    ])
      expect(authorizationAfterEdit(current, edits, undefined)).toEqual({})
  })
})
