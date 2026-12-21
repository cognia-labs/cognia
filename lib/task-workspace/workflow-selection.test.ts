import { remoteWorkflowSession } from "./remote-workflow"
import {
  installWorkflowChoices,
  assertWorkflowChoice,
  selectWorkflowWorkspace,
  workflowSelection,
  requiresWorkflowChoice,
} from "./workflow-selection"

jest.mock("./remote-workflow", () => ({ remoteWorkflowSession: jest.fn() }))
const choices = [{ id: "one", label: "One", providerId: "local", propose: true }]
it("locks selection while connecting and refuses a switch of Squad, a missing lease or a stopped Host", async () => {
  const lifetime = new AbortController()
  const target = { sessionId: "s", squadId: "team" }
  const open = jest.fn(async () => {
    await Promise.resolve()
    jest
      .mocked(remoteWorkflowSession)
      .mockReturnValue({ squadId: "team", providerId: "local", propose: false } as ReturnType<
        typeof remoteWorkflowSession
      >)
  })
  installWorkflowChoices({ choices, open }, lifetime.signal)
  await expect(selectWorkflowWorkspace("missing", target)).rejects.toThrow()
  const pending = selectWorkflowWorkspace("one", target)
  expect(() => assertWorkflowChoice(target)).toThrow()
  await expect(selectWorkflowWorkspace("one", target)).rejects.toThrow()
  await pending
  expect(assertWorkflowChoice(target)?.propose).toBe(false)
  expect(() => assertWorkflowChoice({ sessionId: "s" })).toThrow()
  expect(() => assertWorkflowChoice({ ...target, squadId: "other" })).toThrow()
  await selectWorkflowWorkspace("one", target)
  expect(open).toHaveBeenCalledTimes(1)
  jest.mocked(remoteWorkflowSession).mockReturnValue(undefined)
  expect(() => assertWorkflowChoice(target)).toThrow()
  lifetime.abort()
  expect(workflowSelection("s")?.state).toEqual("unavailable")
  expect(requiresWorkflowChoice({ workflowSelectionRequired: true })).toBe(true)
})
it("refuses a writable Squad lease even from a misconfigured opener", async () => {
  const lifetime = new AbortController()
  installWorkflowChoices(
    {
      choices,
      open: async () => {
        jest
          .mocked(remoteWorkflowSession)
          .mockReturnValue({ squadId: "team", providerId: "local", propose: true } as ReturnType<
            typeof remoteWorkflowSession
          >)
      },
    },
    lifetime.signal
  )
  await expect(
    selectWorkflowWorkspace("one", { sessionId: "bad", squadId: "team" })
  ).rejects.toThrow()
  expect(workflowSelection("bad")?.state).toBe("unavailable")
  lifetime.abort()
})

jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(), updateSession: jest.fn() }))
it("requires a matching durable selection and never promotes a provisional pin on its own", async () => {
  const { getSession, updateSession } = await import("@/lib/db/sessions")
  const { markWorkflowSelectionRequired, confirmWorkflowSelection } =
    await import("./workflow-selection")
  const row = (props: object) =>
    jest
      .mocked(getSession)
      .mockResolvedValue({ id: "session", ...props } as NonNullable<
        Awaited<ReturnType<typeof getSession>>
      >)
  row({})
  expect(await markWorkflowSelectionRequired("session", "pin")).toBe("new")
  expect(updateSession).toHaveBeenLastCalledWith("session", {
    workflowSelectionRequired: "pending:pin",
  })
  row({ workflowSelectionRequired: "pending:pin" })
  expect(await markWorkflowSelectionRequired("session", "pin")).toBe("pending")
  await expect(confirmWorkflowSelection("session", "other")).rejects.toThrow()
  await confirmWorkflowSelection("session", "pin")
  expect(updateSession).toHaveBeenLastCalledWith("session", { workflowSelectionRequired: "pin" })
  row({ workflowSelectionRequired: "pin" })
  expect(await markWorkflowSelectionRequired("session", "pin")).toBe("resume")
  await expect(markWorkflowSelectionRequired("session", "other")).rejects.toThrow()
  row({ workflowSelectionRequired: true })
  await expect(markWorkflowSelectionRequired("session", "pin")).rejects.toThrow()
  row({ hostBinding: {} })
  await expect(markWorkflowSelectionRequired("session", "pin")).rejects.toThrow()
  expect(updateSession).toHaveBeenCalledTimes(2)
})
