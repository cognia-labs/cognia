/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import type { FoundService } from "@/lib/devices/discovery-view"
import { useSettingsStore } from "@/stores/settings"

import { useModelSources } from "./use-model-sources"

const service = (change: Partial<FoundService> = {}) => ({
  kind: "service" as const,
  key: "k",
  name: "Ollama",
  engine: "ollama",
  models: ["qwen3:8b"],
  address: "http://127.0.0.1:11434",
  origins: [],
  inUse: false,
  ...change,
})
const setProviderConfig = jest.fn(async () => undefined)
const settle = (providerSettings: object, customProviders: object[] = []) =>
  act(() =>
    useSettingsStore.setState({
      providerSettings,
      customProviders,
      setProviderConfig,
    } as never)
  )

beforeEach(() => {
  setProviderConfig.mockClear()
  settle({})
})

it("knows the engines that are on and the custom providers", () => {
  settle(
    {
      ollama: { enabled: true },
      vllm: { enabled: false, baseURL: "http://127.0.0.1:8000" },
      lmstudio: { enabled: true, baseURL: "http://localhost:4321/v1" },
    },
    [{ id: "c", baseURL: "http://192.168.1.5:9000/v1" }]
  )
  const { result } = renderHook(() => useModelSources())
  expect([...result.current.origins].sort()).toEqual([
    "http://127.0.0.1:11434",
    "http://127.0.0.1:4321",
    "http://192.168.1.5:9000",
  ])
})

it("switches the engine on, and stores an address only when it is not the usual one", async () => {
  const { result } = renderHook(() => useModelSources())
  await expect(result.current.add(service())).resolves.toBeNull()
  expect(setProviderConfig).toHaveBeenLastCalledWith("ollama", { enabled: true })
  const address = "http://10.0.0.4:11434"
  await expect(result.current.add(service({ address }) as never)).resolves.toBeNull()
  expect(setProviderConfig).toHaveBeenLastCalledWith("ollama", { enabled: true, baseURL: address })
})

it("offers a second source instead of moving an engine that has an address", async () => {
  const draft = {
    customName: "Ollama",
    baseURL: "http://10.0.0.4:11434/v1",
    customModels: ["qwen3:8b"],
  }
  const second = service({ address: "http://10.0.0.4:11434" }) as never
  settle({ ollama: { enabled: true } })
  const { result } = renderHook(() => useModelSources())
  await expect(result.current.add(second)).resolves.toEqual(draft)
  settle({ ollama: { enabled: false, baseURL: "http://10.0.0.9:11434" } })
  await expect(result.current.add(second)).resolves.toEqual(draft)
  expect(setProviderConfig).not.toHaveBeenCalled()
})

it("starts the form for an engine that Cognia does not name", async () => {
  const { result } = renderHook(() => useModelSources())
  await expect(
    result.current.add(service({ name: "Mine", engine: undefined }) as never)
  ).resolves.toMatchObject({ customName: "Mine", baseURL: "http://127.0.0.1:11434/v1" })
})
