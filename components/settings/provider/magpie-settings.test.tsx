/** @jest-environment jsdom */
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/lib/magpie/client", () => ({ discoverLocalMagpie: jest.fn() }))
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { discoverLocalMagpie } from "@/lib/magpie/client"
import type { AppSettings } from "@cognia/agent-config-types"
import type { UserProviderSettings } from "@cognia/provider-types/provider"
import { patchProvider, type RowPatch } from "@/lib/settings/provider-mutations"
import { MagpieSettings } from "./magpie-settings"
const discovery = jest.mocked(discoverLocalMagpie)
beforeEach(() => jest.resetAllMocks())

const BASE_URL = "http://127.0.0.1:18995/v1"
const magpie = (patch: Partial<UserProviderSettings> = {}): UserProviderSettings => ({
  providerId: "magpie",
  enabled: true,
  defaultModel: "a",
  baseURL: BASE_URL,
  apiKey: "magpie-cognia",
  ...patch,
})
/** The settings after what the panel saved is applied to `row`, as the store does it. */
function saved(save: jest.Mock, row: UserProviderSettings | undefined): AppSettings {
  const current = {
    id: "singleton",
    defaultProvider: "magpie",
    defaultModel: row?.defaultModel,
    providerSettings: row ? { magpie: row } : {},
  } as unknown as AppSettings
  const patch = save.mock.calls[0][0] as RowPatch<UserProviderSettings>
  return { ...current, ...patchProvider(current, "magpie", patch) }
}

it("saves a discovered gateway without replacing sibling provider settings", async () => {
  discovery.mockResolvedValue({
    baseURL: "http://127.0.0.1:18995/v1",
    version: "0.1.1318",
    models: [{ id: "native/coder", name: "Native" }],
  })
  const save = jest.fn()
  render(<MagpieSettings onSave={save} />)
  fireEvent.click(screen.getByRole("button", { name: "discover" }))
  await waitFor(() => expect(save).toHaveBeenCalled())
  expect(saved(save, undefined).providerSettings?.magpie).toEqual({
    providerId: "magpie",
    baseURL: "http://127.0.0.1:18995/v1",
    apiKey: "magpie-cognia",
    enabled: true,
    discoveredModels: [{ id: "native/coder", name: "Native" }],
    discoveredModelsLastFetched: expect.any(Number),
    defaultModel: "native/coder",
  })
})

it.each([
  ["lists others", [{ id: "a" }, { id: "b" }, { id: "c" }]],
  ["no longer lists them", [{ id: "b" }]],
  ["answers with none", []],
])(
  "keeps the chosen models, the default and the switch when the gateway %s",
  async (_case, models) => {
    discovery.mockResolvedValue({ baseURL: BASE_URL, version: "test", models })
    const row = magpie({ enabledModels: ["a"] })
    const save = jest.fn()
    render(<MagpieSettings settings={row} onSave={save} />)
    fireEvent.click(screen.getByRole("button", { name: "discover" }))
    await waitFor(() => expect(save).toHaveBeenCalled())

    const next = saved(save, row)
    expect(next.providerSettings?.magpie).toMatchObject({
      enabled: true,
      enabledModels: ["a"],
      defaultModel: "a",
      discoveredModels: models,
    })
    expect(next.defaultProvider).toBe("magpie")
  }
)

it("switches on only what it found a model for", async () => {
  const off = magpie({ enabled: false })
  for (const [models, enabled] of [
    [[], false],
    [[{ id: "a" }], true],
  ] as const) {
    discovery.mockResolvedValue({ baseURL: BASE_URL, version: "test", models: [...models] })
    const save = jest.fn()
    const { unmount } = render(<MagpieSettings settings={off} onSave={save} />)
    fireEvent.click(screen.getByRole("button", { name: "discover" }))
    await waitFor(() => expect(save).toHaveBeenCalled())
    expect(saved(save, off).providerSettings?.magpie.enabled).toBe(enabled)
    unmount()
  }
})

it("shows discovery failure and leaves configured providers untouched", async () => {
  discovery.mockRejectedValue(new Error("Gateway offline"))
  const save = jest.fn()
  render(<MagpieSettings onSave={save} />)
  fireEvent.click(screen.getByRole("button", { name: "discover" }))
  expect(await screen.findByText("Gateway offline")).toBeInTheDocument()
  expect(save).not.toHaveBeenCalled()
})

it("cancels discovery on unmount and never persists its late response", async () => {
  let finish!: (value: Awaited<ReturnType<typeof discoverLocalMagpie>>) => void
  discovery.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve
    })
  )
  const save = jest.fn(),
    view = render(<MagpieSettings onSave={save} />)
  fireEvent.click(screen.getByRole("button", { name: "discover" }))
  const signal = discovery.mock.calls[0][0]!
  view.unmount()
  expect(signal.aborted).toBe(true)
  await act(async () =>
    finish({ baseURL: "http://127.0.0.1:18995/v1", version: "test", models: [] })
  )
  expect(save).not.toHaveBeenCalled()
})

it.each([
  ["another model was chosen", { defaultModel: "b", enabledModels: ["b"] }, true],
  ["another address was typed", { baseURL: "http://127.0.0.1:9/v1" }, false],
  ["another key was typed", { apiKey: "fake-typed" }, false],
])("does not overwrite the row when %s while it ran", async (_case, change, lists) => {
  discovery.mockResolvedValue({ baseURL: BASE_URL, version: "test", models: [{ id: "a" }] })
  const row = magpie()
  const save = jest.fn()
  render(<MagpieSettings settings={row} onSave={save} />)
  fireEvent.click(screen.getByRole("button", { name: "discover" }))
  await waitFor(() => expect(save).toHaveBeenCalled())

  const next = saved(save, { ...row, ...change }).providerSettings?.magpie
  expect(next).toMatchObject(change)
  expect(next?.discoveredModels).toEqual(lists ? [{ id: "a" }] : undefined)
  await waitFor(() => expect(screen.getByRole("button", { name: "discover" })).toBeEnabled())
})
