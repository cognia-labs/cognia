import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => toastError(...args) },
}))

import type { UseHostUpdateDeps } from "@/hooks/remote-host/use-host-update"
import type { DeviceRow } from "@/lib/devices/types"
import {
  HostUpdateUnsupportedError,
  HostUpdateVersionCheckUnsupportedError,
  type HostUpdateStatus,
} from "@/lib/remote-host/host-update"

import { HostUpdatesSection } from "./host-updates-section"

const row = {
  ref: "host:mini",
  kind: "remote-host",
  label: "Mac mini",
  hostId: "mini",
} as DeviceRow

const status = (overrides: Partial<HostUpdateStatus> = {}): HostUpdateStatus => ({
  install: "native",
  currentVersion: "1.4.0",
  channel: "stable",
  autoUpdate: true,
  phase: "available",
  available: { version: "1.5.0", criticality: "routine" },
  installRequested: false,
  ...overrides,
})

function renderSection(answer: HostUpdateStatus, deps: UseHostUpdateDeps = {}) {
  const read = async () => answer
  return render(<HostUpdatesSection row={row} deps={{ read, ...deps }} />)
}

beforeEach(() => toastError.mockReset())

describe("HostUpdatesSection", () => {
  it("shows the version, the release on offer, and lets the owner update now", async () => {
    const install = jest.fn(async () =>
      status({
        installRequested: true,
        phase: "waiting-for-idle",
        waitingFor: { activeRuns: 2, jobs: 1, workerSlots: 0, mutations: 0, adminLeases: 0 },
      })
    )
    renderSection(status(), { install })
    expect(await screen.findByTestId("host-updates-version")).toHaveTextContent("1.4.0")
    expect(screen.getByTestId("host-updates-phase")).toHaveTextContent("1.5.0")
    await userEvent.click(screen.getByTestId("host-updates-install"))
    expect(install).toHaveBeenCalledWith("mini")
    // Waiting for idle names what it waits for, and offers no second install.
    expect(await screen.findByTestId("host-updates-waiting")).toHaveTextContent("2")
    expect(screen.queryByTestId("host-updates-install")).toBeNull()
  })

  it("turns automatic updates off and reports a refusal", async () => {
    const configure = jest.fn(async () => {
      throw new Error("an update is being verified")
    })
    renderSection(status(), { configure })
    await userEvent.click(await screen.findByTestId("host-updates-auto"))
    expect(configure).toHaveBeenCalledWith("mini", { autoUpdate: false })
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(String(toastError.mock.calls[0][0])).toContain("an update is being verified")
  })

  it("says why a host cannot update itself, and offers no update", async () => {
    renderSection(status({ install: "unmanaged", unmanagedReason: "not-installed" }))
    expect(await screen.findByTestId("host-updates-unmanaged")).toHaveAttribute(
      "data-reason",
      "not-installed"
    )
    expect(screen.queryByTestId("host-updates-install")).toBeNull()
    expect(screen.getByTestId("host-updates-auto")).toBeDisabled()
  })

  it("reports how the last update ended and a failed check", async () => {
    renderSection(
      status({
        phase: "idle",
        available: undefined,
        lastError: "no catalog is published for the beta channel",
        lastOutcome: {
          attemptId: "a",
          from: "1.4.0",
          to: "1.5.0",
          result: "rolled-back",
          reason: "its server refused its brain",
          atMs: Date.now() - 60_000,
        },
      })
    )
    expect(await screen.findByTestId("host-updates-outcome")).toHaveTextContent(
      "its server refused its brain"
    )
    expect(screen.getByTestId("host-updates-error")).toHaveTextContent("no catalog")
  })

  it("says a rollback that could not be proved apart from a rolled-back update", async () => {
    renderSection(
      status({
        phase: "rolling-back",
        available: undefined,
        trial: { from: "1.4.0", to: "1.5.0", deadlineMs: Date.now() + 60_000 },
        lastOutcome: {
          attemptId: "a",
          from: "1.4.0",
          to: "1.5.0",
          result: "rollback-failed",
          reason: "restarting the previous version failed: image not found",
          atMs: Date.now() - 60_000,
        },
      })
    )
    const outcome = await screen.findByTestId("host-updates-outcome")
    expect(outcome).toHaveTextContent("could not be rolled back")
    expect(outcome).toHaveTextContent("image not found")
    expect(screen.getByTestId("host-updates-phase")).toHaveAttribute("data-phase", "rolling-back")
    expect(screen.getByTestId("host-updates-phase")).toHaveTextContent(
      "Going back from version 1.5.0 to 1.4.0"
    )
    expect(screen.queryByTestId("host-updates-install")).toBeNull()
  })

  it("says an automatic update waits for a brain that is not connected", async () => {
    renderSection(
      status({
        phase: "waiting-for-idle",
        installRequested: true,
        waitingFor: {
          activeRuns: 0,
          jobs: 0,
          workerSlots: 0,
          mutations: 0,
          adminLeases: 0,
          brainUnavailable: true,
        },
      })
    )
    expect(await screen.findByTestId("host-updates-waiting")).toHaveTextContent(
      "its brain is not connected"
    )
  })

  it("shows the vulnerability scan an image release was signed with", async () => {
    renderSection(
      status({
        install: "compose",
        available: {
          version: "1.5.0",
          criticality: "routine",
          vulnerabilityScan: {
            scannedAt: "2026-12-01T00:00:00Z",
            scanner: "grype 0.87.0",
            failOn: "high",
            findings: { critical: 0, high: 1, medium: 2, low: 3, unknown: 0 },
            waivers: [
              {
                id: "CVE-2026-0001",
                reason: "the vulnerable code is not built",
                expires: "2027-01-01",
              },
            ],
          },
        },
      })
    )
    const scan = await screen.findByTestId("host-updates-scan")
    expect(scan).toHaveTextContent("grype 0.87.0")
    expect(scan).toHaveTextContent("0 critical, 1 high, 2 medium, 3 low")
    expect(scan).toHaveTextContent("Releases with high or worse vulnerabilities")
    expect(screen.getByTestId("host-updates-scan-waiver")).toHaveTextContent(
      "Waived CVE-2026-0001 until 2027-01-01: the vulnerable code is not built"
    )
  })

  it("shows no scan for a release that has none", async () => {
    renderSection(status())
    await screen.findByTestId("host-updates-phase")
    expect(screen.queryByTestId("host-updates-scan")).toBeNull()
  })

  it("explains a refusal over the image's build provenance in its own words", async () => {
    renderSection(
      status({
        install: "compose",
        lastError:
          "the deploy agent refused: provenance_mismatch: it was built from 0000, not the release's 3f2a",
        lastErrorCode: "provenance_mismatch",
      })
    )
    const error = await screen.findByTestId("host-updates-error")
    expect(error).toHaveAttribute("data-code", "provenance_mismatch")
    expect(error).toHaveTextContent("does not say that Cognia's release workflow built it")
    expect(error).toHaveTextContent("Details: the deploy agent refused: provenance_mismatch")
  })

  it("names a host from before self-update", async () => {
    const tooOld = async (): Promise<HostUpdateStatus> => {
      throw new HostUpdateUnsupportedError()
    }
    render(<HostUpdatesSection row={row} deps={{ read: tooOld }} />)
    expect(await screen.findByTestId("host-updates-unsupported")).toBeInTheDocument()
  })

  it("prompts for explicit confirmation before falling back to legacy host install (HU-04)", async () => {
    const install = jest.fn(async () => {
      throw new HostUpdateVersionCheckUnsupportedError()
    })
    const installLegacy = jest.fn(async () =>
      status({ installRequested: true, phase: "waiting-for-idle" })
    )
    render(
      <HostUpdatesSection row={row} deps={{ read: async () => status(), install, installLegacy }} />
    )
    const btn = await screen.findByTestId("host-updates-install")
    fireEvent.click(btn)
    expect(await screen.findByTestId("host-updates-legacy-dialog")).toBeInTheDocument()
    expect(installLegacy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("host-updates-legacy-confirm"))
    await waitFor(() => expect(installLegacy).toHaveBeenCalledWith("mini"))
  })
})
