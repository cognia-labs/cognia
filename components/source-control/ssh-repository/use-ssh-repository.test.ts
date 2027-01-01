// As next-intl does, and the shared mock does not: one function per namespace.
jest.mock("next-intl", () => {
  const t = (key: string) => key
  return { useTranslations: () => t }
})
let mockUnavailable: string | null = null
jest.mock("@/lib/terminal/lightweight-ssh-workspace", () => ({
  lightweightSshWorkspaceUnavailable: () => mockUnavailable,
}))
jest.mock("@/lib/terminal/saved-ssh-hosts", () => ({
  useSavedSshHosts: () => [{ id: "box", name: "Build box", host: "box.example" }],
}))
jest.mock("./ssh-scm", () => ({
  createSshScm: jest.fn(() => ({ channel: { remoteRoot: "/srv/app" }, host: {}, service: {} })),
}))
jest.mock("@/lib/workspace/remote-trust", () => ({
  ...jest.requireActual("@/lib/workspace/remote-trust"),
  onRemoteTrustChange: () => () => {},
}))

import { renderHook } from "@testing-library/react"
import { listScmProviders } from "@/lib/scm/provider-registry"
import type { SessionSshWorkspaceBinding } from "@/lib/terminal/ssh-workspace-binding"
import { createSshScm } from "./ssh-scm"
import { useSshRepository } from "./use-ssh-repository"

const binding = (remoteRoot = "/srv/app"): SessionSshWorkspaceBinding => ({
  kind: "ssh",
  profileId: "box",
  remoteRoot,
})
const ids = () => listScmProviders().map((provider) => provider.id)

beforeEach(() => {
  mockUnavailable = null
  ;(createSshScm as jest.Mock).mockClear()
})

describe("useSshRepository", () => {
  it("puts the folder among the repositories for as long as the conversation works there", async () => {
    const { result, rerender, unmount } = renderHook(({ given }) => useSshRepository(given), {
      initialProps: { given: binding() as SessionSshWorkspaceBinding | null },
    })
    expect(result.current).toMatchObject({ binding: binding(), label: "Build box:/srv/app" })
    expect(ids()).toHaveLength(1)
    const [provider] = listScmProviders()
    expect(provider.pluginId).toBeNull()
    await expect(provider.listRepositories(new AbortController().signal)).resolves.toEqual([
      { id: "/srv/app", label: "app", location: "Build box:/srv/app" },
    ])

    // The same folder in a new object is not another connection.
    rerender({ given: binding() })
    expect(createSshScm).toHaveBeenCalledTimes(1)
    expect(listScmProviders()).toEqual([provider])

    rerender({ given: binding("/srv/other") })
    expect(ids()).toHaveLength(1)
    expect(listScmProviders()[0]).not.toBe(provider)

    rerender({ given: null })
    expect(result.current).toBeNull()
    expect(ids()).toEqual([])
    rerender({ given: binding() })
    unmount()
    expect(ids()).toEqual([])
  })

  it("has none where SSH hosts are not reached from", () => {
    mockUnavailable = "remote-host"
    const { result } = renderHook(() => useSshRepository(binding()))
    expect(result.current).toBeNull()
    expect(ids()).toEqual([])
  })
})
