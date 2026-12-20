/**
 * @jest-environment jsdom
 */

import { render, screen, waitFor } from "@testing-library/react"
import { NetworkQualityChip } from "./network-quality-chip"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@/lib/capacitor/network", () => ({
  getStatus: jest.fn(async () => ({
    kind: "ok",
    status: { connected: true, connectionType: "cellular" },
  })),
  subscribe: jest.fn(async () => () => {}),
}))

describe("NetworkQualityChip (N8)", () => {
  it("renders live connection type, metered indicator, and optional RTT", async () => {
    render(<NetworkQualityChip rttMs={48.4} probeOk={true} />)
    await waitFor(() =>
      expect(screen.getByTestId("network-quality-chip")).toHaveTextContent(
        "connectionType.cellular"
      )
    )
    expect(screen.getByTestId("network-quality-chip")).toHaveTextContent("connectivity.metered")
    expect(screen.getByTestId("network-quality-chip")).toHaveTextContent("48 ms")
    expect(screen.getByTestId("network-quality-chip")).toHaveAttribute(
      "data-reachability",
      "online-verified"
    )
  })
})
