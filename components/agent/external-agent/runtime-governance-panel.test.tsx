import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

// The split sources, not the generated aggregates: `i18n/messages/*.json` are
// build output shared by every workstream, and these are the files a key is
// actually authored in.
import externalAgentEn from "@/i18n/messages/en/externalAgent.json"
import externalAgentZh from "@/i18n/messages/zh-CN/externalAgent.json"
import { ExternalAgentLifecycleError } from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"
import type { ExternalAgentRuntimeStatus } from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"
import { EXTERNAL_AGENT_VERSION_VERDICTS } from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"

import { RuntimeGovernancePanel } from "./runtime-governance-panel"
import * as runtimeCatalog from "@/lib/ai/agent/external/config/install-catalog"
import { versionVerdictKey } from "@/lib/ai/agent/external/config/runtime-version"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"

/** Presses for "it is installed now". */
jest.mock("./engine-install", () => ({
  EngineInstall: ({
    runtimeId,
    missing,
    recheck,
  }: {
    runtimeId: string
    missing: boolean
    recheck: () => void
  }) => (
    <button type="button" data-missing={missing} onClick={recheck}>
      install {runtimeId}
    </button>
  ),
}))

jest.mock("@/lib/ai/agent/external/config/install-catalog", () => {
  const catalog = jest.requireActual("@/lib/ai/agent/external/config/install-catalog")
  return { ...catalog, findRuntimeById: jest.fn(catalog.findRuntimeById) }
})

// The store is the only thing that decides which runtimes are listed. A small
// one of the same shape, so that a change re-renders the panel as it does live.
jest.mock("@/stores/agent/external-agent-store", () => {
  const { create } = jest.requireActual<typeof import("zustand")>("zustand")
  return { useExternalAgentStore: create(() => ({ agents: {} })) }
})

type Agents = ReturnType<typeof useExternalAgentStore.getState>["agents"]

function setAgents(next: Record<string, unknown>) {
  useExternalAgentStore.setState({ agents: next as Agents })
}

function changeAgent(id: string, change: Record<string, unknown>) {
  const { agents } = useExternalAgentStore.getState()
  act(() => setAgents({ ...agents, [id]: { ...agents[id], ...change } }))
}

function agent(id: string, runtimeId?: string, command?: string) {
  return {
    id,
    name: id,
    runtimeBinding: runtimeId ? { runtimeId, ownership: "system" } : undefined,
    process: command ? { command } : undefined,
  }
}

function status(overrides: Partial<ExternalAgentRuntimeStatus> = {}): ExternalAgentRuntimeStatus {
  return {
    runtimeId: "codex-app-server",
    ownership: "system",
    assessment: {
      runtimeId: "codex-app-server",
      verdict: "supported-uncertified",
      detectedVersion: "1.2.3",
      executablePath: "/usr/local/bin/codex",
      checkedAt: "2026-02-02T00:00:00.000Z",
    },
    referencedBy: ["agent-1"],
    otherProgram: [],
    activeSessionCount: 0,
    ...overrides,
  }
}

function renderPanel(props: Partial<Parameters<typeof RuntimeGovernancePanel>[0]> = {}) {
  return render(
    <NextIntlClientProvider locale="en" messages={{ externalAgent: externalAgentEn }}>
      <RuntimeGovernancePanel hostSupported inspectRuntime={async () => status()} {...props} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  setAgents({})
})

// ---------------------------------------------------------------------------

