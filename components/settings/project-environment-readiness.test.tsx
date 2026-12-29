import { fireEvent, render, renderHook, screen, within } from "@testing-library/react"

import type { EnvironmentForecast, RunForecast } from "@/lib/sandbox/run-forecast"
import type { SandboxInstances } from "@/lib/sandbox/run-result"

jest.mock("@/components/settings/sandbox-management-panels", () => ({
  SandboxManagementPanels: ({ projectId }: { projectId: string }) => (
    <div data-testid="panels">{projectId}</div>
  ),
}))

import {
  ProjectEnvironmentReadiness,
  useEnvironmentReadiness,
  type EnvironmentReadiness,
  type ProjectEnvironmentReadinessProps,
  type ReadinessInput,
} from "./project-environment-readiness"

const box: RunForecast = {
  kind: "placed",
  target: { kind: "local", reason: "requested" },
  tier: "container",
  image: "Node 22",
  imageFrom: "deployment-default",
  size: "Small",
  network: "on",
  specDigest: "digest",
  notices: [],
}
const refused = {
  kind: "refused",
  code: "org_host_process_forbidden",
  notices: [],
} as RunForecast
const answer = (
  next: RunForecast,
  instances: Partial<SandboxInstances> = {}
): EnvironmentForecast => ({
  host: { alwaysOn: false, multiTenant: false },
  next,
  instances: { running: 0, outdated: 0, waiting: 0, ...instances },
})
const states = (over: Partial<ReadinessInput> = {}) =>
  renderHook(() =>
    useEnvironmentReadiness({
      host: { here: true, name: "This device" },
      notices: [],
      hasSetup: true,
      ...over,
    })
  ).result.current

describe("the working copy", () => {
  it.each([
    ["running", "Setting up", "neutral"],
    ["succeeded", "Ready", "positive"],
    ["failed", "Failed", "critical"],
    ["bypassed", "Skipped", "attention"],
    ["cancelled", "Cancelled", "attention"],
  ] as const)("after a setup that is %s", (status, short, tone) => {
    const setup = { status, startedAt: Date.now() - 60_000 }
    expect(states({ setup }).copy).toMatchObject({ short, tone })
  })

  it("gives the error of a failed setup", () => {
    const setup = { status: "failed" as const, startedAt: 1, completedAt: 2, error: "exit 1" }
    expect(states({ setup }).copy.details).toEqual([
      expect.stringMatching(/^Last setup: /),
      "exit 1",
    ])
  })

  it("tells a setup that never ran from one that has nothing to do", () => {
    expect(states().copy.short).toBe("Not set up")
    expect(states({ hasSetup: false }).copy).toMatchObject({ short: "Not needed", tone: "neutral" })
    // Left out, though: the tools the repository asks for.
    expect(states({ hasSetup: false, notices: ["miseNotApproved"] }).copy.tone).toBe("attention")
    expect(
      states({ setup: { status: "succeeded", startedAt: 1 }, notices: ["miseMissing"] }).copy
    ).toMatchObject({ short: "Ready", tone: "attention" })
  })
})

describe("the image", () => {
  it.each([
    ["none for a process", answer({ kind: "off" }), "Not needed"],
    ["none chosen for a run that stops", answer(refused), "Not decided"],
    ["the one of the next run", answer(box), "Usable"],
    ["unknown without an answer", undefined, "Not known"],
  ])("is %s", (_name, forecast, short) => {
    expect(states({ forecast }).image.short).toBe(short)
  })

  it("is built here for a repository's declaration", () => {
    const build = (status: "building" | "failed", error?: string) => ({
      jobId: "j",
      projectId: "p",
      status,
      ...(error && { error }),
    })
    expect(states({ forecast: answer(box), build: build("building") }).image.short).toBe("Building")
    expect(states({ forecast: answer(box), build: build("failed", "no space") }).image).toEqual({
      short: "Build failed",
      tone: "critical",
      details: ["no space"],
    })
    expect(
      states({ forecast: answer({ ...box, image: null } as RunForecast) }).image.details
    ).toEqual(["Image built on the Host"])
  })

  it("marks a declaration that waits for approval while another image is used", () => {
    const waiting = { ...box, notices: [{ code: "environment_approval_pending" }] } as RunForecast
    const { image } = states({ forecast: answer(waiting) })
    expect(image).toMatchObject({ short: "Usable", tone: "attention" })
    expect(image.details[1]).toMatch(/approv/)
  })
})

