import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { PetMediaPackManager } from "./pet-media-pack-manager"
import {
  readBundledMediaPack,
  BUILTIN_MEDIA_PACKS,
  resolveBundledMediaPack,
  importMediaPack,
  extractMediaPackZip,
  MediaPackImportError,
} from "@/lib/pet/media-packs/import"
import { prepareMediaPackForDesktop } from "@/lib/pet/media-packs/prepare"
import { addPetMediaPack, listPetMediaPacks, deletePetMediaPack } from "@/lib/db/pet-media-packs"
import { DEFAULT_PET_SETTINGS } from "@cognia/plugin-contract/types/pet/index"
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/lib/pet/settings-sync", () => ({
  removePetSkinAsset: (remove: () => Promise<void>) => remove(),
}))
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => unknown) =>
    String(query).includes("listPetBindingsWithCharacters")
      ? { characters: [], bindings: [] }
      : listPetMediaPacks(),
}))
jest.mock("@/lib/db/pet-media-packs", () => ({
  addPetMediaPack: jest.fn(),
  listPetMediaPacks: jest.fn(),
  deletePetMediaPack: jest.fn(),
}))
jest.mock("@/lib/pet/media-packs/import", () => ({
  ...jest.requireActual("@/lib/pet/media-packs/import"),
  readBundledMediaPack: jest.fn(),
  resolveBundledMediaPack: jest.fn(),
  importMediaPack: jest.fn(),
  extractMediaPackZip: jest.fn(),
}))
jest.mock("@/lib/pet/media-packs/prepare", () => ({ prepareMediaPackForDesktop: jest.fn() }))
const asset = {
  id: "mp_whale",
  displayName: "Whale",
  manifest: { clips: { idle: {} } },
  totalBytes: 5,
} as never
beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(listPetMediaPacks).mockReturnValue([] as never)
  jest.mocked(importMediaPack).mockResolvedValue(asset)
  jest.mocked(prepareMediaPackForDesktop).mockResolvedValue(asset)
  jest.mocked(extractMediaPackZip).mockResolvedValue([])
  jest.mocked(addPetMediaPack).mockResolvedValue(asset)
})
it("imports ZIP through validation, native preparation and durable storage, then selects it", async () => {
  const patch = jest.fn()
  render(<PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />)
  const file = new File(["zip"], "whale.zip")
  fireEvent.change(screen.getByLabelText("importZip"), { target: { files: [file] } })
  await waitFor(() =>
    expect(patch).toHaveBeenCalledWith({ skinId: "media", activeMediaPackId: "mp_whale" })
  )
  expect(extractMediaPackZip).toHaveBeenCalledWith(file)
  expect(prepareMediaPackForDesktop).toHaveBeenCalledWith(
    asset,
    undefined,
    expect.objectContaining({ assertActive: expect.any(Function) })
  )
  expect(addPetMediaPack).toHaveBeenCalledWith(asset)
  expect(screen.getByText("installed")).toBeVisible()
})
it("identifies official art from the ZIP contents and never duplicates an installed copy", async () => {
  const official = BUILTIN_MEDIA_PACKS[0]
  jest
    .mocked(resolveBundledMediaPack)
    .mockResolvedValueOnce(official)
    .mockResolvedValueOnce(official)
  const patch = jest.fn()
  const file = new File(["zip"], "local-name.zip")
  const view = render(<PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />)
  const upload = () =>
    fireEvent.change(screen.getByLabelText("importZip"), { target: { files: [file] } })
  upload()
  await waitFor(() =>
    expect(patch).toHaveBeenCalledWith({ skinId: "media", activeMediaPackId: official.id })
  )
  expect(addPetMediaPack).toHaveBeenCalledWith(expect.objectContaining({ id: official.id }))
  jest.mocked(listPetMediaPacks).mockReturnValue([official] as never)
  view.rerender(<PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />)
  upload()
  expect(await screen.findByText("errors.alreadyInstalled")).toBeVisible()
  expect(addPetMediaPack).toHaveBeenCalledTimes(1)
  expect(extractMediaPackZip).toHaveBeenCalledTimes(1)
  expect(patch).toHaveBeenCalledTimes(1)
})
it("distinguishes a failed Blob write from invalid files and never applies the pack", async () => {
  jest.mocked(addPetMediaPack).mockRejectedValueOnce(new DOMException("Blob write", "UnknownError"))
  const patch = jest.fn()
  render(<PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />)
  fireEvent.change(screen.getByLabelText("importZip"), {
    target: { files: [new File(["zip"], "valid.zip")] },
  })
  expect(await screen.findByRole("alert")).toHaveTextContent("errors.storage")
  expect(patch).not.toHaveBeenCalled()
})
it("preserves folder-relative paths and rejects missing files without persisting", async () => {
  jest.mocked(importMediaPack).mockRejectedValue(new MediaPackImportError("missingFiles"))
  const patch = jest.fn(),
    file = new File(["{}"], "pet-manifest.json")
  Object.defineProperty(file, "webkitRelativePath", { value: "Whale/assets/pet-manifest.json" })
  render(<PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />)
  fireEvent.change(screen.getByLabelText("importFolder"), { target: { files: [file] } })
  await screen.findByText("errors.missingFiles")
  expect(importMediaPack).toHaveBeenCalledWith([
    { path: "Whale/assets/pet-manifest.json", blob: file },
  ])
  expect(addPetMediaPack).not.toHaveBeenCalled()
  expect(patch).not.toHaveBeenCalled()
})
it("leaves active selection changes to the confirmed deletion transaction", async () => {
  jest.mocked(listPetMediaPacks).mockReturnValue([asset] as never)
  const patch = jest.fn(),
    user = userEvent.setup()
  const { rerender } = render(
    <PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />
  )
  await user.click(screen.getByRole("button", { name: "activate" }))
  expect(patch).toHaveBeenCalledWith({ skinId: "media", activeMediaPackId: "mp_whale" })
  rerender(
    <PetMediaPackManager
      settings={{ ...DEFAULT_PET_SETTINGS, skinId: "media", activeMediaPackId: "mp_whale" }}
      onPatch={patch}
    />
  )
  await user.click(screen.getByRole("button", { name: "deleteNamed" }))
  expect(deletePetMediaPack).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "confirm" }))
  await waitFor(() => expect(deletePetMediaPack).toHaveBeenCalledWith("mp_whale"))
  expect(patch).toHaveBeenCalledTimes(1)
  expect(patch).toHaveBeenLastCalledWith({ skinId: "media", activeMediaPackId: "mp_whale" })
})