describe("RuntimeGovernancePanel", () => {
  it("lists only the runtimes the saved agents actually bind to", async () => {
    setAgents({
      "agent-1": agent("agent-1", "codex-app-server"),
      "agent-2": agent("agent-2", "codex-app-server"),
      "agent-3": agent("agent-3"),
    })
    const inspectRuntime = jest.fn(async (runtimeId: string) => status({ runtimeId }))

    renderPanel({ inspectRuntime })

    await waitFor(() => expect(inspectRuntime).toHaveBeenCalledTimes(1))
    // Two agents share one runtime, and the unbound one probes nothing: a probe
    // spawns a process, so listing every catalogued runtime would spend a
    // minute of the user's machine on runtimes they do not use.
    expect(inspectRuntime).toHaveBeenCalledWith("codex-app-server")
    expect(await screen.findByTestId("runtime-row-codex-app-server")).toBeInTheDocument()
  })

  it("uses a flat divided runtime list inside the settings container", async () => {
    setAgents({ "agent-1": agent("agent-1", "codex-app-server") })
    const { container } = renderPanel()
    const row = await screen.findByTestId("runtime-row-codex-app-server")
    expect(screen.getByRole("list")).toHaveClass("divide-y")
    expect(row.tagName).toBe("LI")
    expect(screen.getByRole("heading", { name: externalAgentEn.runtimes.title })).toHaveAttribute(
      "data-detail-heading",
      "runtimes"
    )
    expect(screen.getByRole("heading", { name: externalAgentEn.runtimes.title })).toHaveAttribute(
      "tabindex",
      "-1"
    )
    expect(row).not.toHaveClass("border")
    expect(container.querySelector('[data-slot="card"]')).not.toBeInTheDocument()
    expect(row.querySelector("dl")).toHaveClass("@md/settings-stack:grid-cols-2")
  })

  it("offers to install only what is missing, and asks about that engine alone again", async () => {
    setAgents({
      "agent-1": agent("agent-1", "codex-app-server"),
      "agent-2": agent("agent-2", "droid"),
    })
    let droid: ExternalAgentRuntimeStatus["assessment"]["verdict"] = "missing"
    const inspectRuntime = jest.fn(async (runtimeId: string) => {
      const answer = status({ runtimeId })
      return runtimeId === "droid"
        ? { ...answer, assessment: { ...answer.assessment, verdict: droid } }
        : answer
    })
    renderPanel({ inspectRuntime })

    const install = await screen.findByRole("button", { name: "install droid" })
    expect(install).toHaveAttribute("data-missing", "true")
    expect(screen.getByRole("button", { name: "install codex-app-server" })).toHaveAttribute(
      "data-missing",
      "false"
    )

    droid = "certified"
    await userEvent.click(install)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "install droid" })).toHaveAttribute(
        "data-missing",
        "false"
      )
    )
    expect(inspectRuntime.mock.calls.map(([id]) => id).sort()).toEqual([
      "codex-app-server",
      "droid",
      "droid",
    ])
  })

  it("shows the empty state when nothing is bound", async () => {
    setAgents({ "agent-1": agent("agent-1") })
    const inspectRuntime = jest.fn()

    renderPanel({ inspectRuntime })

    expect(await screen.findByText("No engines to check yet")).toBeInTheDocument()
    expect(inspectRuntime).not.toHaveBeenCalled()
  })

  it("says the device cannot inspect, instead of reporting nothing installed", async () => {
    setAgents({ "agent-1": agent("agent-1", "codex-app-server") })
    const inspectRuntime = jest.fn()

    renderPanel({ hostSupported: false, inspectRuntime })

    expect(await screen.findByTestId("runtime-governance-unsupported")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: externalAgentEn.runtimes.refresh })).toBeDisabled()
    expect(screen.getByTestId("runtime-governance-unsupported")).not.toHaveClass("border")
    // A browser shell has no standing to say a runtime is missing.
    expect(inspectRuntime).not.toHaveBeenCalled()
  })

  it("renders the detected version, range, executable and usage counts", async () => {
    setAgents({
      "agent-1": agent("agent-1", "codex-app-server"),
      "agent-2": agent("agent-2", "codex-app-server"),
    })

    renderPanel({
      inspectRuntime: async () =>
        status({
          assessment: {
            runtimeId: "codex-app-server",
            verdict: "certified",
            detectedVersion: "2.0.0",
            supportedRange: "^2.0.0",
            executablePath: "/opt/codex",
            checkedAt: "2026-02-02T00:00:00.000Z",
          },
          activeSessionCount: 3,
        }),
    })

    expect(await screen.findByText("2.0.0")).toBeInTheDocument()
    expect(screen.getByText("^2.0.0")).toBeInTheDocument()
    expect(screen.getByText("/opt/codex")).toBeInTheDocument()
    expect(screen.getByText("2")).toBeInTheDocument()
    expect(screen.getByText("3")).toBeInTheDocument()
  })

  it("says a version was not detected rather than leaving the field blank", async () => {
    setAgents({ "agent-1": agent("agent-1", "codex-app-server") })

    renderPanel({
      inspectRuntime: async () =>
        status({
          assessment: {
            runtimeId: "codex-app-server",
            verdict: "missing",
            checkedAt: "2026-02-02T00:00:00.000Z",
          },
        }),
    })

    expect(await screen.findByText("Not detected")).toBeInTheDocument()
    expect(screen.getByText("None on record")).toBeInTheDocument()
  })

  it("warns that an unpinned runtime is re-fetched on every start", async () => {
    setAgents({ "agent-1": agent("agent-1", "codex-acp") })

    // Current catalog entries use system executables. Exercise a resolving
    // launch with the adapter's recorded legacy command, without mutating it.
    const entry = runtimeCatalog.findRuntimeById("codex-acp")!
    const legacy = entry.legacyLaunches![0]
    const lookup = jest.mocked(runtimeCatalog.findRuntimeById).mockReturnValue({
      ...entry,
      systemCommand: legacy.command,
      launchArgs: legacy.args,
    })
    try {
      renderPanel({ inspectRuntime: async () => status({ runtimeId: "codex-acp" }) })
      expect(await screen.findByTestId("runtime-unpinned-codex-acp")).toBeInTheDocument()
    } finally {
      lookup.mockImplementation(
        jest.requireActual("@/lib/ai/agent/external/config/install-catalog").findRuntimeById
      )
    }
  })

  it("does not warn about a runtime that launches its own executable", async () => {
    setAgents({ "agent-1": agent("agent-1", "codex-app-server") })

    renderPanel()

    await screen.findByTestId("runtime-row-codex-app-server")
    expect(screen.queryByTestId("runtime-unpinned-codex-app-server")).not.toBeInTheDocument()
  })

  it("keeps the other verdicts when one runtime fails to inspect", async () => {
    setAgents({
      "agent-1": agent("agent-1", "codex-app-server"),
      "agent-2": agent("agent-2", "droid"),
    })

    renderPanel({
      inspectRuntime: async (runtimeId: string) => {
        if (runtimeId === "droid") {
          throw new ExternalAgentLifecycleError("platform_unsupported", "no host")
        }
        return status({ runtimeId })
      },
    })

    expect(await screen.findByTestId("runtime-row-droid")).toHaveTextContent(
      "This agent cannot run on this device."
    )
    expect(screen.getByTestId("runtime-row-codex-app-server")).toBeInTheDocument()
  })

  it("re-checks on demand", async () => {
    setAgents({ "agent-1": agent("agent-1", "codex-app-server") })
    const inspectRuntime = jest.fn(async (runtimeId: string) => status({ runtimeId }))

    renderPanel({ inspectRuntime })
    await waitFor(() => expect(inspectRuntime).toHaveBeenCalledTimes(1))

    await userEvent.click(screen.getByTestId("runtime-governance-refresh"))
    await waitFor(() => expect(inspectRuntime).toHaveBeenCalledTimes(2))
  })

  it("asks each engine once, however far apart the answers arrive", async () => {
    setAgents({
      "agent-1": agent("agent-1", "codex-app-server", "codex"),
      "agent-2": agent("agent-2", "droid", "droid"),
      "agent-3": agent("agent-3", "goose", "goose"),
    })
    const answers = new Map<string, () => void>()
    const inspectRuntime = jest.fn(
      (runtimeId: string) =>
        new Promise<ExternalAgentRuntimeStatus>((resolve) => {
          answers.set(runtimeId, () => resolve(status({ runtimeId })))
        })
    )
    renderPanel({ inspectRuntime })

    for (const [index, runtimeId] of ["codex-app-server", "droid", "goose"].entries()) {
      await act(async () => answers.get(runtimeId)!())
      // What the service does with every answer: write it onto the binding.
      changeAgent(`agent-${index + 1}`, {
        runtimeBinding: { runtimeId, ownership: "system", pinnedVersion: "1.2.3" },
      })
      expect(screen.getByTestId(`runtime-row-${runtimeId}`)).toBeInTheDocument()
    }

    expect(inspectRuntime).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId("runtime-governance-refresh")).toBeEnabled()
  })

  it("does not check again when an agent is renamed", async () => {
    setAgents({ "agent-1": agent("agent-1", "codex-app-server", "codex") })
    const inspectRuntime = jest.fn(async (runtimeId: string) => status({ runtimeId }))
    renderPanel({ inspectRuntime })
    await screen.findByTestId("runtime-row-codex-app-server")

    changeAgent("agent-1", { name: "Renamed" })

    expect(inspectRuntime).toHaveBeenCalledTimes(1)
  })

  it("checks only the engine whose program changed", async () => {
    setAgents({
      "agent-1": agent("agent-1", "codex-app-server", "codex"),
      "agent-2": agent("agent-2", "droid", "droid"),
    })
    const inspectRuntime = jest.fn(async (runtimeId: string) => status({ runtimeId }))
    renderPanel({ inspectRuntime })
    await screen.findByTestId("runtime-row-droid")
    inspectRuntime.mockClear()

    changeAgent("agent-2", { process: { command: "/opt/droid" } })

    await waitFor(() => expect(inspectRuntime).toHaveBeenCalledTimes(1))
    expect(inspectRuntime).toHaveBeenCalledWith("droid")
  })

  it("claims no tested version for an engine on a server", async () => {
    setAgents({ "agent-1": agent("agent-1", "opencode-remote") })
    renderPanel({
      inspectRuntime: async (runtimeId) =>
        status({
          runtimeId,
          ownership: "remote",
          assessment: {
            runtimeId,
            verdict: "not-checked",
            checkedAt: "2026-02-02T00:00:00.000Z",
          },
        }),
    })

    const row = await screen.findByTestId("runtime-row-opencode-remote")
    expect(screen.getByTestId("runtime-verdict-opencode-remote")).toHaveTextContent("Not checked")
    expect(row).not.toHaveTextContent(externalAgentEn.runtimes.verdict.certified)
    expect(row).toHaveTextContent(externalAgentEn.runtimes.guidance.remote)
  })

  it("sends the reader of a damaged managed engine to its own card", async () => {
    setAgents({ "agent-1": agent("agent-1", "deepseek-harness") })
    renderPanel({
      inspectRuntime: async (runtimeId) =>
        status({
          runtimeId,
          ownership: "managed",
          assessment: {
            runtimeId,
            verdict: "unsupported",
            blockingCode: "integrity_failed",
            checkedAt: "2026-02-02T00:00:00.000Z",
          },
        }),
    })

    const row = await screen.findByTestId("runtime-row-deepseek-harness")
    expect(screen.getByTestId("runtime-verdict-deepseek-harness")).toHaveTextContent("Damaged")
    expect(row).toHaveTextContent(externalAgentEn.runtimes.guidance.managed)
    // The card answers this for each profile; one answer here would be wrong.
    expect(row).not.toHaveTextContent(externalAgentEn.runtimes.resumeLabel)
  })

  it.each([
    ["codex-app-server", externalAgentEn.runtimes.resume.native],
    ["aider", externalAgentEn.runtimes.resume["history-replay"]],
    // ACP engines say what they can load only once connected.
    ["cursor-agent", externalAgentEn.runtimes.resume.negotiated],
  ])("says whether %s can continue a closed session, and why", async (runtimeId, answer) => {
    setAgents({ "agent-1": agent("agent-1", runtimeId) })
    renderPanel({ inspectRuntime: async (id) => status({ runtimeId: id }) })
    expect(await screen.findByTestId(`runtime-row-${runtimeId}`)).toHaveTextContent(answer)
    expect(screen.getByTestId(`runtime-guidance-${runtimeId}`)).toHaveTextContent(
      externalAgentEn.runtimes.guidance.system
    )
  })

  it("says when an agent starts another program than the one checked", async () => {
    setAgents({ "agent-1": agent("agent-1", "codex-app-server", "npx") })
    renderPanel({ inspectRuntime: async () => status({ otherProgram: ["agent-1"] }) })
    expect(await screen.findByTestId("runtime-other-program-codex-app-server")).toHaveTextContent(
      "The version above does not describe it."
    )
  })

  it("disables the re-check button when there is nothing to check", async () => {
    setAgents({ "agent-1": agent("agent-1") })
    renderPanel({ inspectRuntime: jest.fn() })

    expect(await screen.findByTestId("runtime-governance-refresh")).toBeDisabled()
  })
})

