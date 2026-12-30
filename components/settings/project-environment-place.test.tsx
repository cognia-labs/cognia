import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"

import type { EnvironmentForecastState } from "@/hooks/sandbox/use-environment-forecast"
import type { DriverStatus } from "@/lib/project-environment/environment-client"
import { FOLLOWS_HOST } from "@/lib/project-environment/runtime-selection"
import type { EnvironmentForecast, RunForecast } from "@/lib/sandbox/run-forecast"
import type { EnvironmentCatalogView } from "@/types/sandbox/environment-catalog"
import type {
  ProjectRuntimeSelection,
  RunTarget,
} from "@cognia/plugin-contract/types/project-environment"

import {
  ProjectEnvironmentPlace,
  type ProjectEnvironmentPlaceProps,
} from "./project-environment-place"

const DIGEST = `sha256:${"a".repeat(64)}`
const catalog = {
  poolEnabled: true,
  floor: "container",
  defaultEntryId: "node",
  entries: [
    { id: "node", label: "Node 22", sizeClassIds: ["small", "gpu"] },
    { id: "rust", label: "Rust", sizeClassIds: ["large"] },
  ],
  sizeClasses: [
    { id: "small", label: "Small", cpuMillis: 2000, memoryMib: 4096 },
    { id: "large", label: "Large", cpuMillis: 8000, memoryMib: 16384 },
    { id: "gpu", label: "GPU", cpuMillis: 8000, memoryMib: 16384, gpu: { count: 1 } },
  ],
  egressPresets: [
    { id: "npm", label: "npm" },
    { id: "pypi", label: "PyPI" },
  ],
  bundle: {
    current: { digest: DIGEST, releaseTag: "v2" },
    retained: [{ digest: "sha256:old", releaseTag: "v1" }],
  },
} as unknown as EnvironmentCatalogView
const driver = {
  driver: "docker",
  reachable: true,
  availableTiers: ["container"],
  providers: [
    {
      id: "local",
      driver: "docker",
      remote: false,
      reachable: true,
      availableTiers: ["container"],
    },
    {
      id: "cloud",
      driver: "e2b",
      remote: true,
      isDefault: false,
      reachable: true,
      availableTiers: ["vm"],
    },
    {
      id: "k8s",
      label: "Shanghai",
      driver: "kubernetes",
      remote: true,
      isDefault: true,
      reachable: true,
      availableTiers: ["container", "gvisor"],
    },
  ],
} as unknown as DriverStatus

const off: RunForecast = { kind: "off" }
const box: RunForecast = {
  kind: "placed",
  target: { kind: "local", reason: "attests-tier" },
  tier: "container",
  image: "Node 22",
  imageFrom: "deployment-default",
  size: "Small",
  network: "allowlist",
  specDigest: "digest",
  notices: [],
}
const remote = (providerId: string, provider: string): RunForecast => ({
  ...box,
  target: { kind: "remote", providerId, reason: "requested" },
  provider,
})
const refused = (code: string): RunForecast =>
  ({ kind: "refused", code, notices: [] }) as RunForecast

const PLACES: { target: RunTarget; forecast: RunForecast }[] = [
  { target: { kind: "follow" }, forecast: off },
  { target: { kind: "auto" }, forecast: box },
  { target: { kind: "local" }, forecast: box },
  { target: { kind: "provider", providerId: "cloud" }, forecast: remote("cloud", "cloud") },
  { target: { kind: "provider", providerId: "k8s" }, forecast: remote("k8s", "Shanghai") },
  { target: { kind: "process" }, forecast: off },
]
const DESKTOP = { alwaysOn: false, multiTenant: false }
const ALWAYS = { alwaysOn: true, multiTenant: false }

const says = (
  next: RunForecast,
  over: Partial<EnvironmentForecast> = {}
): EnvironmentForecastState => ({
  forecast: { host: DESKTOP, next, places: PLACES, ...over },
  loading: false,
  refresh: jest.fn(),
})
const runtime = (over: Partial<ProjectRuntimeSelection>): ProjectRuntimeSelection => ({
  ...FOLLOWS_HOST,
  ...over,
})

function show(over: Partial<ProjectEnvironmentPlaceProps> = {}) {
  const onChange = jest.fn()
  render(
    <ProjectEnvironmentPlace
      environment={{ isEnabled: true }}
      onChange={onChange}
      host={{ here: true, name: "This device" }}
      forecast={says(off)}
      catalog={catalog}
      driver={driver}
      {...over}
    />
  )
  return onChange
}
/** Open the select `name` and take the option whose name is `label`. */
function pick(name: string, label: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name, hidden: true }), { key: "ArrowDown" })
  fireEvent.click(screen.getByRole("option", { name: label }))
}
const nextRun = () => screen.getByTestId("environment-next-run")

