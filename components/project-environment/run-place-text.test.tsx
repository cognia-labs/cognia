/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import type { RunForecast, SandboxForecast } from "@/lib/sandbox/run-forecast"
import type { RunResult } from "@/lib/sandbox/run-result"

const mockPaired = jest.fn<string | undefined, []>(() => undefined)
jest.mock("@/hooks/companion/use-paired-host-name", () => ({
  usePairedHostName: () => mockPaired(),
}))
const mockTargets = jest.fn()
jest.mock("@/components/devices/execution-host-switcher", () => ({
  ...jest.requireActual("@/components/devices/execution-host-switcher"),
  useExecutionHostTargets: () => mockTargets(),
}))

import { useRunHostName, useRunPlaceText, whereOf } from "./run-place-text"

const box: SandboxForecast = {
  kind: "placed",
  tier: "container",
  image: null,
  imageFrom: "repo-declaration",
  size: "Standard",
  network: "on",
  specDigest: "digest",
  notices: [],
}
const local: RunForecast = { ...box, target: { kind: "local", reason: "requested" } }
const remote: RunForecast = {
  ...box,
  target: { kind: "remote", providerId: "k8s", reason: "default-provider" },
  provider: "Shanghai",
}

const words = (host = { here: false, name: "mac-mini" }) =>
  renderHook(() => useRunPlaceText(host)).result.current

beforeEach(() => {
  mockPaired.mockReturnValue(undefined)
  mockTargets.mockReturnValue({
    hosts: [{ id: "mini", label: "mac-mini" }],
    origin: { kind: "local" },
  })
})

describe("useRunHostName", () => {
  const name = (...args: Parameters<typeof useRunHostName>) =>
    renderHook(() => useRunHostName(...args)).result.current

  it("names the Host the work runs on, which need not be the one in use", () => {
    expect(name().here).toBe(true)
    expect(name({ kind: "remote", hostId: "mini" })).toEqual({ here: false, name: "mac-mini" })
    mockTargets.mockReturnValue({ hosts: [], origin: { kind: "remote", hostId: "companion:t" } })
    expect(name()).toEqual({ here: false, name: "Paired Host" })
    mockPaired.mockReturnValue("studio")
    expect(name()).toEqual({ here: false, name: "studio" })
    expect(name({ kind: "remote", hostId: "gone" }).name).not.toBe("studio")
  })
})

describe("useRunPlaceText", () => {
  it.each<[RunForecast | RunResult, string, string]>([
    [{ kind: "off" }, "Host process on mac-mini", "Runs as a host process on mac-mini"],
    [{ kind: "process" }, "Host process on mac-mini", "Runs as a host process on mac-mini"],
    [local, "Container on mac-mini", "Runs in a container on mac-mini."],
    [{ kind: "sandbox" }, "Container on mac-mini", "Runs in a container on mac-mini."],
    [remote, "Shanghai", "Runs on Shanghai."],
    [{ kind: "sandbox", provider: "k8s" }, "k8s", "Runs on k8s."],
    [box, "Sandbox", "Runs in a sandbox."],
    [{ kind: "starting" }, "Starting", "Starting"],
    [
      { kind: "refused", code: "org_host_process_forbidden", notices: [] },
      "Cannot run",
      "An organization shares this host",
    ],
    [{ kind: "failed", message: "disk" }, "Cannot run", "could not work this out: disk"],
    [
      { kind: "not_started", code: "sandbox_capacity_timeout" },
      "Cannot run",
      "No sandbox capacity freed up",
    ],
    [
      { kind: "not_started", code: "x", message: "why" },
      "Cannot run",
      "The sandbox did not start (x) and the run was not started anywhere else: why",
    ],
    [
      { kind: "fallback", code: "sandbox_fallback_pool_disabled", notices: [] },
      "Host process on mac-mini",
      "without container isolation. Sandboxes are switched off on this host, so it runs outside one.",
    ],
    [
      { kind: "process", fallback: "sandbox_fallback_store_unavailable" },
      "Host process on mac-mini",
      "without container isolation. The host could not read its sandbox records",
    ],
    [
      { kind: "process", fallback: "sandbox_fallback_catalog_unreadable" },
      "Host process on mac-mini",
      "The image catalog could not be read",
    ],
    [
      { kind: "process", fallback: "from_a_newer_host" },
      "Host process on mac-mini",
      "(from_a_newer_host)",
    ],
  ])("%j", (run, place, sentence) => {
    const text = words()
    expect(text.place(run)).toBe(place)
    expect(text.sentence(run)).toContain(sentence)
  })

  it("speaks of this computer when it is the Host", () => {
    const text = words({ here: true, name: "This machine" })
    expect(text.place(local)).toBe("Container on this computer")
    expect(text.sentence({ kind: "off" })).toContain("on this computer")
  })

  it("still says that a Host refused for a reason it has no words for", () => {
    const run = { kind: "refused", code: "from_a_newer_host", notices: [] } as never
    expect(words().sentence(run)).toBe("The Host does not run this (from_a_newer_host).")
    expect(whereOf(run)).toEqual({ kind: "nowhere" })
  })
})
