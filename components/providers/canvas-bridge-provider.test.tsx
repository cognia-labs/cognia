/**
 * @jest-environment jsdom
 */

import { act, render } from "@testing-library/react"

const disposeCanvas = jest.fn()
const disposeArtifact = jest.fn()
const startCanvas = jest.fn(() => disposeCanvas)
const startArtifact = jest.fn(() => disposeArtifact)

jest.mock("@/lib/canvas/dexie-bridge", () => ({
  __esModule: true,
  startCanvasDexieBridge: () => startCanvas(),
}))
jest.mock("@/lib/artifacts/dexie-bridge", () => ({
  __esModule: true,
  startArtifactDexieBridge: () => startArtifact(),
}))
let monacoLoaderLoaded = false
jest.mock("@/lib/canvas/monaco-loader", () => {
  monacoLoaderLoaded = true
  return {
    __esModule: true,
    configureMonacoLoader: jest.fn(),
  }
})

jest.mock("@/lib/db/schema", () => {
  const listeners = new Set<(next: string, previous: string) => void>()
  let name = "phone"
  let owner = new AbortController()
  return {
    LEGACY_COGNIA_DB_NAME: "legacy",
    activeDatabaseName: () => name,
    activeDatabaseSignal: () => owner.signal,
    onActiveDatabaseChange: (changed: (next: string, previous: string) => void) => {
      listeners.add(changed)
      return () => listeners.delete(changed)
    },
    listeners,
    select(next: string) {
      const previous = name
      name = next
      const old = owner
      owner = new AbortController()
      old.abort()
      for (const notify of [...listeners]) notify(next, previous)
    },
  }
})
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ activeProjectId: null }) },
}))
jest.mock("@/stores/chat", () => ({
  useChatStore: { getState: () => ({ activeSessionId: null }) },
}))
let accountRevision = 0
let locked = false
jest.mock("@/stores/account/account-store", () => ({
  __esModule: true,
  useAccountStore: (selector: (state: { accountRevision: number; locked: boolean }) => unknown) =>
    selector({ accountRevision, locked }),
}))

import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { CanvasBridgeProvider } from "./canvas-bridge-provider"

const { select, listeners } = jest.requireMock("@/lib/db/schema") as {
  select: (next: string) => void
  listeners: Set<unknown>
}

beforeEach(() => {
  accountRevision = 0
  locked = false
  select("phone")
  jest.clearAllMocks()
})

