import { act, fireEvent, render, screen } from "@testing-library/react"

import { SandboxPlacementBadge } from "./sandbox-placement-badge"
import { TooltipProvider } from "@/components/ui/tooltip"
import {
  __resetPlacementReportsForTests,
  recordPlacementReport,
  recordTaskDelivery,
  recordWorkspacePublish,
} from "@/lib/sandbox/placement-report"
import {
  __resetRunEnvironmentForTests,
  recordRunEnvironmentOutcome,
} from "@/lib/sandbox/run-environment"
import en from "@/i18n/messages/en/externalAgent.json"
import pe from "@/i18n/messages/en/projectEnvironment.json"

jest.mock("@/lib/project-environment/environment-client", () => ({
  environmentDeliveryList: jest.fn(() => new Promise(() => {})),
}))

jest.mock("@/lib/tauri/events", () => ({
  // No placement channel in this suite: reports are recorded directly.
  onTauriEvent: async () => () => {},
}))

// The agent's last sandboxed run, as the receipts table would hold it.
const lastReceipt: { value: unknown } = { value: undefined }
jest.mock("@/hooks/sandbox/use-sandbox-run-receipts", () => ({
  useLatestSandboxRunReceipt: () => lastReceipt.value,
}))

beforeEach(() => {
  __resetPlacementReportsForTests()
  __resetRunEnvironmentForTests()
  lastReceipt.value = undefined
})

function renderBadge(agentId = "a1", detail?: "tooltip" | "inline") {
  return render(
    <TooltipProvider delayDuration={0}>
      <SandboxPlacementBadge agentId={agentId} detail={detail} />
    </TooltipProvider>
  )
}

async function tooltipText(testId: string): Promise<string> {
  const badge = screen.getByTestId(testId)
  await act(async () => {
    fireEvent.pointerMove(badge)
    fireEvent.focus(badge)
  })
  return (await screen.findAllByRole("tooltip")).map((node) => node.textContent).join("\n")
}