describe("the instance", () => {
  it.each<[string, EnvironmentForecast | undefined, string, string]>([
    ["runs", answer(box, { running: 2 }), "Running", "2 are running."],
    ["waits", answer(box, { waiting: 2 }), "Waiting for room", "2 wait for room."],
    ["starts later", answer(box), "Not started", "Starts with the next run."],
    ["is not needed", answer({ kind: "off" }), "Not needed", "Runs directly on the Host."],
  ])("%s", (_name, forecast, short, detail) => {
    expect(states({ forecast }).instance).toMatchObject({ short, details: [detail] })
  })

  it("does not follow from a finished setup", () => {
    const { copy, instance } = states({
      setup: { status: "succeeded", startedAt: 1 },
      forecast: answer(refused),
    })
    expect(copy.tone).toBe("positive")
    expect(instance).toMatchObject({ short: "Will not start", tone: "critical" })
    expect(instance.details[0]).toMatch(/An organization shares this host/)
  })

  it("says how many still have other settings, all of them once no sandbox is next", () => {
    const some = states({ forecast: answer(box, { running: 3, outdated: 2 }) }).instance
    expect(some.tone).toBe("attention")
    expect(some.details[1]).toMatch(/^2 still have the old settings/)
    const all = states({ forecast: answer({ kind: "off" }, { running: 3 }) }).instance
    expect(all.details[1]).toMatch(/^3 still have the old settings/)
  })

  it("says how the last one ended", () => {
    const last = { reason: "oom_killed" as const, endedAtMs: Date.now() - 60_000 }
    expect(states({ forecast: answer(box, { last }) }).instance.details[0]).toMatch(
      /^The last one: Killed for running out of memory \(.+\)\. Starts again with the next run\.$/
    )
  })

  it("is not known while the Host has not said", () => {
    expect(states().instance.short).toBe("Not known")
  })
})

const part = (short: string) => ({ short, tone: "neutral" as const, details: [`${short} detail`] })
const readiness: EnvironmentReadiness = {
  copy: part("Ready"),
  image: part("Usable"),
  instance: part("Running"),
}
function show(over: Partial<ProjectEnvironmentReadinessProps> = {}, runtime: object = {}) {
  const onReview = jest.fn()
  const actions = {
    approve: jest.fn(),
    buildEnvironment: jest.fn(),
    cancelBuild: jest.fn(),
    openPort: jest.fn(),
    closePort: jest.fn(),
    revoke: jest.fn(),
  }
  render(
    <ProjectEnvironmentReadiness
      projectId="app"
      executionRoot="/repo"
      readiness={readiness}
      notices={[]}
      configPending={false}
      runtime={
        {
          loading: false,
          poolEnabled: true,
          approvals: [],
          declaration: { kind: "absent" },
          busy: false,
          portsAvailable: true,
          ...actions,
          ...runtime,
        } as never
      }
      onReview={onReview}
      {...over}
    />
  )
  return { onReview, ...actions }
}

describe("the chapter", () => {
  it("shows the three states apart, the copy with its folder", () => {
    show()
    expect(screen.getByTestId("readiness-copy")).toHaveTextContent("Ready")
    expect(screen.getByTestId("readiness-image")).toHaveTextContent("Usable")
    expect(screen.getByTestId("readiness-instance")).toHaveTextContent("Running")
    expect(screen.getByText("/repo")).toBeInTheDocument()
    expect(screen.queryByTestId("readiness-pending")).toBeNull()
    expect(screen.getByTestId("panels")).toHaveTextContent("app")
  })

  it("leads to where each waiting part is approved", () => {
    const { onReview } = show({ configPending: true, notices: ["miseNotApproved", "miseMissing"] })
    const review = (id: string) => within(screen.getByTestId(id)).queryByRole("button")
    fireEvent.click(review("readiness-config-pending")!)
    fireEvent.click(review("project-environment-notice-miseNotApproved")!)
    expect(onReview.mock.calls).toEqual([["repo-config"], ["provisioning"]])
    // Nothing on this page installs mise.
    expect(review("project-environment-notice-miseMissing")).toBeNull()
  })

  it("opens and closes a forwarded port", () => {
    const port = { projectId: "app", containerId: "c", port: 3000, path: "/p", label: "web" }
    const { openPort, closePort } = show({}, { ports: [port], openedPorts: { "/p": "http://x" } })
    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    fireEvent.click(screen.getByRole("button", { name: "Close connection" }))
    expect(openPort).toHaveBeenCalledWith(port)
    expect(closePort).toHaveBeenCalledWith("/p")
  })

  it("says that ports need the desktop app, and what the Host refused", () => {
    show(
      {},
      {
        ports: [{ projectId: "app", containerId: "c", port: 3000, path: "/p" }],
        portsAvailable: false,
        poolEnabled: false,
        error: "docker is not running",
      }
    )
    expect(screen.getByRole("button", { name: "Open" })).toBeDisabled()
    expect(screen.getByRole("alert")).toHaveTextContent("docker is not running")
    expect(screen.queryByTestId("panels")).toBeNull()
  })
})