describe("the five places", () => {
  it("say what each would do on this Host, also the ones that are not chosen", () => {
    show()
    expect(screen.getAllByRole("radio").map((radio) => radio.getAttribute("value"))).toEqual([
      "follow",
      "auto",
      "local",
      "provider",
      "process",
    ])
    expect(screen.getByRole("radio", { name: "Follow the Host" })).toBeChecked()
    expect(
      screen.getByRole("radio", { name: "Container on this computer" })
    ).toHaveAccessibleDescription("Runs in a container on this computer.")
    // One line stands for every remote provider: the one a run would use.
    expect(screen.getByTestId("environment-place-provider")).toHaveTextContent("Runs on Shanghai.")
    expect(screen.queryByTestId("environment-provider")).toBeNull()
  })

  it("name the Host from a device that is not it", () => {
    show({ host: { here: false, name: "mac-mini" } })
    expect(screen.getByRole("radio", { name: "Container on mac-mini" })).toBeInTheDocument()
  })

  it("store the target alone, keeping the rest", () => {
    const onChange = show({
      environment: { isEnabled: true, runtime: runtime({ sizeClassId: "small" }) },
    })
    fireEvent.click(screen.getByRole("radio", { name: "Host process" }))
    expect(onChange).toHaveBeenLastCalledWith(
      runtime({ sizeClassId: "small", target: { kind: "process" } })
    )
    fireEvent.click(screen.getByRole("radio", { name: "Remote provider" }))
    expect(onChange.mock.lastCall[0].target).toEqual({ kind: "provider", providerId: "k8s" })
  })

  it.each([
    ["org_host_process_forbidden", /An organization shares this host/],
    ["host_process_isolation_conflict", /isolation/],
  ])("rule out a process of the Host for %s, and say why", (code, reason) => {
    show({
      forecast: says(box, {
        places: PLACES.map((place) =>
          place.target.kind === "process" ? { ...place, forecast: refused(code) } : place
        ),
      }),
    })
    expect(screen.getByRole("radio", { name: "Host process" })).toBeDisabled()
    expect(screen.getByTestId("environment-place-process")).toHaveTextContent(reason)
  })

  it("keep a place that only fails now selectable, with the reason", () => {
    show({
      forecast: says(off, {
        places: [{ target: { kind: "local" }, forecast: refused("local_container_unavailable") }],
      }),
    })
    expect(screen.getByRole("radio", { name: "Container on this computer" })).toBeEnabled()
    expect(screen.getByTestId("environment-place-local")).toHaveTextContent(/container/i)
  })

  it("offer no remote provider where there is none", () => {
    show({ driver: { ...driver, providers: [] } })
    expect(screen.getByRole("radio", { name: "Remote provider" })).toBeDisabled()
    expect(screen.getByTestId("environment-place-provider")).toHaveTextContent(
      "No remote provider has been added."
    )
  })

  it("change nothing while the page is read-only", () => {
    show({ disabled: true, forecast: { loading: false, refresh: jest.fn() } })
    for (const radio of screen.getAllByRole("radio")) expect(radio).toBeDisabled()
    expect(nextRun()).toHaveTextContent("Not known")
  })
})

describe("a remote provider", () => {
  const chosen = (providerId: string) => ({
    environment: {
      isEnabled: true,
      runtime: runtime({ target: { kind: "provider", providerId } }),
    },
  })

  it("says what it supports before it is saved", () => {
    const onChange = show({ ...chosen("k8s"), forecast: says(remote("k8s", "Shanghai")) })
    const details = within(screen.getByTestId("environment-provider"))
    expect(details.getByText(/Changes that were not committed and pushed/)).toBeInTheDocument()
    expect(details.getByText("Not supported")).toBeInTheDocument()
    expect(details.getByText("They need the Host's own sandbox.")).toBeInTheDocument()
    expect(details.getByText("Container, gVisor")).toBeInTheDocument()
    pick("Provider", "cloud (E2B)")
    expect(onChange.mock.lastCall[0].target).toEqual({ kind: "provider", providerId: "cloud" })
  })

  it("is refused for the Host's own reason when its sandboxes are switched off", () => {
    const poolOff = refused("sandbox_pool_disabled")
    show({
      driver: undefined,
      forecast: says(off, {
        places: PLACES.flatMap(({ target }) =>
          target.kind === "provider"
            ? []
            : [{ target, forecast: target.kind === "process" ? off : poolOff }]
        ),
      }),
    })
    expect(screen.getByRole("radio", { name: "Remote provider" })).toBeDisabled()
    expect(screen.getByTestId("environment-place-provider")).toHaveTextContent(
      "Sandboxes are switched off on this host"
    )
  })

  it("keeps one that the Host lost, so its reason has something to point at", () => {
    show({
      ...chosen("gone"),
      forecast: says(refused("sandbox_provider_unknown"), {
        places: [
          {
            target: { kind: "provider", providerId: "gone" },
            forecast: refused("sandbox_provider_unknown"),
          },
        ],
      }),
    })
    expect(screen.getByRole("combobox", { name: "Provider" })).toHaveTextContent(
      "gone (not on this Host)"
    )
    expect(screen.getByRole("radio", { name: "Remote provider" })).toBeChecked()
  })
})

