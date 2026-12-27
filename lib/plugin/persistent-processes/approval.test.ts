import {
  answerProcessApproval,
  declineProcessApprovals,
  mountProcessApprovalHost,
  PROCESS_APPROVAL_TIMEOUT_MS,
  requestProcessApproval,
  useProcessApprovalStore,
  type ProcessApprovalQuestion,
} from "./approval"

const question = (change: Partial<ProcessApprovalQuestion> = {}): ProcessApprovalQuestion => ({
  pluginId: "demo",
  declarationId: "api",
  label: "API",
  command: "serve --port=<http>",
  directory: "/work",
  scope: "workspace",
  ports: [],
  passEnv: [],
  exposure: "loopback",
  opensInput: false,
  remembers: true,
  onlyExposure: false,
  ...change,
})
const queue = () => useProcessApprovalStore.getState().queue

describe("the question before a start", () => {
  let unmount: () => void
  beforeEach(() => {
    jest.useFakeTimers()
    unmount = mountProcessApprovalHost()
  })
  afterEach(() => {
    unmount()
    jest.useRealTimers()
  })

  it("is a no when nobody can be asked", async () => {
    unmount()
    await expect(requestProcessApproval(question())).resolves.toBe(false)
    unmount = mountProcessApprovalHost()
  })

  it("asks one after the other and gives each its own answer", async () => {
    const first = requestProcessApproval(question())
    const second = requestProcessApproval(question({ declarationId: "db" }))
    expect(queue().map((request) => request.declarationId)).toEqual(["api", "db"])
    answerProcessApproval(queue()[0].id, true)
    expect(queue().map((request) => request.declarationId)).toEqual(["db"])
    answerProcessApproval(queue()[0].id, false)
    await expect(Promise.all([first, second])).resolves.toEqual([true, false])
  })

  it("gives every question its full time on screen", async () => {
    const first = requestProcessApproval(question())
    const second = requestProcessApproval(question({ declarationId: "db" }))
    jest.advanceTimersByTime(PROCESS_APPROVAL_TIMEOUT_MS)
    await expect(first).resolves.toBe(false)
    expect(queue()).toHaveLength(1)
    jest.advanceTimersByTime(PROCESS_APPROVAL_TIMEOUT_MS - 1)
    expect(queue()).toHaveLength(1)
    jest.advanceTimersByTime(1)
    await expect(second).resolves.toBe(false)
  })

  it("closes the questions of a plugin that stops, and all of them with the dialog", async () => {
    const one = requestProcessApproval(question())
    const other = requestProcessApproval(question({ pluginId: "other" }))
    declineProcessApprovals("demo")
    await expect(one).resolves.toBe(false)
    expect(queue().map((request) => request.pluginId)).toEqual(["other"])
    unmount()
    await expect(other).resolves.toBe(false)
    unmount = mountProcessApprovalHost()
  })
})
