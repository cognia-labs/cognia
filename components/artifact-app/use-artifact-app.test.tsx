/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

import type { ArtifactAppInstall } from "@/types/artifact-app/install"

const view: { current: readonly ArtifactAppInstall[] | null } = { current: null }
const listeners = new Set<() => void>()
jest.mock("@/lib/artifact-app/installs", () => ({
  currentInstalls: () => view.current,
  startInstallTracking: jest.fn(),
  subscribeInstalls: (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
}))
jest.mock("@/hooks/data/use-client-live-query", () => ({
  useClientLiveQuery: (_query: unknown, _deps: unknown[], initial: unknown) => initial,
}))
import { startInstallTracking } from "@/lib/artifact-app/installs"
import { ArtifactPublishError } from "@/lib/artifacts/publications"
import { ArtifactAppError } from "@/lib/artifact-app/operations"
import {
  artifactAppErrorKey,
  useArtifactAppInstall,
  useArtifactAppInstalls,
} from "./use-artifact-app"

const install = { installId: "i1", artifactId: "a1" } as ArtifactAppInstall

function publish(next: readonly ArtifactAppInstall[] | null) {
  view.current = next
  act(() => listeners.forEach((listener) => listener()))
}

beforeEach(() => {
  view.current = null
})

describe("useArtifactAppInstalls", () => {
  it("starts tracking and follows the view", () => {
    const { result } = renderHook(() => useArtifactAppInstalls())
    expect(startInstallTracking).toHaveBeenCalled()
    expect(result.current).toBeNull()
    publish([install])
    expect(result.current).toEqual([install])
  })
})

describe("useArtifactAppInstall", () => {
  it("is null while unknown, then the Install or undefined", () => {
    const { result, rerender } = renderHook(({ id }) => useArtifactAppInstall(id), {
      initialProps: { id: "a1" as string | undefined },
    })
    expect(result.current).toBeNull()
    publish([install])
    expect(result.current).toBe(install)
    rerender({ id: "a2" })
    expect(result.current).toBeUndefined()
    rerender({ id: undefined })
    expect(result.current).toBeUndefined()
  })
})

describe("artifactAppErrorKey", () => {
  it("maps known codes and falls back to unknown", () => {
    expect(artifactAppErrorKey(new ArtifactAppError("busy"))).toBe("errors.busy")
    expect(artifactAppErrorKey(new ArtifactPublishError("source_changed"))).toBe(
      "errors.source_changed"
    )
    expect(artifactAppErrorKey("other_app")).toBe("errors.other_app")
    expect(artifactAppErrorKey(new Error("boom"))).toBe("errors.unknown")
    expect(artifactAppErrorKey("nonsense")).toBe("errors.unknown")
  })
})
