/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"

import { MobileShareSheet } from "./mobile-share-sheet"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const backDismissMock = jest.fn()
jest.mock("@/hooks/ui/use-back-dismiss", () => ({
  useBackDismiss: (open: boolean, onDismiss: () => void) => backDismissMock(open, onDismiss),
}))

function setup(overrides: Partial<Parameters<typeof MobileShareSheet>[0]> = {}) {
  const props = {
    open: true,
    onOpenChange: jest.fn(),
    onInvite: jest.fn(),
    onExport: jest.fn(),
    ...overrides,
  }
  render(<MobileShareSheet {...props} />)
  return props
}

beforeEach(() => backDismissMock.mockReset())

// `fireEvent.click`, not `userEvent`: vaul's drag tracking reads a computed
// transform jsdom does not have on pointer-up.
describe("<MobileShareSheet />", () => {
  it("offers the two ways to share, each saying what it does", () => {
    setup()
    expect(screen.getByText("shareSheetTitle")).toBeInTheDocument()
    expect(screen.getByTestId("mobile-share-invite")).toHaveTextContent("shareInvite")
    expect(screen.getByTestId("mobile-share-invite")).toHaveTextContent("shareInviteHint")
    expect(screen.getByTestId("mobile-share-export")).toHaveTextContent("shareExport")
    expect(screen.getByTestId("mobile-share-export")).toHaveTextContent("shareExportHint")
  })

  it("closes, then hands the invite to the shell", () => {
    const props = setup()
    fireEvent.click(screen.getByTestId("mobile-share-invite"))
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
    expect(props.onInvite).toHaveBeenCalledTimes(1)
    expect(props.onExport).not.toHaveBeenCalled()
  })

  it("closes, then hands the export to the shell", () => {
    const props = setup()
    fireEvent.click(screen.getByTestId("mobile-share-export"))
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
    expect(props.onExport).toHaveBeenCalledTimes(1)
    expect(props.onInvite).not.toHaveBeenCalled()
  })

  it("keeps the invite row, inert, with the reason live sharing is not offered", () => {
    const props = setup({ inviteUnavailableReason: "No collaboration server" })
    const invite = screen.getByTestId("mobile-share-invite")
    expect(invite).toBeDisabled()
    expect(invite).toHaveTextContent("No collaboration server")
    expect(invite).not.toHaveTextContent("shareInviteHint")
    fireEvent.click(invite)
    expect(props.onInvite).not.toHaveBeenCalled()
    expect(screen.getByTestId("mobile-share-export")).toBeEnabled()
  })

  it("answers the back gesture while open", () => {
    const props = setup()
    expect(backDismissMock).toHaveBeenCalledWith(true, expect.any(Function))
    const dismiss = backDismissMock.mock.calls[0][1] as () => void
    dismiss()
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
  })

  it("renders nothing while closed", () => {
    setup({ open: false })
    expect(screen.queryByTestId("mobile-share-sheet")).toBeNull()
  })
})