describe("CanvasBridgeProvider", () => {
  it("does not statically import monaco-loader when the module evaluates", () => {
    monacoLoaderLoaded = false
    jest.isolateModules(() => {
      jest.requireActual("./canvas-bridge-provider")
    })
    expect(monacoLoaderLoaded).toBe(false)
  })

  it("starts both bridges on mount", () => {
    render(
      <CanvasBridgeProvider>
        <span>child</span>
      </CanvasBridgeProvider>
    )

    expect(startCanvas).toHaveBeenCalledTimes(1)
    expect(startArtifact).toHaveBeenCalledTimes(1)
  })

  it("renders its children", () => {
    const { getByText } = render(
      <CanvasBridgeProvider>
        <span>child</span>
      </CanvasBridgeProvider>
    )
    expect(getByText("child")).toBeInTheDocument()
  })

  it("restarts both bridges when the account changes", () => {
    // Each account has its own Dexie database. A bridge that kept mirroring
    // across a switch would write one account's rows into another's, and only a
    // restart re-runs hydration against the database selected now.
    const { rerender } = render(
      <CanvasBridgeProvider>
        <span>child</span>
      </CanvasBridgeProvider>
    )
    expect(startArtifact).toHaveBeenCalledTimes(1)
    expect(startCanvas).toHaveBeenCalledTimes(1)

    accountRevision = 1
    rerender(
      <CanvasBridgeProvider>
        <span>child</span>
      </CanvasBridgeProvider>
    )

    expect(disposeArtifact).toHaveBeenCalledTimes(1)
    expect(startArtifact).toHaveBeenCalledTimes(2)
    expect(disposeCanvas).toHaveBeenCalledTimes(1)
    expect(startCanvas).toHaveBeenCalledTimes(2)
  })

  it("unbinds before clearing target data and rehydrates without an account revision", () => {
    const resetArtifacts = jest.fn()
    const stopWatching = useArtifactStore.subscribe(resetArtifacts)
    const baseline = listeners.size
    const { unmount } = render(<CanvasBridgeProvider>{null}</CanvasBridgeProvider>)
    act(() => {
      select("other-host")
    })
    expect(disposeCanvas).toHaveBeenCalledTimes(1)
    expect(disposeArtifact).toHaveBeenCalledTimes(1)
    expect(resetArtifacts).toHaveBeenCalledTimes(1)
    expect(startCanvas).toHaveBeenCalledTimes(2)
    expect(startArtifact).toHaveBeenCalledTimes(2)
    expect(disposeArtifact.mock.invocationCallOrder[0]).toBeLessThan(
      resetArtifacts.mock.invocationCallOrder[0]
    )
    expect(disposeCanvas.mock.invocationCallOrder[0]).toBeLessThan(
      resetArtifacts.mock.invocationCallOrder[0]
    )
    expect(resetArtifacts.mock.invocationCallOrder[0]).toBeLessThan(
      startArtifact.mock.invocationCallOrder[1]
    )
    act(() => {
      select("other-host")
    })
    expect(resetArtifacts).toHaveBeenCalledTimes(1)
    unmount()
    expect(listeners.size).toBe(baseline)
    stopWatching()
  })

  it("binds after an unmounted Host switch without seeding the next database with the previous content", () => {
    const canvas = useArtifactStore.getState().createCanvasDocument({
      sessionId: "s",
      title: "Draft",
      content: "phone only",
      language: "javascript",
      type: "code",
      createdBy: "user",
    })
    const first = render(<CanvasBridgeProvider>{null}</CanvasBridgeProvider>)
    expect(useArtifactStore.getState().canvasDocuments[canvas]?.content).toBe("phone only")
    first.unmount()
    select("phone")
    expect(useArtifactStore.getState().canvasDocuments[canvas]?.content).toBe("phone only")
    select("other-host")
    const onStart = jest.fn(() => useArtifactStore.getState().canvasDocuments)
    startCanvas.mockImplementationOnce(() => {
      onStart()
      return disposeCanvas
    })
    render(<CanvasBridgeProvider>{null}</CanvasBridgeProvider>)
    expect(onStart).toHaveReturnedWith({})
  })

  it("does not attach to the fallback database when the gate remounts while locked", () => {
    locked = true
    select("legacy")
    const view = render(<CanvasBridgeProvider>{null}</CanvasBridgeProvider>)
    expect(startCanvas).not.toHaveBeenCalled()
    expect(startArtifact).not.toHaveBeenCalled()
    locked = false
    select("phone")
    view.rerender(<CanvasBridgeProvider>{null}</CanvasBridgeProvider>)
    expect(startCanvas).toHaveBeenCalledTimes(1)
    expect(startArtifact).toHaveBeenCalledTimes(1)
  })

  it("leaves the fallback database closed during lock and rebinds on unlock", () => {
    render(<CanvasBridgeProvider>{null}</CanvasBridgeProvider>)
    act(() => {
      select("legacy")
    })
    expect(disposeCanvas).toHaveBeenCalledTimes(1)
    expect(disposeArtifact).toHaveBeenCalledTimes(1)
    expect(startCanvas).toHaveBeenCalledTimes(1)
    expect(startArtifact).toHaveBeenCalledTimes(1)
    act(() => {
      select("host")
    })
    expect(startCanvas).toHaveBeenCalledTimes(2)
    expect(startArtifact).toHaveBeenCalledTimes(2)
    expect(disposeCanvas).toHaveBeenCalledTimes(1)
    expect(disposeArtifact).toHaveBeenCalledTimes(1)
  })

  it("keeps Monaco loader unloaded across account switches", () => {
    const { rerender } = render(
      <CanvasBridgeProvider>
        <span>child</span>
      </CanvasBridgeProvider>
    )

    accountRevision = 2
    rerender(
      <CanvasBridgeProvider>
        <span>child</span>
      </CanvasBridgeProvider>
    )

    expect(monacoLoaderLoaded).toBe(false)
  })

  it("disposes both bridges on unmount", () => {
    const { unmount } = render(
      <CanvasBridgeProvider>
        <span>child</span>
      </CanvasBridgeProvider>
    )
    unmount()

    expect(disposeCanvas).toHaveBeenCalledTimes(1)
    expect(disposeArtifact).toHaveBeenCalledTimes(1)
  })
})
