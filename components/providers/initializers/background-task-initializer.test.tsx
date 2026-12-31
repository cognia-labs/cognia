import { render, waitFor } from "@testing-library/react"

const setRendererBackgroundSettleListener = jest.fn()
const registerBackgroundResultNotifyStrings = jest.fn((_strings: unknown) => jest.fn())
const onBackgroundRunSettled = jest.fn()
const stopRecovery = jest.fn()
const startBackgroundTaskRecovery = jest.fn(
  (_options: { onResumed: (count: number) => Promise<void> }) => stopRecovery
)
const notify = jest.fn(async () => "n1")
const onBackgroundJobSettled = jest.fn(async (_record: unknown) => undefined)
const onBackgroundJobExpiring = jest.fn(async (_job: unknown) => undefined)
const listBackgroundJobs = jest.fn(async () => [])
const format = { dateTime: (date: Date) => date.toISOString() }
const stopConsumer = jest.fn()
const startJobSettlementConsumer = jest.fn((_deps: Record<string, unknown>) => ({
  stop: stopConsumer,
  reconcile: jest.fn(),
}))
let tauri = true
let remoteHost = false
let accountRevision = 1
let targetId: string | undefined = "local"
let vaultState = "unlocked"
const translate = (key: string, values?: Record<string, unknown>) =>
  `${key}${values ? `:${JSON.stringify(values)}` : ""}`

jest.mock("next-intl", () => ({ useTranslations: () => translate, useFormatter: () => format }))
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: (select: (state: { accountRevision: number }) => unknown) =>
    select({ accountRevision }),
}))
jest.mock("@/hooks/use-runtime-snapshot", () => ({
  useRuntimeSnapshot: () => ({ target: targetId ? { id: targetId } : undefined, vaultState }),
}))
jest.mock("@/lib/background-tasks/renderer-subagent-registry", () => ({
  setRendererBackgroundSettleListener: (...args: unknown[]) =>
    setRendererBackgroundSettleListener(...args),
}))
jest.mock("@/hooks/chat/background-result-runtime", () => ({
  onBackgroundJobSettled: (record: unknown) => onBackgroundJobSettled(record),
  onBackgroundJobExpiring: (job: unknown) => onBackgroundJobExpiring(job),
  onBackgroundRunSettled: (...args: unknown[]) => onBackgroundRunSettled(...args),
  registerBackgroundResultNotifyStrings: (strings: unknown) =>
    registerBackgroundResultNotifyStrings(strings),
}))
jest.mock("@/lib/background-tasks/redispatch", () => ({
  startBackgroundTaskRecovery: (options: { onResumed: (count: number) => Promise<void> }) =>
    startBackgroundTaskRecovery(options),
}))
jest.mock("@/lib/background-tasks/job-settlement-consumer", () => ({
  startJobSettlementConsumer: (deps: Record<string, unknown>) => startJobSettlementConsumer(deps),
}))
jest.mock("@/lib/jobs/background-jobs", () => ({
  listBackgroundJobSettlements: jest.fn(),
  listBackgroundJobs: () => listBackgroundJobs(),
}))
const listUnconfirmedProcesses = jest.fn(async (): Promise<{ id: string }[]> => [])
jest.mock("@/lib/perf/backend/commands", () => ({
  listUnconfirmedProcesses: () => listUnconfirmedProcesses(),
}))
jest.mock("@/lib/tauri", () => ({ isTauri: () => tauri, onTauriEvent: jest.fn() }))
jest.mock("@/lib/tauri/transport-routing", () => ({ isRemoteHostActive: () => remoteHost }))
jest.mock("@/lib/notifications/runtime", () => ({
  notify: (...args: unknown[]) => notify(...(args as [])),
}))

import { BackgroundTaskInitializer } from "./background-task-initializer"

beforeEach(() => {
  jest.clearAllMocks()
  accountRevision = 1
  targetId = "local"
  vaultState = "unlocked"
  tauri = true
  remoteHost = false
})

