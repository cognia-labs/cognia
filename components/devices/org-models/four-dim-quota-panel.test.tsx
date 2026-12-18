/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { FourDimQuotaPanel } from "./four-dim-quota-panel"

describe("FourDimQuotaPanel", () => {
  it("surfaces background saturation, protected interactive lane, and storage read-only guard", () => {
    render(
      <FourDimQuotaPanel
        snapshot={{
          totalCpuMillis: 16000,
          systemReserveCpuMillis: 4000,
          interactiveReserveCpuMillis: 4000,
          derivedUsedCpuMillis: 8000,
          interactiveUsedCpuMillis: 1000,
          storageUsedMib: 5120,
          storageLimitMib: 5120,
          inodesUsed: 20000,
          inodesLimit: 100000,
          nodeFreeDiskPercent: 12,
          nodeLowWatermarkPercent: 15,
        }}
        computeSummary="CPU 2000m · 4 GiB · 512 PID"
        storageSummary="5.0 / 5.0 GiB · 20k/100k inodes"
        trafficSummary="1 desktop · 256 MiB transfer"
        costSummary="$1,200 USD + ¥8,000 CNY / mo"
      />
    )

    expect(screen.getByText("interactiveProtected")).toBeInTheDocument()
    expect(screen.getByText("derivedSaturated")).toBeInTheDocument()
    expect(screen.getByText("storageReadOnly")).toBeInTheDocument()
  })
})
