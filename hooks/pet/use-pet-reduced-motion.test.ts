import { renderHook } from "@testing-library/react"
import { usePrefersReducedMotion } from "@/hooks/ui/use-media-query"
import { usePetReducedMotion } from "./use-pet-reduced-motion"

jest.mock("@/hooks/ui/use-media-query", () => ({ usePrefersReducedMotion: jest.fn() }))

it.each([
  ["reduced", false, true],
  ["reduced", true, true],
  ["full", true, false],
  ["full", false, false],
  ["auto", true, true],
  ["auto", false, false],
] as const)("resolves %s when system reduction is %s", (preference, system, expected) => {
  jest.mocked(usePrefersReducedMotion).mockReturnValue(system)
  expect(renderHook(() => usePetReducedMotion(preference)).result.current).toBe(expected)
})