describe("background job ends (ADR-0249)", () => {
  it("consumes the supervisor this window reaches, delivering through the outbox", () => {
    const { unmount } = render(<BackgroundTaskInitializer />)
    expect(startJobSettlementConsumer).toHaveBeenCalledTimes(1)
    const deps = startJobSettlementConsumer.mock.calls[0]![0] as {
      host: string
      onSettled: (record: unknown) => Promise<void>
      listJobs: () => Promise<unknown>
      onExpiring: (job: unknown) => Promise<void>
      registerResync: unknown
    }
    expect(deps.host).toBe("renderer")
    expect(typeof deps.registerResync).toBe("function")
    void deps.onSettled({ runId: "shell-job:job-1" })
    expect(onBackgroundJobSettled).toHaveBeenCalledWith({ runId: "shell-job:job-1" })
    void deps.listJobs()
    expect(listBackgroundJobs).toHaveBeenCalledTimes(1)
    void deps.onExpiring({ jobId: "job-1" })
    expect(onBackgroundJobExpiring).toHaveBeenCalledWith({ jobId: "job-1" })
    unmount()
    expect(stopConsumer).toHaveBeenCalledTimes(1)
  })

  it("starts for a paired Host from a browser, and not without any supervisor", () => {
    tauri = false
    remoteHost = true
    render(<BackgroundTaskInitializer />).unmount()
    expect(startJobSettlementConsumer).toHaveBeenCalledTimes(1)
    remoteHost = false
    render(<BackgroundTaskInitializer />).unmount()
    expect(startJobSettlementConsumer).toHaveBeenCalledTimes(1)
  })

  it("waits for an unlocked vault and restarts when the runtime target changes", () => {
    vaultState = "locked"
    const { rerender } = render(<BackgroundTaskInitializer />)
    expect(startJobSettlementConsumer).not.toHaveBeenCalled()
    vaultState = "unlocked"
    rerender(<BackgroundTaskInitializer />)
    targetId = "host-2"
    rerender(<BackgroundTaskInitializer />)
    expect(startJobSettlementConsumer).toHaveBeenCalledTimes(2)
    expect(stopConsumer).toHaveBeenCalledTimes(1)
  })

  it("localizes the notice about a job that is about to be stopped", () => {
    render(<BackgroundTaskInitializer />)
    const strings = registerBackgroundResultNotifyStrings.mock.calls[0]![0] as {
      jobExpiringTitle: (p: { name: string; expiresAt: Date }) => string
      jobExpiringBody: () => string
    }
    expect(strings.jobExpiringTitle({ name: "dev server", expiresAt: new Date(0) })).toBe(
      'jobExpiringTitle:{"name":"dev server","time":"1970-01-01T00:00:00.000Z"}'
    )
    expect(strings.jobExpiringBody()).toBe("jobExpiringBody")
  })

  it("localizes the waiting-results notice for each reason", () => {
    render(<BackgroundTaskInitializer />)
    const strings = registerBackgroundResultNotifyStrings.mock.calls[0]![0] as {
      wakeDeferredTitle: (p: { count: number; reason: string }) => string
      wakeDeferredBody: (p: { reason: string }) => string
    }
    expect(strings.wakeDeferredTitle({ count: 2, reason: "cap" })).toBe(
      'wakeDeferredTitle:{"count":2}'
    )
    expect(strings.wakeDeferredBody({ reason: "cap" })).toBe("wakeDeferredBodyCap")
    expect(strings.wakeDeferredBody({ reason: "budget" })).toBe("wakeDeferredBodyBudget")
    expect(strings.wakeDeferredBody({ reason: "age" })).toBe("wakeDeferredBodyAge")
  })
})

describe("processes that the last run of the app left", () => {
  it("are told once, whatever order they are listed in", async () => {
    listUnconfirmedProcesses.mockResolvedValueOnce([{ id: "left:9" }, { id: "left:12" }])
    render(<BackgroundTaskInitializer />)
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1))
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'leftProcessesTitle:{"count":2}',
        body: "leftProcessesBody",
        dedupeKey: "left-processes:left:12,left:9",
      }),
      expect.anything()
    )
  })

  it("raise no notice when there are none, and are not looked for off the desktop", async () => {
    render(<BackgroundTaskInitializer />).unmount()
    await waitFor(() => expect(listUnconfirmedProcesses).toHaveBeenCalledTimes(1))
    tauri = false
    render(<BackgroundTaskInitializer />)
    vaultState = "locked"
    tauri = true
    render(<BackgroundTaskInitializer />)
    expect(listUnconfirmedProcesses).toHaveBeenCalledTimes(1)
    expect(notify).not.toHaveBeenCalled()
  })
})

