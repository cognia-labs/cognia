import { render, waitFor } from "@testing-library/react"

const hydrateMock = jest.fn().mockResolvedValue(undefined)
const rebuildMock = jest.fn().mockResolvedValue({ days: 90, buckets: 0, rows: 0 })

jest.mock("@/lib/ai/routing/install-runtime", () => ({
  hydrateProviderCostMirror: () => hydrateMock(),
}))
jest.mock("@/lib/usage/usage-ledger", () => ({
  rebuildProviderCostDaily: (...a: unknown[]) => rebuildMock(...a),
  USAGE_LEDGER_RECONCILE_MARKER: "usage.ledger.reconciled.v218",
}))

import {
  markReconciled,
  ProviderCostMirrorInitializer,
  reconcileNeeded,
} from "./provider-cost-mirror-initializer"

const MARKER = "usage.ledger.reconciled.v218"

beforeEach(() => {
  hydrateMock.mockClear()
  rebuildMock.mockClear()
  window.localStorage.clear()
})

describe("reconcileNeeded", () => {
  it("is needed when the marker is absent", () => {
    expect(reconcileNeeded(window.localStorage)).toBe(true)
  })

  it("is satisfied once the marker is written", () => {
    markReconciled(window.localStorage)
    expect(reconcileNeeded(window.localStorage)).toBe(false)
  })

  it("errs toward rebuilding when storage is unavailable", () => {
    expect(reconcileNeeded(null)).toBe(true)
    expect(
      reconcileNeeded({
        getItem: () => {
          throw new Error("blocked")
        },
      })
    ).toBe(true)
  })

  it("never throws when the marker cannot be written", () => {
    expect(() =>
      markReconciled({
        setItem: () => {
          throw new Error("quota")
        },
      })
    ).not.toThrow()
    expect(() => markReconciled(null)).not.toThrow()
  })
})

describe("ProviderCostMirrorInitializer", () => {
  it("rebuilds the projection once, marks it done, then reads the mirror again", async () => {
    const order: string[] = []
    rebuildMock.mockImplementationOnce(async () => {
      order.push("rebuild")
      return { days: 90, buckets: 0, rows: 0 }
    })
    hydrateMock.mockImplementationOnce(async () => {
      order.push(`hydrate, marked ${window.localStorage.getItem(MARKER)}`)
    })
    const { container, rerender } = render(<ProviderCostMirrorInitializer />)
    rerender(<ProviderCostMirrorInitializer />)
    await waitFor(() => expect(order).toEqual(["rebuild", "hydrate, marked 1"]))
    expect(rebuildMock).toHaveBeenCalledTimes(1)
    expect(rebuildMock).toHaveBeenCalledWith(90)
    expect(container).toBeEmptyDOMElement()
  })

  it("does nothing when the marker is already set", async () => {
    window.localStorage.setItem(MARKER, "1")
    render(<ProviderCostMirrorInitializer />)
    await Promise.resolve()
    expect(rebuildMock).not.toHaveBeenCalled()
    expect(hydrateMock).not.toHaveBeenCalled()
  })

  it("leaves the marker unset when the rebuild fails, so the next boot retries", async () => {
    rebuildMock.mockRejectedValueOnce(new Error("txn aborted"))
    render(<ProviderCostMirrorInitializer />)
    await waitFor(() => expect(rebuildMock).toHaveBeenCalled())
    await Promise.resolve()
    expect(window.localStorage.getItem(MARKER)).toBeNull()
    expect(hydrateMock).not.toHaveBeenCalled()
  })
})
