/**
 * @jest-environment jsdom
 */

import React from "react"
import { render, screen } from "@testing-library/react"

const mockRechartsLoads = jest.fn()

jest.mock("recharts", () => {
  mockRechartsLoads()
  return {
    ResponsiveContainer: ({ children }: { children?: React.ReactNode }) => (
      <div data-testid="spark-rc">{children}</div>
    ),
    AreaChart: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    Area: (props: { stroke?: string; strokeWidth?: number; fillOpacity?: number }) => (
      <div
        data-testid="spark-area"
        data-stroke={props.stroke}
        data-stroke-width={props.strokeWidth}
        data-fill-opacity={props.fillOpacity}
      />
    ),
  }
})

import { PerfSparkline } from "./perf-sparkline"

describe("PerfSparkline", () => {
  it("does not load the chart library until a sparkline renders", async () => {
    // A static import put recharts in the shell every route ships.
    expect(mockRechartsLoads).not.toHaveBeenCalled()
    render(<PerfSparkline points={[1, 2, 3]} color="#abc" data-testid="sp" />)
    expect(await screen.findByTestId("spark-area")).toBeInTheDocument()
    expect(mockRechartsLoads).toHaveBeenCalledTimes(1)
  })

  it("lays out its box before the chart arrives and keeps it after", async () => {
    render(<PerfSparkline points={[1]} color="#abc" className="h-4 w-14" data-testid="sp" />)
    const box = screen.getByTestId("sp")
    expect(box).toHaveClass("h-4", "w-14")
    expect(await screen.findByTestId("spark-area")).toBeInTheDocument()
    expect(screen.getByTestId("sp")).toBe(box)
  })

  it("hands the chart its defaults and overrides", async () => {
    const { unmount } = render(<PerfSparkline points={[1]} color="#abc" />)
    const area = await screen.findByTestId("spark-area")
    expect(area).toHaveAttribute("data-stroke", "#abc")
    expect(area).toHaveAttribute("data-stroke-width", "1.5")
    expect(area).toHaveAttribute("data-fill-opacity", "0.18")
    unmount()

    render(<PerfSparkline points={[]} color="#def" strokeWidth={1} fillOpacity={0.15} />)
    const custom = await screen.findByTestId("spark-area")
    expect(custom).toHaveAttribute("data-stroke-width", "1")
    expect(custom).toHaveAttribute("data-fill-opacity", "0.15")
  })
})
