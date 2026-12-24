/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import { PeerRequestDetail, peerRequestMaterials } from "./peer-request-detail"

it("shows what is asked and names what comes with it", () => {
  render(
    <PeerRequestDetail
      message={"Look for races\nin the queue"}
      detail={{ from: "A", to: "B", materials: [{ name: "patch.diff", bytes: 2048 }] }}
    />
  )
  expect(screen.getByText(/Look for races/)).toBeInTheDocument()
  expect(screen.getByText(/With it: patch\.diff \(2.* KB\)/)).toBeInTheDocument()
})

it("reads only materials it can name, and shows none otherwise", () => {
  expect(peerRequestMaterials(undefined)).toEqual([])
  expect(peerRequestMaterials({ materials: [null, { name: 1 }, { name: "a", bytes: 1 }] })).toEqual(
    [{ name: "a", bytes: 1 }]
  )
  render(<PeerRequestDetail message="Do it" />)
  expect(screen.getByTestId("peer-request-detail")).toHaveTextContent(/^Do it$/)
})
