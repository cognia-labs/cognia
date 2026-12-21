import { fireEvent, render, screen } from "@testing-library/react"
import { MessageRenderProvider } from "@/components/chat/message-render-context"

import { StorelessPartRow } from "./storeless-part-row"

describe("StorelessPartRow", () => {
  it("names the part and opens the conversation in the main window", () => {
    const openInMain = jest.fn()
    render(
      <MessageRenderProvider value={{ storeless: true, openInMain }}>
        <StorelessPartRow kind="squadRun" detail="Release prep" />
      </MessageRenderProvider>
    )
    expect(screen.getByTestId("storeless-part-squadRun")).toHaveTextContent("Squad run")
    expect(screen.getByTestId("storeless-part-squadRun")).toHaveTextContent("Release prep")
    fireEvent.click(screen.getByTestId("storeless-part-open"))
    expect(openInMain).toHaveBeenCalled()
  })

  it("offers no link where nothing opens the main window", () => {
    render(<StorelessPartRow kind="videoJob" />)
    expect(screen.getByText("Video generation")).toBeInTheDocument()
    expect(screen.queryByTestId("storeless-part-open")).toBeNull()
  })
})