describe("the container", () => {
  const placed = (over: Partial<ProjectRuntimeSelection> = {}) => ({
    environment: { isEnabled: true, runtime: runtime({ target: { kind: "auto" }, ...over }) },
    forecast: says(box),
  })

  it("is not asked about where a run gets none", () => {
    show()
    expect(screen.queryByRole("combobox", { name: "Image" })).toBeNull()
    expect(screen.queryByTestId("environment-container-more")).toBeNull()
    expect(screen.getByRole("combobox", { name: "Required isolation" })).toBeInTheDocument()
  })

  it("drops a size that the next image may not have", () => {
    const onChange = show(placed({ sizeClassId: "small" }))
    pick("Image", "Rust")
    const stored = onChange.mock.lastCall[0]
    expect(stored.source).toEqual({ kind: "catalog", catalogEntryId: "rust" })
    expect(stored).not.toHaveProperty("sizeClassId")
  })

  describe("from a Dev Container of the repository", () => {
    const PYTHON = ".devcontainer/python/devcontainer.json"
    const found = (...paths: string[]) => ({
      declarations: {
        files: [".cognia/workspace.json", ...paths].map((relativePath) => ({
          path: `/repo/${relativePath}`,
          relativePath,
          file: "devcontainer",
          contents: "{}",
          bytesSha256: "b".repeat(64),
        })),
        searched: [],
      },
    })
    const named = placed({ source: { kind: "devcontainer", path: PYTHON } })
    const image = () => screen.getByRole("combobox", { name: "Image" })

    it("offers every one the Host found, beside the images of the catalog", () => {
      const onChange = show({
        ...placed({ sizeClassId: "small" }),
        ...found(".devcontainer.json", PYTHON),
      })
      fireEvent.keyDown(image(), { key: "ArrowDown" })
      expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
        expect.stringMatching(/^Automatic/),
        "Node 22 (deployment default)",
        "Rust",
        "Dev Container: .devcontainer.json",
        `Dev Container: ${PYTHON}`,
      ])
      fireEvent.click(screen.getByRole("option", { name: `Dev Container: ${PYTHON}` }))
      expect(onChange.mock.lastCall[0].source).toEqual({ kind: "devcontainer", path: PYTHON })
      expect(onChange.mock.lastCall[0]).not.toHaveProperty("sizeClassId")
    })

    it("offers the Host's sizes with it, not those of the default image", () => {
      show({ ...named, ...found(PYTHON) })
      expect(image()).toHaveTextContent(`Dev Container: ${PYTHON}`)
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Size" }), { key: "ArrowDown" })
      expect(screen.getByRole("option", { name: /Large/ })).toBeInTheDocument()
    })

    it("keeps one that this checkout lost, and says so only when that is known", () => {
      show({ ...named, ...found(".devcontainer.json") })
      expect(image()).toHaveTextContent(`${PYTHON} (not in this checkout)`)
      cleanup()
      show(named)
      expect(image()).toHaveTextContent(`Dev Container: ${PYTHON}`)
    })
  })

  it("offers the image's sizes, and a GPU size only by name", () => {
    const onChange = show(placed())
    pick("Size", "Small · 2 vCPU · 4096 MiB")
    expect(onChange.mock.lastCall[0].sizeClassId).toBe("small")
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Size" }), { key: "ArrowDown" })
    expect(screen.getByRole("option", { name: /GPU sandboxes are not available/ })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    expect(screen.queryByRole("option", { name: /Large/ })).toBeNull()
  })

  it("marks an isolation level that nothing here offers, and clears it again", () => {
    const onChange = show(placed({ isolationMinimum: "gvisor" }))
    pick("Required isolation", "None required")
    expect(onChange.mock.lastCall[0]).not.toHaveProperty("isolationMinimum")
    show({ driver: { ...driver, providers: [] } })
    fireEvent.keyDown(screen.getAllByRole("combobox", { name: "Required isolation" })[1], {
      key: "ArrowDown",
    })
    expect(
      screen.getByRole("option", { name: "Virtual machine — not available on this host" })
    ).toBeInTheDocument()
  })

  it("keeps the rarer settings behind a fold", () => {
    const onChange = show(placed({ egressPresetIds: ["npm"] }))
    const more = screen.getByTestId("environment-container-more")
    expect(more).not.toHaveAttribute("open")
    pick("Between runs", "Use a fresh sandbox every time")
    expect(onChange.mock.lastCall[0].lifecycle).toBe("ephemeral")
    pick("Agent bundle", "Stay on v1")
    expect(onChange.mock.lastCall[0].bundlePin).toEqual({ digest: "sha256:old", releaseTag: "v1" })
    fireEvent.click(within(more).getByRole("checkbox", { name: "PyPI", hidden: true }))
    expect(onChange.mock.lastCall[0].egressPresetIds).toEqual(["npm", "pypi"])
    fireEvent.click(within(more).getByRole("checkbox", { name: "npm", hidden: true }))
    expect(onChange.mock.lastCall[0].egressPresetIds).toEqual([])
    fireEvent.click(within(more).getByRole("checkbox", { name: /Every preset/, hidden: true }))
    expect(onChange.mock.lastCall[0]).not.toHaveProperty("egressPresetIds")
  })
})

