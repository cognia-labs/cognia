/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"

const acquire = jest.fn()
const release = jest.fn()
jest.mock("@/lib/capacitor/privacy-screen", () => ({
  sensitiveScreen: { acquire: () => acquire() },
}))

import { useSensitiveScreen } from "./use-sensitive-screen"

beforeEach(() => {
  acquire.mockReset().mockReturnValue(release)
  release.mockReset()
})

describe("useSensitiveScreen", () => {
  it("holds the protection while mounted and lets go on unmount", () => {
    const view = renderHook(() => useSensitiveScreen())
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
    view.unmount()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("follows `active`: only while the secret is on screen", () => {
    const view = renderHook(({ active }) => useSensitiveScreen(active), {
      initialProps: { active: false },
    })
    expect(acquire).not.toHaveBeenCalled()
    view.rerender({ active: true })
    expect(acquire).toHaveBeenCalledTimes(1)
    view.rerender({ active: true })
    expect(acquire).toHaveBeenCalledTimes(1)
    view.rerender({ active: false })
    expect(release).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(release).toHaveBeenCalledTimes(1)
  })
})
