/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"
import type { HostStateSessionChannel } from "@cognia/agent-config-types/host-state"
import { sessionStateChannel } from "@cognia/agent-config-types/host-state"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { createHostStateService } from "@/lib/sync/host-state-service"

import { TURN_STOPPED } from "./paired-turn-admissions"
import { endShownPairedTurn, showPairedTurn } from "./paired-turn-presence"

const scope = { accountId: "account-1", runtimeTargetId: "target-1" }
const channel = sessionStateChannel(scope.runtimeTargetId, "session-1")
const turn = { runtimeTargetId: scope.runtimeTargetId, sessionId: "session-1", runId: "run-1" }

describe("paired turn presence", () => {
  let service: ReturnType<typeof createHostStateService>
  const project = async (envelope: AgentEventEnvelope) => {
    await service.projectRuntimeEnvelope(envelope)
  }
  const state = async () => (await getDb().hostStateChannels.get(channel))?.state
  /** What the runtime reports of a turn, under an attempt of its own. */
  const runtime = (turnId: string, sequence: number, event: AgentEventEnvelope["event"]) =>
    project({
      schemaVersion: 1,
      eventId: `runtime:${turnId}:${sequence}`,
      sequence,
      sessionId: "session-1",
      runId: turnId,
      turnId,
      attemptId: `attempt-of-${turnId}`,
      hostRef: "host-1",
      runtime: "anthropic-agent-sdk",
      timestamp: new Date().toISOString(),
      event,
    })

  beforeEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    await getDb().sessions.put({ id: "session-1", title: "One", createdAt: 1, updatedAt: 1 })
    service = createHostStateService({
      ...scope,
      hostId: "host-1",
      ownerId: "brain-a",
      publish: async () => undefined,
    })
    await service.start({ heartbeat: false })
  })
  afterEach(async () => {
    await service.stop()
    await getDb().delete()
    __resetDbForTesting()
  })

  it("is the turn the runtime then runs and ends", async () => {
    await showPairedTurn(turn, project)
    const shown = (await state()) as HostStateSessionChannel
    expect(shown).toMatchObject({ turn: "running", activeTurn: { turnId: "run-1" } })

    await runtime("run-1", 0, { kind: "session-state", state: "running" })
    expect(await state()).toMatchObject({ turn: "running", activeTurn: shown.activeTurn })
    await runtime("run-1", 1, { kind: "lifecycle", phase: "ended" })
    expect(await state()).toMatchObject({ turn: "completed", activeTurn: null })
  })

  it("ends with the reason the Host refused it for", async () => {
    await showPairedTurn(turn, project)
    await endShownPairedTurn(turn, { code: "environment_setup_failed", message: "exit 1" }, project)
    expect(await state()).toMatchObject({
      turn: "retryable-error",
      turnErrorCode: "environment_setup_failed",
      activeTurn: null,
    })
  })

  it("ends as stopped when somebody stopped it", async () => {
    await showPairedTurn(turn, project)
    await endShownPairedTurn(turn, { code: TURN_STOPPED, message: TURN_STOPPED }, project)
    expect(await state()).toMatchObject({ turn: "aborted", activeTurn: null })
  })

  it("leaves another running turn of the conversation in place", async () => {
    await runtime("run-0", 0, { kind: "session-state", state: "running" })
    await showPairedTurn(turn, project)
    await endShownPairedTurn(turn, { code: "environment_setup_failed", message: "exit 1" }, project)
    expect(await state()).toMatchObject({ turn: "running", activeTurn: { turnId: "run-0" } })
  })

  it("has nothing to end when it was never shown", async () => {
    await endShownPairedTurn(turn, { code: "dispatch_failed", message: "no" }, project)
    expect(await state()).toBeUndefined()
  })
})