describe("the next run", () => {
  it("states the place, what it is, and why", () => {
    show({
      environment: { isEnabled: true, runtime: runtime({ target: { kind: "auto" } }) },
      forecast: says(box),
    })
    for (const text of [
      "Runs in a container on this computer.",
      "The Host's own sandbox meets the requirements.",
      "Node 22",
      "Deployment default",
      "Small",
      "Allowlist only",
    ])
      expect(within(nextRun()).getByText(text)).toBeInTheDocument()
  })

  it.each([
    [DESKTOP, off, {}, "the desktop app runs external agents directly"],
    [ALWAYS, box, {}, "an always-on Host uses a sandbox by default"],
    [{ alwaysOn: true, multiTenant: true }, box, {}, "a Host shared by an organization"],
    [DESKTOP, box, { isolationMinimum: "container" as const }, "isolation is required here"],
  ])("explains what following the Host %j means", (host, next, over, rule) => {
    show({
      environment: { isEnabled: true, runtime: runtime(over) },
      forecast: says(next, { host }),
    })
    expect(nextRun()).toHaveTextContent(rule)
  })

  it("stops with the reason, and offers the choice that would run", () => {
    const onChange = show({
      environment: { isEnabled: true, runtime: runtime({ target: { kind: "local" } }) },
      forecast: says(refused("local_container_unavailable")),
    })
    expect(within(nextRun()).getByRole("alert")).toHaveTextContent(/^It stops: .+anywhere else\.$/)
    fireEvent.click(screen.getByRole("button", { name: "Choose automatically instead" }))
    expect(onChange.mock.lastCall[0].target).toEqual({ kind: "auto" })
  })

  it("offers nothing when no other choice would run either", () => {
    const stops = refused("sandbox_pool_disabled")
    show({
      environment: { isEnabled: true, runtime: runtime({ target: { kind: "local" } }) },
      forecast: says(stops, { places: [{ target: { kind: "auto" }, forecast: stops }] }),
    })
    expect(screen.queryByRole("button", { name: /Choose automatically/ })).toBeNull()
  })

  it("adds what differs for unattended runs and for the built-in agent's commands", () => {
    show({
      forecast: says(box, {
        host: ALWAYS,
        unattended: refused("environment_approval_pending"),
        tools: refused("sandbox_task_shell_remote_unsupported"),
      }),
    })
    expect(nextRun()).toHaveTextContent(/Runs that nobody watches .+: .+approv/)
    expect(nextRun()).toHaveTextContent(/Commands of the built-in agent: .+/)
  })

  it("passes on what the Host left out of the sandbox", () => {
    show({
      forecast: says({
        ...box,
        notices: [{ code: "environment_approval_pending" }],
      } as RunForecast),
    })
    expect(screen.getByTestId("environment-next-notices")).toHaveTextContent(/approv/)
  })

  it("is nothing for an environment that is off", () => {
    show({ environment: { isEnabled: false } })
    expect(within(nextRun()).getByRole("alert")).toHaveTextContent("This environment is off.")
    expect(nextRun()).not.toHaveTextContent("How this was chosen")
  })

  it("says that the Host is being asked, and when it does not answer", () => {
    show({ forecast: { loading: true, refresh: jest.fn() } })
    expect(within(nextRun()).getByRole("status")).toHaveTextContent("Asking the Host…")
    show({ forecast: { loading: false, error: "timed out", refresh: jest.fn() } })
    expect(screen.getByText("The Host did not answer: timed out")).toBeInTheDocument()
  })
})
