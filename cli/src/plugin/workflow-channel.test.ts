import { bindWorkflowChannel, type WorkflowChannel } from "./workflow-channel"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { getSession } from "@/lib/db/sessions"
import type { WorkflowView } from "@/lib/task-workspace/workflow-channel"

jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn() }))
jest.mock("@/lib/workflow/editor/proposal-store", () => ({
  useProposalStore: { subscribe: () => () => {} },
}))
jest.mock("@/lib/task-workspace/remote-workflow", () => ({ remoteWorkflowSession: jest.fn() }))

function fixture() {
  const signal = new AbortController()
  let receive!: (v: unknown) => void
  const states: WorkflowView[] = []
  const input: WorkflowChannel = {
    sessionId: "s",
    localAuthorization: LOCAL_PERSON_RUN,
    chat: {} as WorkflowChannel["chat"],
    port: {
      send: (f) => states.push(f as WorkflowView),
      listen(fn) {
        receive = fn
        return () => {}
      },
    },
  }
  return { input, signal, states, send: (m: unknown) => receive(m) }
}
it("refuses remote sessions, a forged authority or a different Squad", async () => {
  const { input, signal } = fixture()
  const get = jest.mocked(getSession)
  get.mockResolvedValue({ id: "s" } as NonNullable<Awaited<ReturnType<typeof getSession>>>)
  await expect(bindWorkflowChannel({ ...input, squadId: "team" }, signal.signal)).rejects.toThrow()
  await expect(
    bindWorkflowChannel(
      { ...input, localAuthorization: Symbol() as typeof LOCAL_PERSON_RUN },
      signal.signal
    )
  ).rejects.toThrow()
  get.mockResolvedValue({ id: "s", collaboration: {} } as NonNullable<
    Awaited<ReturnType<typeof getSession>>
  >)
  await expect(bindWorkflowChannel(input, signal.signal)).rejects.toThrow()
})
it("rejects a stale turn, extra arguments and a foreign session", async () => {
  const { input, signal, states, send } = fixture()
  jest
    .mocked(getSession)
    .mockResolvedValue({ id: "s" } as NonNullable<Awaited<ReturnType<typeof getSession>>>)
  const close = await bindWorkflowChannel(input, signal.signal)
  send({ kind: "listen", sessionId: "s" })
  expect(states.at(-1)).toMatchObject({ state: "available" })
  const frame = { kind: "turn", sessionId: "s", ticket: "old", text: "hello", requestId: "a" }
  send({ ...frame, sessionId: "other" })
  send({ ...frame, root: "/other" })
  expect(states).toHaveLength(2)
  send(frame)
  expect(states.at(-1)).toMatchObject({ kind: "accepted", accepted: false })
  const ticket = states.at(-2)?.ticket
  send({ ...frame, ticket, requestId: "latest" })
  expect(states.at(-2)).toMatchObject({ kind: "state", ticket: expect.any(String) })
  expect(states.at(-2)?.ticket).not.toBe(ticket)
  expect(states.at(-1)).toMatchObject({ kind: "accepted", requestId: "latest", accepted: false })
  close()
})
it("a durable marker never becomes permission if the local catalog is missing", async () => {
  const { input, signal, states, send } = fixture()
  jest
    .mocked(getSession)
    .mockResolvedValue({ id: "s", workflowSelectionRequired: true } as unknown as NonNullable<
      Awaited<ReturnType<typeof getSession>>
    >)
  jest.useFakeTimers()
  try {
    await expect(bindWorkflowChannel(input, signal.signal)).rejects.toThrow()
    jest.advanceTimersByTime(60000)
    send({ kind: "listen", sessionId: "other" })
    expect(states).toHaveLength(1)
    send({ kind: "listen", sessionId: "s" })
    expect(states.at(-1)).toMatchObject({ state: "unavailable", result: "invalid" })
    send({ kind: "listen", sessionId: "s" })
    expect(states).toHaveLength(2)
  } finally {
    signal.abort()
    jest.useRealTimers()
  }
})

it("refuses stale controls and never promotes control to approval", async () => {
  const { input, signal, states, send } = fixture()
  jest
    .mocked(getSession)
    .mockResolvedValue({ id: "s" } as NonNullable<Awaited<ReturnType<typeof getSession>>>)
  const close = await bindWorkflowChannel(input, signal.signal)
  try {
    send({ sessionId: "s", kind: "listen" })
    const frame = {
      kind: "control",
      sessionId: "s",
      runId: "execution:team:x",
      ticket: "stale",
      action: "stop",
      requestId: "asked",
    }
    send({ ...frame, action: "approve" })
    expect(states).toHaveLength(2)
    send(frame)
    expect(states.at(-1)).toMatchObject({
      kind: "accepted",
      requestId: "asked",
      accepted: false,
      reason: "stale_ticket",
    })
    send({ kind: "stop-chat", sessionId: "s", ticket: "stale", turnId: "user", requestId: "stop" })
    expect(states.at(-1)).toMatchObject({ kind: "accepted", requestId: "stop", accepted: false })
  } finally {
    close()
  }
})