describe("SandboxPlacementBadge", () => {
  // Q39: an agent that never asked for a runtime environment carries no trace
  // of the feature.
  it("renders nothing for an agent that asked for nothing", () => {
    const { container } = renderBadge()
    expect(container).toBeEmptyDOMElement()

    act(() => recordRunEnvironmentOutcome("a1", { kind: "off" }))
    expect(container).toBeEmptyDOMElement()
  })

  it("names the tier the Host attested, and the details it reported", async () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "sandbox",
        image: `ghcr.io/acme/dev@sha256:${"a".repeat(64)}`,
        tier: "gvisor",
        user: "node",
        userRemapped: true,
        bundleReleaseTag: "v1.2.3",
        libc: "musl",
        egressTier: "allowlist",
        egressEnforced: false,
        credentialsMode: "none",
      })
    )
    renderBadge()

    expect(screen.getByTestId("sandbox-placement-sandboxed")).toHaveTextContent("Sandbox · gVisor")
    const text = await tooltipText("sandbox-placement-sandboxed")
    expect(text).toContain(`Image: ghcr.io/acme/dev@sha256:${"a".repeat(64)}`)
    expect(text).toContain("Runs as node, remapped onto the workspace owner")
    expect(text).toContain("Agent bundle: v1.2.3 (musl)")
    // Rule 7: the Step ① egress gap is stated on the run, not implied away,
    // and the credentials line reports that none rode in.
    expect(text).toContain("Network: allowlist, recorded but not enforced")
    expect(text).toContain("Credentials: none")
    // A Host that said nothing about disk gets no disk line.
    expect(text).not.toContain("Root disk")
  })

  // ADR-0269 C8: how the agent's last sandboxed run ended, what it used and
  // how long it waited, from its receipt.
  it("adds the agent's last run from its receipt", async () => {
    lastReceipt.value = {
      id: "a1:1:2",
      agentId: "a1",
      endedAt: 2,
      receivedAt: 2,
      receipt: {
        provider: "local",
        driver: "docker",
        requestedAtMs: 1,
        endedAtMs: 2,
        limits: [{ dimension: "memoryMib", requested: 4096, effective: 4096, enforced: true }],
        wait: { queuedMs: 2500, reason: "ledger", band: "person", dimension: "memoryMib" },
        start: { kind: "new", prepareMs: 4000 },
        usage: {
          peakMemoryMib: { source: "sampled", value: 3900, samples: 7 },
          cpuMs: { source: "exact", value: 1500 },
        },
        exit: { reason: "oom_killed", code: 137 },
        recovery: { files: "workspace_only", agentSession: "agent_protocol", processes: false },
      },
    }
    act(() => recordPlacementReport({ agentId: "a1", kind: "sandbox", tier: "container" }))
    renderBadge()
    const text = await tooltipText("sandbox-placement-sandboxed")
    expect(text).toContain("Last run: Killed for running out of memory (exit 137)")
    expect(text).toContain("Peak memory about 3900 of 4096 MiB, from 7 samples")
    expect(text).toContain("Waited 2.5 s for this Host's share of memory")
  })

  it("states whether the root disk is capped and reports the workspace capacity", async () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "sandbox",
        tier: "container",
        diskMib: 10_240,
        diskEnforced: false,
        workspaceMib: 20_480,
      })
    )
    renderBadge()
    const text = await tooltipText("sandbox-placement-sandboxed")
    expect(text).toContain(
      "Root disk: 10240 MiB, not enforced by this host's container storage driver"
    )
    expect(text).toContain("Workspace capacity: 20480 MiB, reported only")
  })

  // Rule 7: an injected credential is readable by the agent, so only `none`
  // may say the keys were stripped; `gateway-lease` is the single-user Host's
  // name for a managed task's brokered lease.
  it.each([
    ["injected-env", en.placement.tooltip.credentials.injectedEnv],
    ["brokered", en.placement.tooltip.credentials.brokered],
    ["gateway-lease", en.placement.tooltip.credentials.brokered],
    ["none", en.placement.tooltip.credentials.none],
  ] as const)("labels %s credential delivery as such", async (mode, sentence) => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "sandbox",
        tier: "gvisor",
        credentialsMode: mode,
      })
    )
    renderBadge()
    const text = await tooltipText("sandbox-placement-sandboxed")
    expect(text).toContain(sentence)
    if (mode !== "none") expect(text).not.toContain("stripped")
  })

  // ADR-0269: a full provider is a wait with a reason, not a failure.
  it("says where a start waits for capacity and on what", async () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "waiting",
        provider: "cloud",
        wait: {
          provider: "cloud",
          reason: "ledger",
          position: 2,
          dimension: "memoryMib",
          band: "person",
        },
      })
    )
    renderBadge()
    expect(screen.getByTestId("sandbox-placement-waiting")).toHaveTextContent(en.placement.waiting)
    const text = await tooltipText("sandbox-placement-waiting")
    expect(text).toContain("Position 2 in cloud's queue: not enough memory is free.")
    expect(text).toContain(en.placement.waitingTooltip.person)
  })

  it("says when the provider itself is full, with its own words", async () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "waiting",
        wait: { provider: "cloud", reason: "provider_full", detail: "429: concurrency limit" },
      })
    )
    renderBadge()
    const text = await tooltipText("sandbox-placement-waiting")
    expect(text).toContain("cloud reported it is full; the start retries until its queue deadline.")
    expect(text).toContain("429: concurrency limit")
    expect(text).not.toContain(en.placement.waitingTooltip.person)
  })

  it("says a start waits behind earlier ones when nothing is short", async () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "waiting",
        wait: { provider: "cloud", reason: "ledger", position: 3, band: "derived" },
      })
    )
    renderBadge()
    expect(await tooltipText("sandbox-placement-waiting")).toContain(
      "Position 3 in cloud's queue, behind earlier starts."
    )
  })

  // The Host's own driver reports itself as `local`; a persistent runtime at
  // its session bound queues the next session.
  it("names this Host and the session bound for a local wait", async () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "waiting",
        wait: { provider: "local", reason: "ledger", position: 2, dimension: "cpuMillis" },
      })
    )
    renderBadge()
    expect(await tooltipText("sandbox-placement-waiting")).toContain(
      "Position 2 in this Host's queue: not enough CPU is free."
    )
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "waiting",
        wait: { provider: "local", reason: "sessions", position: 1, dimension: "instances" },
      })
    )
    expect(await tooltipText("sandbox-placement-waiting")).toContain(
      "Position 1 for a session on this workspace's runtime: it already serves as many sessions as it may."
    )
  })

  // ADR-0269: a queued start that is refused at its deadline or cancelled
  // must not keep reading as "waiting".
  it("replaces a waiting start that never started with why", async () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "waiting",
        wait: { provider: "cloud", reason: "ledger", position: 1, band: "derived" },
      })
    )
    renderBadge()
    expect(screen.getByTestId("sandbox-placement-waiting")).toBeInTheDocument()

    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "not_started",
        code: "sandbox_capacity_timeout",
        message: "no capacity freed in time (MemoryMib)",
      })
    )
    expect(screen.queryByTestId("sandbox-placement-waiting")).not.toBeInTheDocument()
    expect(screen.getByTestId("sandbox-placement-not-started")).toHaveTextContent(
      en.placement.notStarted
    )
    expect(await tooltipText("sandbox-placement-not-started")).toContain(
      pe.outcome.hostNotStarted.capacityTimeout
    )
  })

  it("names the code and the Host's words for a start that ended some other way", async () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "not_started",
        code: "probe_glibc_too_old",
        message: "glibc 2.17 is older than the required 2.28",
      })
    )
    renderBadge()
    expect(await tooltipText("sandbox-placement-not-started")).toContain(
      "The sandbox did not start (probe_glibc_too_old) and the run was not started anywhere else: glibc 2.17 is older than the required 2.28"
    )
  })

  // A touch screen never opens a tooltip: the position and the reason are
  // written out under the badge instead.
  it("writes the detail out under the badge on a touch layout", () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "waiting",
        wait: {
          provider: "cloud",
          reason: "ledger",
          position: 2,
          dimension: "memoryMib",
          band: "derived",
        },
      })
    )
    renderBadge("a1", "inline")
    expect(screen.getByTestId("sandbox-placement-waiting")).toHaveTextContent(en.placement.waiting)
    expect(screen.getByTestId("sandbox-placement-waiting-detail")).toHaveTextContent(
      "Position 2 in cloud's queue: not enough memory is free."
    )
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument()
  })

  // A Host that did not say whether egress is enforced has not said it is
  // unenforced either.
  it("says nothing about egress when the Host said nothing", async () => {
    act(() =>
      recordPlacementReport({ agentId: "a1", kind: "sandbox", tier: "container", user: "root" })
    )
    renderBadge()
    const text = await tooltipText("sandbox-placement-sandboxed")
    expect(text).not.toContain("Network:")
  })

  it("reads 'Sandbox' when the Host did not name a tier", () => {
    act(() => recordPlacementReport({ agentId: "a1", kind: "sandbox" }))
    renderBadge()
    expect(screen.getByTestId("sandbox-placement-sandboxed")).toHaveTextContent(
      en.placement.sandboxedUntiered
    )
  })

  it("explains a Host fallback in the person's language", async () => {
    act(() =>
      recordPlacementReport({
        agentId: "a1",
        kind: "fallback",
        code: "sandbox_fallback_daemon_unreachable",
      })
    )
    renderBadge()

    expect(screen.getByTestId("sandbox-placement-fallback")).toHaveTextContent(
      en.placement.fallback
    )
    expect(await tooltipText("sandbox-placement-fallback")).toContain(
      pe.outcome.hostFallback.daemonUnreachable
    )
  })

  it("names a fallback code this build has no sentence for", async () => {
    act(() =>
      recordPlacementReport({ agentId: "a1", kind: "fallback", code: "sandbox_fallback_future" })
    )
    renderBadge()
    expect(await tooltipText("sandbox-placement-fallback")).toContain("sandbox_fallback_future")
  })

  // The Host's answer wins: the brain asked, the Host decided.
  it("prefers the Host's answer to the brain's request", () => {
    act(() => {
      recordRunEnvironmentOutcome("a1", {
        kind: "placed",
        placement: { kind: "container", spec: {} as never, isolationMandatory: false },
        notices: [],
      })
      recordPlacementReport({
        agentId: "a1",
        kind: "fallback",
        code: "sandbox_fallback_pool_disabled",
      })
    })
    renderBadge()
    expect(screen.getByTestId("sandbox-placement-fallback")).toBeInTheDocument()
    expect(screen.queryByTestId("sandbox-placement-pending")).not.toBeInTheDocument()
  })

  it("says a sandbox was requested while the Host has not answered", () => {
    act(() =>
      recordRunEnvironmentOutcome("a1", {
        kind: "placed",
        placement: { kind: "container", spec: {} as never, isolationMandatory: false },
        notices: [],
      })
    )
    renderBadge()
    expect(screen.getByTestId("sandbox-placement-pending")).toHaveTextContent(en.placement.pending)
  })

  it("shows a refused environment as a refusal with its reason", async () => {
    act(() =>
      recordRunEnvironmentOutcome("a1", {
        kind: "refused",
        code: "local_container_unavailable",
        notices: [],
      })
    )
    renderBadge()
    expect(screen.getByTestId("sandbox-placement-refused")).toHaveTextContent(en.placement.refused)
    expect(await tooltipText("sandbox-placement-refused")).toContain(
      pe.outcome.refused.localContainerUnavailable
    )
  })

  it("shows the brain's own fallback before the Host reports", () => {
    act(() =>
      recordRunEnvironmentOutcome("a1", {
        kind: "fallback",
        code: "sandbox_fallback_catalog_unreadable",
        notices: [],
      })
    )
    renderBadge()
    expect(screen.getByTestId("sandbox-placement-fallback")).toBeInTheDocument()
  })

  it("marks a placement kind this build does not recognize", () => {
    act(() => recordPlacementReport({ agentId: "a1", kind: "unknown" }))
    renderBadge()
    expect(screen.getByTestId("sandbox-placement-unknown")).toHaveTextContent(en.placement.unknown)
  })

  it("only shows its own agent", () => {
    act(() => recordPlacementReport({ agentId: "a2", kind: "sandbox", tier: "vm" }))
    const { container } = renderBadge("a1")
    expect(container).toBeEmptyDOMElement()
  })

  // ADR-0221: a remote sandbox names where it ran and what became of the work.
  describe("remote sandboxes", () => {
    const remote = {
      agentId: "a1",
      kind: "sandbox" as const,
      tier: "vm" as const,
      provider: "e2b",
      workspace: {
        remoteUrl: "https://github.com/acme/app.git",
        baseRef: "main",
        branch: "cognia/a1",
      },
    }

    it("names the provider, the clone, and that the push comes at the end", async () => {
      renderBadge()
      act(() => recordPlacementReport(remote))
      const badge = screen.getByTestId("sandbox-placement-sandboxed")
      expect(badge).toHaveTextContent("Sandbox on e2b · Virtual machine")
      const text = await tooltipText("sandbox-placement-sandboxed")
      expect(text).toContain("Remote provider: e2b")
      expect(text).toContain("Cloned https://github.com/acme/app.git at main onto cognia/a1")
      expect(text).toContain(en.placement.tooltip.publishPending)
    })

    it("says the work was pushed, with the commit", async () => {
      renderBadge()
      act(() =>
        recordPlacementReport({
          ...remote,
          publish: { branch: "cognia/a1", pushed: true, commit: "b".repeat(40) },
        })
      )
      expect(await tooltipText("sandbox-placement-sandboxed")).toContain(
        `Pushed ${"b".repeat(12)} to cognia/a1`
      )
    })

    it.each([
      [{ pushed: false, code: "nothing_to_publish" }, "No changes to push to cognia/a1"],
      [
        { pushed: false, code: "sandbox_workspace_push_refused", message: "non-fast-forward" },
        "The remote refused the push to cognia/a1: non-fast-forward",
      ],
      [
        { pushed: false, code: "sandbox_workspace_publish_failed", message: "commit failed" },
        "The work was not pushed (sandbox_workspace_publish_failed): commit failed",
      ],
    ])("says what happened when nothing was pushed (%o)", async (publish, line) => {
      renderBadge()
      act(() => recordPlacementReport({ ...remote, publish: { branch: "cognia/a1", ...publish } }))
      expect(await tooltipText("sandbox-placement-sandboxed")).toContain(line)
    })

    it.each([
      [
        {
          pushed: false,
          code: "sandbox_workspace_push_refused",
          message: "non-fast-forward",
          recovery: { bundle: "/data/sandbox-recovery/a1.bundle", commits: 2 },
        },
        "2 commits were saved on the host: /data/sandbox-recovery/a1.bundle",
      ],
      [
        { pushed: false, code: "sandbox_workspace_publish_failed", held: true },
        en.placement.tooltip.publishHeld,
      ],
      [
        { pushed: false, code: "sandbox_workspace_publish_failed", discarded: true },
        en.placement.tooltip.publishDiscarded,
      ],
    ])("says where undelivered work is (%o)", async (publish, line) => {
      renderBadge()
      act(() => recordPlacementReport({ ...remote, publish: { branch: "cognia/a1", ...publish } }))
      expect(await tooltipText("sandbox-placement-sandboxed")).toContain(line)
    })

    it("adds no recovery line when the work was pushed", async () => {
      renderBadge()
      act(() =>
        recordPlacementReport({
          ...remote,
          publish: { branch: "cognia/a1", pushed: true, commit: "b".repeat(40) },
        })
      )
      const text = await tooltipText("sandbox-placement-sandboxed")
      expect(text).not.toContain(en.placement.tooltip.publishHeld)
      expect(text).not.toContain("saved on the host")
    })

    it("adds nothing remote to a local sandbox", async () => {
      renderBadge()
      act(() => recordPlacementReport({ agentId: "a1", kind: "sandbox", tier: "container" }))
      expect(screen.getByTestId("sandbox-placement-sandboxed")).toHaveTextContent(
        "Sandbox · Container"
      )
      const text = await tooltipText("sandbox-placement-sandboxed")
      expect(text).not.toContain("Remote provider")
    })
  })
})