it("can reactivate a remembered pack and does not change another family when deleting it", async () => {
  jest.mocked(listPetMediaPacks).mockReturnValue([asset] as never)
  const patch = jest.fn(),
    user = userEvent.setup()
  render(
    <PetMediaPackManager
      settings={{ ...DEFAULT_PET_SETTINGS, skinId: "live2d", activeMediaPackId: "mp_whale" }}
      onPatch={patch}
    />
  )
  await user.click(screen.getByRole("button", { name: "activate" }))
  expect(patch).toHaveBeenCalledWith({ skinId: "media", activeMediaPackId: "mp_whale" })
  await user.click(screen.getByRole("button", { name: "deleteNamed" }))
  expect(deletePetMediaPack).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "confirm" }))
  await waitFor(() => expect(deletePetMediaPack).toHaveBeenCalledWith("mp_whale"))
  expect(patch).toHaveBeenCalledTimes(1)
})

it("drops a media transcode after the user switches accounts", async () => {
  const { activateAccountDatabase, clearAccountDatabaseSelection } = await import("@/lib/db/schema")
  const gate = Promise.withResolvers<typeof asset>()
  jest.mocked(importMediaPack).mockResolvedValue(asset)
  jest.mocked(prepareMediaPackForDesktop).mockReturnValueOnce(gate.promise)
  const patch = jest.fn()
  render(<PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />)
  fireEvent.change(screen.getByLabelText("importZip"), {
    target: { files: [new File(["zip"], "whale.zip")] },
  })
  await waitFor(() => expect(prepareMediaPackForDesktop).toHaveBeenCalled())
  activateAccountDatabase("acct_pet_media_other")
  try {
    const scope = jest.mocked(prepareMediaPackForDesktop).mock.calls.at(-1)![2]!
    expect(scope).toBeDefined()
    expect(() => scope.assertActive()).toThrow()
    gate.resolve(asset)
    await waitFor(() => expect(screen.getByLabelText("importZip")).toBeEnabled())
    expect(addPetMediaPack).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
  } finally {
    clearAccountDatabaseSelection()
  }
})

it("does not claim activation before persistence, and distinguishes a failed selection", async () => {
  const saved = Promise.withResolvers<void>()
  const patch = jest.fn(() => saved.promise)
  render(<PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />)
  fireEvent.change(screen.getByLabelText("importZip"), {
    target: { files: [new File(["zip"], "whale.zip")] },
  })
  await waitFor(() => expect(patch).toHaveBeenCalled())
  expect(screen.queryByText("installed")).toBeNull()
  saved.reject(new Error("quota"))
  expect(await screen.findByText("applyFailed")).toBeVisible()
  expect(addPetMediaPack).toHaveBeenCalledTimes(1)
})

it("installs without activating if the manager has unmounted", async () => {
  const gate = Promise.withResolvers<typeof asset>()
  jest.mocked(prepareMediaPackForDesktop).mockReturnValueOnce(gate.promise)
  const patch = jest.fn()
  const { unmount } = render(
    <PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />
  )
  fireEvent.change(screen.getByLabelText("importZip"), {
    target: { files: [new File(["zip"], "whale.zip")] },
  })
  await waitFor(() => expect(prepareMediaPackForDesktop).toHaveBeenCalled())
  unmount()
  gate.resolve(asset)
  await waitFor(() => expect(addPetMediaPack).toHaveBeenCalled())
  expect(patch).not.toHaveBeenCalled()
})

it("only fetches bundled art on selection and uses the normal prepare, store and apply path", async () => {
  const patch = jest.fn()
  jest.mocked(readBundledMediaPack).mockResolvedValue(asset)
  render(<PetMediaPackManager settings={DEFAULT_PET_SETTINGS} onPatch={patch} />)
  expect(readBundledMediaPack).not.toHaveBeenCalled()
  expect(screen.getByRole("link", { name: "packDownload" })).toHaveAttribute(
    "href",
    "/pets/luma/luma.zip"
  )
  fireEvent.click(screen.getByRole("button", { name: "bundled" }))
  await waitFor(() =>
    expect(patch).toHaveBeenCalledWith({ skinId: "media", activeMediaPackId: "mp_whale" })
  )
  expect(prepareMediaPackForDesktop).toHaveBeenCalledWith(
    asset,
    undefined,
    expect.objectContaining({ assertActive: expect.any(Function) })
  )
  expect(addPetMediaPack).toHaveBeenCalledWith(asset)
})