it("localizes the notice about a Squad whose chat was deleted", () => {
  render(<BackgroundTaskInitializer />)
  const strings = registerBackgroundResultNotifyStrings.mock.calls[0]![0] as {
    handoffLostTitle: (p: { squadName: string }) => string
    handoffLostBody: (p: { memberName?: string }) => string
  }
  expect(strings.handoffLostTitle({ squadName: "Builders" })).toBe(
    'handoffLostTitle:{"squadName":"Builders"}'
  )
  expect(strings.handoffLostBody({})).toBe("handoffLostBody")
  expect(strings.handoffLostBody({ memberName: "Ada" })).toBe(
    'handoffLostBodyFor:{"memberName":"Ada"}'
  )
})

it("starts shared recovery and stops on unmount", () => {
  const { container, unmount } = render(<BackgroundTaskInitializer />)
  expect(container).toBeEmptyDOMElement()
  expect(startBackgroundTaskRecovery).toHaveBeenCalledTimes(1)
  unmount()
  expect(stopRecovery).toHaveBeenCalledTimes(1)
})

it("wires localized settlement copy and unwires on unmount", () => {
  const { unmount } = render(<BackgroundTaskInitializer />)
  const listener = setRendererBackgroundSettleListener.mock.calls[0][0] as (
    ...args: unknown[]
  ) => void
  listener("r1", { kind: "subagent" }, { status: "done" })
  expect(onBackgroundRunSettled).toHaveBeenCalledWith(
    "r1",
    { kind: "subagent" },
    { status: "done" }
  )
  const strings = registerBackgroundResultNotifyStrings.mock.calls[0]![0] as {
    title: (p: { subagentId: string; status: string; elapsed: string }) => string
    body: (p: { runId: string }) => string
  }
  expect(strings.title({ subagentId: "explore", status: "done", elapsed: "3s" })).toContain(
    "doneTitle"
  )
  expect(strings.title({ subagentId: "explore", status: "error", elapsed: "3s" })).toContain(
    "failedTitle"
  )
  expect(strings.body({ runId: "r1" })).toContain("body")
  unmount()
  expect(setRendererBackgroundSettleListener).toHaveBeenLastCalledWith(undefined)
})

it("rebinds after account and runtime target changes and stops when locked", () => {
  const { rerender } = render(<BackgroundTaskInitializer />)
  accountRevision += 1
  rerender(<BackgroundTaskInitializer />)
  expect(stopRecovery).toHaveBeenCalledTimes(1)
  expect(startBackgroundTaskRecovery).toHaveBeenCalledTimes(2)
  targetId = "companion"
  rerender(<BackgroundTaskInitializer />)
  expect(stopRecovery).toHaveBeenCalledTimes(2)
  expect(startBackgroundTaskRecovery).toHaveBeenCalledTimes(3)
  vaultState = "locked"
  rerender(<BackgroundTaskInitializer />)
  expect(stopRecovery).toHaveBeenCalledTimes(3)
  expect(startBackgroundTaskRecovery).toHaveBeenCalledTimes(3)
})

it("does not access the recovery database before an unlocked target exists", () => {
  targetId = undefined
  const { rerender } = render(<BackgroundTaskInitializer />)
  expect(startBackgroundTaskRecovery).not.toHaveBeenCalled()
  targetId = "local"
  vaultState = "locked"
  rerender(<BackgroundTaskInitializer />)
  expect(startBackgroundTaskRecovery).not.toHaveBeenCalled()
})

it("uses the existing translated summary notification", async () => {
  render(<BackgroundTaskInitializer />)
  await startBackgroundTaskRecovery.mock.calls[0][0].onResumed(2)
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'autoResumed:{"count":2}',
        dedupeKey: "background-auto-resume",
      }),
      expect.objectContaining({ personalContext: expect.any(Object) })
    )
  )
})

it("does not notify after the lifecycle has stopped", async () => {
  const { unmount } = render(<BackgroundTaskInitializer />)
  const callback = startBackgroundTaskRecovery.mock.calls[0][0].onResumed
  unmount()
  await callback(1)
  expect(notify).not.toHaveBeenCalled()
})
