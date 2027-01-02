import { renderHook } from "@testing-library/react"
import { DEFAULT_PET_SETTINGS } from "@cognia/plugin-contract/types/pet/index"
import { usePetSkinIntent } from "./use-pet-skin-intent"

it("honors the latest choice across managers before the save completes", async () => {
  const patch = jest.fn()
  const pending = Promise.withResolvers<void>()
  const official = renderHook(() => usePetSkinIntent(DEFAULT_PET_SETTINGS, patch))
  const picker = renderHook(() => usePetSkinIntent(DEFAULT_PET_SETTINGS, () => pending.promise))
  const first = official.result.current.beginImport()
  const save = picker.result.current.select({ skinId: "media" })
  expect(await first.apply({ skinId: "sprite-v2" })).toBe("stored")
  expect(patch).not.toHaveBeenCalled()
  pending.resolve()
  await save
})

it("does not announce an older activation after a new choice during persistence", async () => {
  const pending = Promise.withResolvers<void>()
  const patch = jest.fn().mockReturnValueOnce(pending.promise)
  const { result } = renderHook(() => usePetSkinIntent(DEFAULT_PET_SETTINGS, patch))
  const importing = result.current
    .beginImport()
    .apply({ skinId: "sprite-v2", activeSpritePackId: "nia" })
  await result.current.select({ skinId: "svg" })
  pending.resolve()
  expect(await importing).toBe("stored")
  expect(patch).toHaveBeenLastCalledWith({ skinId: "svg" })
})

it("keeps imports independent of motion updates and reports save failures", async () => {
  const patch = jest.fn()
  const { result, unmount } = renderHook(() => usePetSkinIntent(DEFAULT_PET_SETTINGS, patch))
  const first = result.current.beginImport()
  await result.current.select({ motion: "full" })
  patch.mockRejectedValueOnce(new Error("quota"))
  expect(await first.apply({ skinId: "media" })).toBe("applyFailed")
  const last = result.current.beginImport()
  unmount()
  expect(await last.apply({ skinId: "media" })).toBe("stored")
  expect(patch).toHaveBeenCalledTimes(2)
})
