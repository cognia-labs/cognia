/**
 * @jest-environment jsdom
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

import type { ProxyActiveStatus } from "@/types/network/proxy"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}))

const getProxyRuntimeStatus = jest.fn<Promise<ProxyActiveStatus>, []>()
const applyProxyToRust = jest.fn<Promise<void>, []>()
jest.mock("@/stores/network-proxy", () => ({
  getProxyRuntimeStatus: () => getProxyRuntimeStatus(),
  applyProxyToRust: () => applyProxyToRust(),
}))

const restartSidecar = jest.fn<Promise<void>, []>()
jest.mock("@/lib/native/local-runtime", () => ({
  restartSidecar: () => restartSidecar(),
}))

import {
  NETWORK_PROXY_APPLIED_EVENT,
  NETWORK_PROXY_REFUSED_EVENT,
} from "@/lib/network/proxy-events"
import { STATUS_REFRESH_MS, ProxyApplicationStatus } from "./proxy-application-status"

const READY: ProxyActiveStatus = {
  state: "ready",
  credentialConfigured: false,
  revision: "e-3",
  applications: [],
}

const pending = (): ProxyActiveStatus => ({
  ...READY,
  applications: [
    {
      owner: "agent-runtime",
      update: "process-restart",
      appliedRevision: "e-2",
      state: "restart-pending",
    },
  ],
})

beforeEach(() => {
  getProxyRuntimeStatus.mockReset()
  restartSidecar.mockReset().mockResolvedValue(undefined)
  applyProxyToRust.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  jest.useRealTimers()
})

describe("ProxyApplicationStatus", () => {
  it("renders nothing where no native Host reports owners", async () => {
    getProxyRuntimeStatus.mockResolvedValue({ state: "ready", credentialConfigured: false })
    const { container } = render(<ProxyApplicationStatus />)
    await waitFor(() => expect(screen.queryByText("loading")).not.toBeInTheDocument())
    expect(container).toBeEmptyDOMElement()
  })

  it("says the agent runtime is not running when no owner is registered", async () => {
    getProxyRuntimeStatus.mockResolvedValue(READY)
    render(<ProxyApplicationStatus />)
    expect(await screen.findByText("ownerState.notRunning")).toBeInTheDocument()
    expect(screen.getByText("policy.ready")).toBeInTheDocument()
    expect(screen.queryByText("restart")).not.toBeInTheDocument()
  })

  it("shows a current owner without a restart action", async () => {
    getProxyRuntimeStatus.mockResolvedValue({
      ...READY,
      applications: [
        {
          owner: "agent-runtime",
          update: "process-restart",
          appliedRevision: "e-3",
          state: "current",
        },
      ],
    })
    render(<ProxyApplicationStatus />)
    expect(await screen.findByText("ownerState.current")).toBeInTheDocument()
    expect(screen.queryByText("restart")).not.toBeInTheDocument()
  })

  it("counts running work on an older policy without offering to stop it", async () => {
    const work = (
      owner: "background-job" | "plugin-process",
      state: "current" | "restart-pending"
    ) => ({ owner, update: "next-start" as const, appliedRevision: "e-2", state })
    getProxyRuntimeStatus.mockResolvedValue({
      ...READY,
      applications: [
        work("background-job", "restart-pending"),
        work("background-job", "current"),
        work("plugin-process", "current"),
      ],
    })
    render(<ProxyApplicationStatus />)
    expect(await screen.findByTestId("proxy-owner-background-job")).toHaveTextContent(
      'owner.backgroundJobsownerState.outdatedCount {"outdated":1,"total":2}'
    )
    expect(screen.getByTestId("proxy-owner-plugin-process")).toHaveTextContent(
      'ownerState.currentCount {"total":1}'
    )
    expect(screen.getByText("nextStartHint")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    // The agent engine is a separate row and keeps its own state.
    expect(screen.getByText("ownerState.notRunning")).toBeInTheDocument()
  })

  it("surfaces a blocked policy with its error code", async () => {
    getProxyRuntimeStatus.mockResolvedValue({
      ...READY,
      state: "blocked",
      errorCode: "PROXY_CREDENTIAL_UNAVAILABLE",
    })
    render(<ProxyApplicationStatus />)
    expect(await screen.findByText("policy.blocked")).toBeInTheDocument()
    expect(screen.getByText("PROXY_CREDENTIAL_UNAVAILABLE")).toBeInTheDocument()
  })

  it("reports a read failure instead of a fake state", async () => {
    getProxyRuntimeStatus.mockRejectedValue(new Error("ipc"))
    render(<ProxyApplicationStatus />)
    expect(await screen.findByRole("alert")).toHaveTextContent("unavailable")
  })

  it("restarts a pending agent runtime only after confirmation", async () => {
    getProxyRuntimeStatus.mockResolvedValueOnce(pending()).mockResolvedValue(READY)
    render(<ProxyApplicationStatus />)
    expect(await screen.findByText("ownerState.pending")).toBeInTheDocument()
    expect(screen.getByText("pendingHint")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "restart" }))
    expect(restartSidecar).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: "restartConfirm" }))

    await waitFor(() => expect(restartSidecar).toHaveBeenCalledTimes(1))
    expect(await screen.findByText("ownerState.notRunning")).toBeInTheDocument()
  })

  it("reports a failed restart", async () => {
    getProxyRuntimeStatus.mockResolvedValue(pending())
    restartSidecar.mockRejectedValue(new Error("busy"))
    render(<ProxyApplicationStatus />)
    fireEvent.click(await screen.findByRole("button", { name: "restart" }))
    fireEvent.click(await screen.findByRole("button", { name: "restartConfirm" }))
    expect(await screen.findByText("restartFailed")).toBeInTheDocument()
  })

  it("offers to apply again instead of a restart while the policy is blocked", async () => {
    getProxyRuntimeStatus.mockResolvedValue({ ...pending(), state: "blocked" })
    render(<ProxyApplicationStatus />)
    expect(await screen.findByText("pendingBlockedHint")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "restart" })).not.toBeInTheDocument()

    applyProxyToRust.mockRejectedValueOnce(new Error("still locked"))
    fireEvent.click(screen.getByRole("button", { name: "retry" }))
    await waitFor(() => expect(getProxyRuntimeStatus).toHaveBeenCalledTimes(2))

    getProxyRuntimeStatus.mockResolvedValue(pending())
    fireEvent.click(screen.getByRole("button", { name: "retry" }))
    expect(await screen.findByRole("button", { name: "restart" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "retry" })).not.toBeInTheDocument()
  })

  it("re-reads after a policy was applied or refused, and while it is on screen", async () => {
    jest.useFakeTimers()
    getProxyRuntimeStatus.mockResolvedValue(READY)
    const { unmount } = render(<ProxyApplicationStatus />)
    await act(async () => {})
    expect(getProxyRuntimeStatus).toHaveBeenCalledTimes(1)

    getProxyRuntimeStatus.mockResolvedValue(pending())
    await act(async () => {
      window.dispatchEvent(new Event(NETWORK_PROXY_APPLIED_EVENT))
    })
    expect(screen.getByText("ownerState.pending")).toBeInTheDocument()

    getProxyRuntimeStatus.mockResolvedValue({ ...READY, state: "blocked" })
    await act(async () => {
      window.dispatchEvent(new Event(NETWORK_PROXY_REFUSED_EVENT))
    })
    expect(screen.getByText("policy.blocked")).toBeInTheDocument()

    // A process started and ended without any policy change.
    getProxyRuntimeStatus.mockResolvedValue(READY)
    await act(async () => {
      jest.advanceTimersByTime(STATUS_REFRESH_MS)
    })
    expect(screen.getByText("ownerState.notRunning")).toBeInTheDocument()

    const visibility = jest.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    getProxyRuntimeStatus.mockClear()
    await act(async () => {
      jest.advanceTimersByTime(STATUS_REFRESH_MS * 3)
    })
    expect(getProxyRuntimeStatus).not.toHaveBeenCalled()
    visibility.mockRestore()
    unmount()
    jest.advanceTimersByTime(STATUS_REFRESH_MS)
    expect(getProxyRuntimeStatus).not.toHaveBeenCalled()
  })

  it("does not let an older read overwrite a newer one", async () => {
    let answerFirst: (status: ProxyActiveStatus) => void = () => {}
    getProxyRuntimeStatus
      .mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)))
      .mockResolvedValue({ ...READY, state: "blocked" })
    render(<ProxyApplicationStatus />)
    await act(async () => {
      window.dispatchEvent(new Event(NETWORK_PROXY_REFUSED_EVENT))
    })
    await act(async () => answerFirst(READY))
    expect(screen.getByText("policy.blocked")).toBeInTheDocument()
  })
})
