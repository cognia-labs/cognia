/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
jest.mock("@/lib/artifact-app/icon", () => ({
  ...jest.requireActual("@/lib/artifact-app/icon"),
  iconFromUpload: jest.fn(),
}))
import { ICON_TILE_COLORS, iconFromUpload } from "@/lib/artifact-app/icon"
import { AppIcon, AppIconPicker } from "./app-icon"

const tile = { kind: "tile" as const, glyph: "T", background: ICON_TILE_COLORS[0] }

describe("AppIcon", () => {
  it("draws a tile's glyph on its colour, or the uploaded image", () => {
    const { container, rerender } = render(<AppIcon icon={tile} size={40} />)
    const span = container.querySelector("span")!
    expect(span).toHaveTextContent("T")
    expect(span.style.width).toBe("40px")
    rerender(<AppIcon icon={{ kind: "image", dataUrl: "data:image/png;base64,AAAA" }} />)
    expect(container.querySelector("img")).toHaveAttribute("src", "data:image/png;base64,AAAA")
  })
})

describe("AppIconPicker", () => {
  it("changes the colour and the glyph", () => {
    const onChange = jest.fn()
    render(<AppIconPicker value={tile} onChange={onChange} onUploadError={jest.fn()} />)
    const colours = screen.getAllByRole("radio")
    expect(colours).toHaveLength(ICON_TILE_COLORS.length)
    expect(colours[0]).toHaveAttribute("aria-checked", "true")
    fireEvent.click(colours[2])
    expect(onChange).toHaveBeenLastCalledWith({ ...tile, background: ICON_TILE_COLORS[2] })
    fireEvent.change(screen.getByLabelText("glyphLabel"), { target: { value: "zebra" } })
    expect(onChange).toHaveBeenLastCalledWith({ ...tile, glyph: "Z" })
  })

  it("turns an upload into an image icon, and back into a tile", async () => {
    const onChange = jest.fn()
    const image = { kind: "image" as const, dataUrl: "data:image/png;base64,BBBB" }
    ;(iconFromUpload as jest.Mock).mockResolvedValueOnce(image)
    const { rerender } = render(
      <AppIconPicker value={tile} onChange={onChange} onUploadError={jest.fn()} />
    )
    fireEvent.change(screen.getByTestId("artifact-app-icon-upload"), {
      target: { files: [new File(["x"], "icon.png", { type: "image/png" })] },
    })
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(image))
    rerender(<AppIconPicker value={image} onChange={onChange} onUploadError={jest.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: "useTile" }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "tile" }))
  })

  it("says why an upload was refused", async () => {
    const onUploadError = jest.fn()
    ;(iconFromUpload as jest.Mock)
      .mockRejectedValueOnce(new Error("icon_too_large"))
      .mockRejectedValueOnce(new Error("decode"))
    render(<AppIconPicker value={tile} onChange={jest.fn()} onUploadError={onUploadError} />)
    const input = screen.getByTestId("artifact-app-icon-upload")
    const file = new File(["x"], "icon.png", { type: "image/png" })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(onUploadError).toHaveBeenCalledWith("uploadTooLarge"))
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(onUploadError).toHaveBeenCalledWith("uploadFailed"))
  })
})
