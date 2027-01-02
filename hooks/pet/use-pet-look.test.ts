/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import type { AppSettings } from "@cognia/agent-config-types"

jest.mock("./use-active-live2d-model", () => ({
  useActiveLive2dModel: jest.fn(() => ({ modelId: undefined, row: undefined, coreReady: false })),
}))
jest.mock("./use-active-sprite-pack", () => ({
  useActiveSpritePack: jest.fn(() => ({ row: undefined })),
}))

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { updatePetState, upsertPetBinding } from "@/lib/db/pet"
import { generateBones } from "@/lib/pet/bones/generate"
import { useActiveLive2dModel } from "./use-active-live2d-model"
import { useActiveSpritePack } from "./use-active-sprite-pack"
import { usePetLook } from "./use-pet-look"

const restoreDb = setupDbTestFixture()

beforeEach(async () => {
  await restoreDb()
  jest.mocked(useActiveLive2dModel).mockReturnValue({
    modelId: undefined,
    row: undefined,
    coreReady: false,
  })
  jest.mocked(useActiveSpritePack).mockReturnValue({ row: undefined } as never)
})

const settings = { installUuid: "install-1" } as unknown as AppSettings

describe("usePetLook", () => {
  it("has no look before the settings name an account to seed the bones from", async () => {
    const { result } = renderHook(() => usePetLook({} as AppSettings))
    await waitFor(() => expect(result.current.state).toBeDefined())
    expect(result.current.look).toBeNull()
  })

  it("draws the account's bones with the built-in mascot by default", async () => {
    const { result } = renderHook(() => usePetLook(settings))
    await waitFor(() => expect(result.current.state).toBeDefined())
    expect(result.current.look?.selection).toEqual({ skinId: "svg" })
    expect(result.current.look?.bones.species).toBe(generateBones("install-1").species)
    expect(result.current.state).toMatchObject({ id: "pet", characterId: null })
  })

  it("follows the skin the pet's Character binds", async () => {
    jest.mocked(useActiveSpritePack).mockReturnValue({ row: { id: "pack-1" } } as never)
    await upsertPetBinding({
      characterId: "char-1",
      skin: { skinId: "sprite-v2", packId: "pack-1" },
      updatedAt: 1,
    } as never)
    await updatePetState((current) => ({ ...current, characterId: "char-1" }))
    const { result } = renderHook(() => usePetLook(settings))
    await waitFor(() =>
      expect(result.current.look?.selection).toEqual({ skinId: "sprite-v2", packId: "pack-1" })
    )
  })

  it("degrades a Live2D pick whose runtime is not ready to the SVG mascot", async () => {
    jest.mocked(useActiveLive2dModel).mockReturnValue({
      modelId: "model-1",
      row: undefined,
      coreReady: false,
    })
    const live2d = {
      ...settings,
      petSettings: {
        enabled: true,
        motion: "auto",
        skinId: "live2d",
        activeLive2dModelId: "model-1",
      },
    } as unknown as AppSettings
    const { result } = renderHook(() => usePetLook(live2d))
    await waitFor(() => expect(result.current.look).not.toBeNull())
    expect(result.current.look?.selection).toEqual({ skinId: "svg" })
  })
})

it("distinguishes a requested, missing media pack from the available character override", async () => {
  const media = {
    ...settings,
    petSettings: {
      skinId: "media",
      activeMediaPackId: "mp_missing",
      motion: "auto",
      enabled: true,
    },
  } as AppSettings
  const { result } = renderHook(() => usePetLook(media))
  await waitFor(() =>
    expect(result.current.diagnostics).toContainEqual(
      expect.objectContaining({ code: "assetMissing" })
    )
  )
  expect(result.current.look?.selection).toEqual({ skinId: "svg" })
  expect(result.current.preferred).toEqual({ skinId: "media", packId: "mp_missing" })
  expect(result.current.overridden).toBe(false)
  await act(async () => {
    await upsertPetBinding({ characterId: "c", skin: { skinId: "svg" }, updatedAt: "now" })
    await updatePetState((current) => ({ ...current, characterId: "c" }))
  })
  await waitFor(() => expect(result.current.overridden).toBe(true))
  expect(result.current.diagnostics).toEqual([])
  expect(result.current.requestedSkinId).toBe("svg")
})
