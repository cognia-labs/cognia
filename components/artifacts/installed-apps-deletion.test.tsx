/**
 * @jest-environment jsdom
 */
import { act, render, renderHook, screen, waitFor } from "@testing-library/react"

import type {
  ArtifactInstallsPort,
  InstalledArtifactRef,
} from "@/types/modules/ports/artifact-installs"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
const portRef: { current: ArtifactInstallsPort | null | undefined } = { current: undefined }
jest.mock("@/hooks/modules/use-port", () => ({ usePort: () => portRef.current }))
jest.mock("@/lib/modules/ports", () => ({ loadPort: jest.fn(async () => portRef.current) }))
import { toast } from "sonner"
import {
  InstalledAppsDeletionNotice,
  useInstalledAppsAffected,
  useInstalledAppsPreview,
  useUninstallAppsBeforeDeletion,
} from "./installed-apps-deletion"

const ref = (installId: string, displayName: string): InstalledArtifactRef => ({
  installId,
  artifactId: `a-${installId}`,
  displayName,
  sessionId: "s1",
})

interface FakePort {
  installs: InstalledArtifactRef[]
  protectedArtifactIds: () => ReadonlySet<string>
  subscribe: (listener: () => void) => () => void
  findInstalls: jest.Mock<Promise<InstalledArtifactRef[]>, [unknown]>
  uninstallForDeletion: jest.Mock<Promise<void>, [readonly string[]]>
  confirmAgentDeletion: jest.Mock
  requestPublish: jest.Mock
  emit: () => void
}

function fakePort(installs: InstalledArtifactRef[]): FakePort {
  const listeners = new Set<() => void>()
  const port: FakePort = {
    installs,
    protectedArtifactIds: () => new Set(port.installs.map((i) => i.artifactId)),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    findInstalls: jest.fn(async (_query: unknown) => port.installs),
    uninstallForDeletion: jest.fn(async (_installIds: readonly string[]) => undefined),
    confirmAgentDeletion: jest.fn(),
    requestPublish: jest.fn(),
    emit: () => listeners.forEach((listener) => listener()),
  }
  return port
}

beforeEach(() => {
  portRef.current = undefined
  ;(toast.error as jest.Mock).mockClear()
})

describe("useInstalledAppsAffected", () => {
  it.each(["reopen", "refresh", "replace"])("invalidates the last answer on %s", async (reason) => {
    const port = fakePort([])
    portRef.current = port as unknown as ArtifactInstallsPort
    const { result, rerender } = renderHook(
      (open) => useInstalledAppsPreview(open ? { projectId: "same", sessionIds: [] } : null),
      { initialProps: true }
    )
    await waitFor(() => expect(result.current).toEqual([]))
    const next = reason === "replace" ? fakePort([]) : port
    let resolve!: (installs: InstalledArtifactRef[]) => void
    next.findInstalls.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    if (reason === "refresh") act(() => port.emit())
    else {
      if (reason === "reopen") rerender(false)
      portRef.current = next as unknown as ArtifactInstallsPort
      rerender(true)
    }
    expect(result.current).toBeUndefined()
    const installs = [ref("new", "New app")]
    await act(async () => resolve(installs))
    expect(result.current).toEqual(installs)
  })

  it("distinguishes pending and failed queries from an empty confirmation", async () => {
    const port = fakePort([])
    portRef.current = port as unknown as ArtifactInstallsPort
    port.findInstalls.mockRejectedValueOnce(new Error("offline"))
    const { result, rerender } = renderHook(
      ({ id }) => useInstalledAppsPreview({ projectId: id, sessionIds: [] }),
      { initialProps: { id: "a" } }
    )
    expect(result.current).toBeUndefined()
    await waitFor(() => expect(result.current).toBeNull())
    rerender({ id: "b" })
    await waitFor(() => expect(result.current).toEqual([]))
  })

  it("asks nothing while closed or without a provider", async () => {
    portRef.current = null
    const { result } = renderHook(() => useInstalledAppsAffected({ sessionIds: ["s1"] }))
    expect(result.current).toEqual([])
    const port = fakePort([ref("i1", "Todos")])
    portRef.current = port as unknown as ArtifactInstallsPort
    const closed = renderHook(() => useInstalledAppsAffected(null))
    expect(closed.result.current).toEqual([])
    expect(port.findInstalls).not.toHaveBeenCalled()
  })

  it("lists the apps the deletion reaches and follows install changes", async () => {
    const port = fakePort([ref("i1", "Todos")])
    portRef.current = port as unknown as ArtifactInstallsPort
    const { result } = renderHook(() => useInstalledAppsAffected({ sessionIds: ["s1"] }))
    await waitFor(() => expect(result.current.map((i) => i.installId)).toEqual(["i1"]))
    expect(port.findInstalls).toHaveBeenCalledWith({ sessionIds: ["s1"] })
    port.installs = []
    act(() => port.emit())
    await waitFor(() => expect(result.current).toEqual([]))
  })

  it("never shows one query's answer for another", async () => {
    const port = fakePort([ref("i1", "Todos")])
    portRef.current = port as unknown as ArtifactInstallsPort
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useInstalledAppsAffected({ artifactIds: [id] }),
      { initialProps: { id: "a" } }
    )
    await waitFor(() => expect(result.current).toHaveLength(1))
    port.findInstalls.mockImplementationOnce(() => new Promise(() => undefined))
    rerender({ id: "b" })
    expect(result.current).toEqual([])
  })
})

describe("InstalledAppsDeletionNotice", () => {
  it("renders nothing when no app is affected", () => {
    const { container } = render(<InstalledAppsDeletionNotice installs={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("names every app, as an alert or inline", () => {
    const installs = [ref("i1", "Todos"), ref("i2", "Budget")]
    const { rerender } = render(<InstalledAppsDeletionNotice installs={installs} />)
    expect(screen.getByRole("alert")).toHaveTextContent('title:{"count":2}')
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Todos", "Budget"])
    rerender(<InstalledAppsDeletionNotice installs={installs} variant="inline" />)
    expect(screen.getByTestId("installed-apps-deletion-notice")).toHaveTextContent(
      'inline:{"count":2,"names":"Todos, Budget"}'
    )
  })
})

describe("useUninstallAppsBeforeDeletion", () => {
  it("uninstalls each named app, and names the ones that failed", async () => {
    const port = fakePort([])
    port.uninstallForDeletion.mockImplementation(async (ids: readonly string[]) => {
      if (ids[0] === "i2") throw new Error("busy")
    })
    portRef.current = port as unknown as ArtifactInstallsPort
    const { result } = renderHook(() => useUninstallAppsBeforeDeletion())
    await result.current([ref("i1", "Todos"), ref("i2", "Budget")])
    expect(port.uninstallForDeletion.mock.calls).toEqual([[["i1"]], [["i2"]]])
    expect(toast.error).toHaveBeenCalledWith('uninstallFailed:{"count":1,"names":"Budget"}')
  })

  it("does nothing without apps or without a provider", async () => {
    portRef.current = null
    const { result } = renderHook(() => useUninstallAppsBeforeDeletion())
    await expect(result.current([ref("i1", "Todos")])).resolves.toBeUndefined()
    await expect(result.current([])).resolves.toBeUndefined()
    expect(toast.error).not.toHaveBeenCalled()
  })
})