it("shows saved outcome and cleanup state from a durable delivery without a live placement", async () => {
  recordTaskDelivery({
    id: "session",
    agentId: "a1",
    providerId: "e2b",
    instanceId: "box",
    branch: "task/a",
    publishState: "savedBundle",
    cleanupState: "destroyRetrying",
    publish: { pushed: false, recovery: { bundle: "/host/recovery.bundle", commits: 2 } },
    createdAt: 100,
    updatedAt: 200,
    revision: 1,
  })
  renderBadge()
  const text = await tooltipText("sandbox-placement-sandboxed")
  expect(text).toContain("/host/recovery.bundle")
  expect(text).toContain("Instance destruction retrying")
})

it("warns when a publish update could not be persisted without erasing its actual success", async () => {
  recordPlacementReport({
    agentId: "a1",
    kind: "sandbox",
    provider: "e2b",
    publish: { pushed: true, branch: "task/a", commit: "abc" },
  })
  recordWorkspacePublish(
    "a1",
    { pushed: false, code: "sandbox_delivery_store_failed" },
    undefined,
    { code: "sandbox_delivery_store_failed" }
  )
  renderBadge()
  const text = await tooltipText("sandbox-placement-sandboxed")
  expect(text).toContain("Pushed")
  expect(text).toContain("The Host could not save this delivery update")
})
