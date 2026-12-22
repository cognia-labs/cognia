import { fireEvent, render, screen } from "@testing-library/react"
import type { PetCardAttachment } from "@/hooks/pet/use-pet-card-attachments"

import { PetCardAttachmentTiles } from "./pet-card-attachment-tiles"

const show = (phase: PetCardAttachment["phase"], extra: Partial<PetCardAttachment> = {}) => {
  const onRemove = jest.fn()
  const onRetry = jest.fn()
  render(
    <PetCardAttachmentTiles
      items={[{ id: "u1", filename: "a.pdf", mediaType: "application/pdf", phase, ...extra }]}
      onRemove={onRemove}
      onRetry={onRetry}
    />
  )
  return { onRemove, onRetry }
}

describe("PetCardAttachmentTiles", () => {
  it("draws nothing without files", () => {
    const { container } = render(
      <PetCardAttachmentTiles items={[]} onRemove={jest.fn()} onRetry={jest.fn()} />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("says how far a file is, and removes it", () => {
    const { onRemove } = show({ status: "uploading", progress: 0.42 })
    expect(screen.getByLabelText("Handing over a.pdf, 42%")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Remove a.pdf" }))
    expect(onRemove).toHaveBeenCalledWith("u1")
    expect(screen.queryByTestId("pet-card-attachment-retry")).toBeNull()
  })

  it("says the main window is reading it", () => {
    show({ status: "preparing" })
    expect(screen.getByLabelText("Reading a.pdf")).toBeInTheDocument()
  })

  it("shows a ready image's thumbnail", () => {
    show({ status: "ready" }, { previewUrl: "blob:x" })
    expect(document.querySelector("img")).toHaveAttribute("src", "blob:x")
  })

  it.each([
    ["file-too-large", "Larger than 10 MB"],
    ["video-undecodable", "Can't decode this video here"],
    ["something-newer", "Couldn't parse this file"],
  ])("says why %s cannot go out", (reason, words) => {
    show({ status: "rejected", reason: reason as never })
    expect(screen.getByRole("alert")).toHaveTextContent(words)
  })

  it("offers a failed file again", () => {
    const { onRetry } = show({ status: "failed" })
    fireEvent.click(screen.getByRole("button", { name: "Try a.pdf again" }))
    expect(onRetry).toHaveBeenCalledWith("u1")
  })
})
