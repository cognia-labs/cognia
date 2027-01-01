/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

let params = new URLSearchParams()
const router = { push: jest.fn(), replace: jest.fn() }
jest.mock("next/navigation", () => ({
  useSearchParams: () => params,
  useRouter: () => router,
}))

jest.mock("sonner", () => ({ toast: { error: jest.fn(), info: jest.fn() } }))

import { toast } from "sonner"

import { FilesBackendError } from "@/lib/files-library/ops"
import { __setPortForTesting } from "@/lib/modules/ports"
import { useFilesLibraryStore } from "@/stores/files-library"
import type { TeamFilesItem, TeamFilesQueries } from "@/types/modules/ports/team-files-queries"
import { useFilesDeepLink } from "./use-files-deep-link"

beforeEach(() => {
  params = new URLSearchParams()
  router.replace.mockClear()
  useFilesLibraryStore.setState({
    section: { kind: "all" },
    lens: "suggested",
    selectedKey: null,
  })
})

it("applies the place, lens and previewed item a link carries", () => {
  params = new URLSearchParams("section=group%3Aimages&tab=favorites&item=image%3Ah1")
  renderHook(() => useFilesDeepLink())
  const state = useFilesLibraryStore.getState()
  expect(state.section).toEqual({ kind: "group", group: "images" })
  expect(state.lens).toBe("favorites")
  expect(state.selectedKey).toBe("image:h1")
  expect(router.replace).not.toHaveBeenCalled()
})

it("rewrites an ADR-0200 ?tab= link to the place it meant", () => {
  params = new URLSearchParams("tab=images")
  renderHook(() => useFilesDeepLink())
  expect(useFilesLibraryStore.getState().section).toEqual({ kind: "group", group: "images" })
  expect(router.replace).toHaveBeenCalledWith("/files?section=group%3Aimages")
})

it("writes the place and lens the person picks, and nothing before that", () => {
  renderHook(() => useFilesDeepLink())
  expect(router.replace).not.toHaveBeenCalled()
  act(() => useFilesLibraryStore.getState().setSection({ kind: "trash" }))
  expect(router.replace).toHaveBeenLastCalledWith("/files?section=trash")
  act(() => useFilesLibraryStore.getState().setLens("mine"))
  expect(router.replace).toHaveBeenLastCalledWith("/files?section=trash&tab=mine")
})

describe("a link to a team file (F08)", () => {
  const item = "team:ws_a:tfe_1"
  const docs = { kind: "team", workspaceId: "ws_a", path: "Docs" } as const
  const file = (extra: Partial<TeamFilesItem> = {}): TeamFilesItem =>
    ({
      kind: "entry",
      workspaceId: "ws_a",
      id: "tfe_1",
      name: "plan.md",
      path: "Docs/plan.md",
      revision: 1,
      version: { id: "v1", byteLength: 1, sha256: "", mediaType: "text/markdown" },
      ...extra,
    }) as TeamFilesItem
  const get = jest.fn<Promise<TeamFilesItem | null>, unknown[]>()
  const follow = async () => {
    params = new URLSearchParams({ section: "team:ws_a:Docs", item })
    const view = renderHook(() => useFilesDeepLink())
    await act(async () => undefined)
    return view
  }

  beforeEach(() => {
    get.mockReset()
    jest.mocked(toast.error).mockClear()
    jest.mocked(toast.info).mockClear()
    __setPortForTesting("team-files-queries", { get } as unknown as TeamFilesQueries)
    useFilesLibraryStore.setState({ search: "old", lens: "mine" })
  })
  afterAll(() => __setPortForTesting("team-files-queries", null))

  it("shows the file in its folder, out of an earlier search and lens", async () => {
    get.mockResolvedValue(file())
    await follow()
    expect(get).toHaveBeenCalledWith({ workspaceId: "ws_a", kind: "entry", id: "tfe_1" })
    expect(useFilesLibraryStore.getState()).toMatchObject({
      section: docs,
      selectedKey: item,
      search: "",
      lens: "suggested",
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("follows a file that was moved since the link was made", async () => {
    get.mockResolvedValue(file({ path: "Plans/2026/plan.md" }))
    await follow()
    expect(useFilesLibraryStore.getState()).toMatchObject({
      section: { ...docs, path: "Plans/2026" },
      selectedKey: item,
    })
  })

  it("says the file is in the Trash, and goes there when asked", async () => {
    get.mockResolvedValue(file({ trashedAt: 5 }))
    await follow()
    expect(useFilesLibraryStore.getState().selectedKey).toBeNull()
    expect(toast.info).toHaveBeenCalledWith("“plan.md” is in the Trash.", expect.anything())
    const { action } = jest.mocked(toast.info).mock.calls[0]![1] as unknown as {
      action: { onClick: () => void }
    }
    act(() => action.onClick())
    expect(useFilesLibraryStore.getState().section).toEqual({ ...docs, path: "", trash: true })
  })

  it("says when the file is gone, and when it could not be looked up", async () => {
    get.mockResolvedValue(null)
    const first = await follow()
    expect(toast.error).toHaveBeenLastCalledWith(
      "The linked file is gone, or you no longer have access to it."
    )
    first.unmount()
    get.mockRejectedValue(new FilesBackendError("team_files_signed_out"))
    await follow()
    expect(toast.error).toHaveBeenLastCalledWith(
      "Could not open the linked file: Sign in to your organization’s account to see team files."
    )
    // It may still be there: the page goes on showing the place the link names.
    expect(useFilesLibraryStore.getState()).toMatchObject({ section: docs, selectedKey: item })
  })

  it("leaves the person where they went while the file was looked up", async () => {
    let answer!: (found: TeamFilesItem) => void
    get.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await follow()
    act(() => useFilesLibraryStore.getState().setSection({ kind: "recent" }))
    await act(async () => answer(file({ path: "Plans/plan.md" })))
    expect(useFilesLibraryStore.getState().section).toEqual({ kind: "recent" })
    expect(toast.error).not.toHaveBeenCalled()
  })
})