// --- key coverage ----------------------------------------------------------

describe("verdict message coverage", () => {
  // The verdict labels are looked up with a template key, which `lint:i18n`
  // cannot see. A verdict added to the union without its two strings would
  // render the raw key path to the user.
  it.each(["en", "zh-CN"])("%s has a label and an explanation for every verdict", (locale) => {
    const messages = (locale === "en" ? externalAgentEn : externalAgentZh) as unknown as {
      runtimes: {
        verdict: Record<string, string>
        verdictHelp: Record<string, string>
        ownership: Record<string, string>
        guidance: Record<string, string>
        resume: Record<string, string>
      }
    }
    const { verdict, verdictHelp, ownership, guidance, resume } = messages.runtimes

    const missing: string[] = []
    const keys = [
      ...EXTERNAL_AGENT_VERSION_VERDICTS.map((value) => versionVerdictKey({ verdict: value })),
      versionVerdictKey({ verdict: "unsupported", blockingCode: "integrity_failed" }),
    ]
    for (const key of keys) {
      if (!verdict[key]) missing.push(`verdict.${key}`)
      if (!verdictHelp[key]) missing.push(`verdictHelp.${key}`)
    }
    for (const value of ["managed", "system", "remote"]) {
      if (!ownership[value]) missing.push(`ownership.${value}`)
      if (!guidance[value]) missing.push(`guidance.${value}`)
    }
    for (const value of [
      "native",
      "relaunch-with-session",
      "history-replay",
      "unsupported",
      "negotiated",
    ]) {
      if (!resume[value]) missing.push(`resume.${value}`)
    }
    expect(missing).toEqual([])
  })
})
