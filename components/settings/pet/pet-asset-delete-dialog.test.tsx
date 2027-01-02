import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { DEFAULT_PET_SETTINGS } from "@cognia/plugin-contract/types/pet/index"
import { PetAssetDeleteDialog } from "./pet-asset-delete-dialog"

const bindings = [
  { characterId: "first", skin: { skinId: "media", packId: "shared" } },
  { characterId: "second", skin: { skinId: "media", packId: "shared" }, species: "fox" },
  { characterId: "third", skin: { skinId: "media", packId: "separate" } },
  { characterId: "fourth", live2dModelId: "model" },
]

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => ({
    characters: ["first", "second", "third", "fourth", "inheriting"].map((id) => ({
      id,
      name: id,
    })),
    bindings,
  }),
}))
jest.mock("@/lib/pet/settings-sync", () => ({
  removePetSkinAsset: (remove: () => Promise<void>) => remove(),
}))

it("names affected characters including those inheriting the default and cancels with Escape", async () => {
  const user = userEvent.setup()
  const remove = jest.fn()
  render(
    <PetAssetDeleteDialog
      selection={{ skinId: "media", packId: "shared" }}
      settings={{ ...DEFAULT_PET_SETTINGS, skinId: "media", activeMediaPackId: "shared" }}
      name="Whale"
      remove={remove}
    >
      <button>Remove</button>
    </PetAssetDeleteDialog>
  )
  const trigger = screen.getByRole("button", { name: "Remove" })
  await user.click(trigger)
  const dialog = await screen.findByRole("alertdialog", { name: /Whale/ })
  expect(dialog).toHaveTextContent(/default skin/i)
  expect(
    within(dialog)
      .getAllByRole("listitem")
      .map((row) => row.textContent)
  ).toEqual(["first", "second", "inheriting"])
  expect(remove).not.toHaveBeenCalled()
  await user.keyboard("{Escape}")
  expect(screen.queryByRole("alertdialog")).toBeNull()
  expect(remove).not.toHaveBeenCalled()
  await user.click(trigger)
  await user.click(screen.getByRole("button", { name: "Delete files" }))
  expect(remove).toHaveBeenCalledTimes(1)
})

it("shows legacy model bindings and keeps a failed removal actionable", async () => {
  const user = userEvent.setup()
  const remove = jest.fn().mockRejectedValueOnce(new Error("quota"))
  render(
    <PetAssetDeleteDialog
      selection={{ skinId: "live2d", modelId: "model" }}
      settings={DEFAULT_PET_SETTINGS}
      name="Model"
      remove={remove}
    >
      <button>Remove</button>
    </PetAssetDeleteDialog>
  )
  await user.click(screen.getByRole("button", { name: "Remove" }))
  expect(screen.getByRole("listitem")).toHaveTextContent("fourth")
  await user.click(screen.getByRole("button", { name: "Delete files" }))
  expect(await screen.findByRole("alert")).toBeVisible()
  expect(screen.getByRole("button", { name: "Delete files" })).toBeEnabled()
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(remove).toHaveBeenCalledTimes(1)
})
