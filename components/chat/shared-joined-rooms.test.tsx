/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const mockToast = { error: jest.fn(), success: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToast.error(...args),
    success: (...args: unknown[]) => mockToast.success(...args),
  },
}))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
const mockLoad = jest.fn()
let mockRooms = [{ key: "k1", sharedSessionId: "room_1", inviteId: "inv_1" }]
jest.mock("@/hooks/collab/use-joined-shared-rooms", () => ({
  useJoinedSharedRooms: () => ({ rooms: mockRooms, loading: null, load: mockLoad }),
}))

import { SharedJoinedRooms } from "./shared-joined-rooms"

beforeEach(() => {
  jest.clearAllMocks()
  mockRooms = [{ key: "k1", sharedSessionId: "room_1", inviteId: "inv_1" }]
})

it("shows nothing when every joined conversation has loaded", () => {
  mockRooms = []
  const { container } = render(<SharedJoinedRooms switchToDm={jest.fn()} onOpened={jest.fn()} />)
  expect(container).toBeEmptyDOMElement()
})

it("loads a joined conversation and says it is open", async () => {
  mockLoad.mockResolvedValue("opened")
  const onOpened = jest.fn()
  render(<SharedJoinedRooms switchToDm={jest.fn()} onOpened={onOpened} />)
  expect(screen.getByText("joinedNotLoaded")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "loadJoined" }))
  await waitFor(() => expect(onOpened).toHaveBeenCalledTimes(1))
  expect(mockLoad).toHaveBeenCalledWith(mockRooms[0])
  expect(mockToast.success).toHaveBeenCalledWith("inviteAccepted")
})

it.each([
  ["failed", "joinedNotLoaded"],
  ["lost", "joinedLost"],
  ["elsewhere", "targetedInvite.wrongOrg"],
])("says why a joined conversation did not open: %s", async (result, message) => {
  mockLoad.mockResolvedValue(result)
  const onOpened = jest.fn()
  render(<SharedJoinedRooms switchToDm={jest.fn()} onOpened={onOpened} />)
  fireEvent.click(screen.getByRole("button", { name: "loadJoined" }))
  await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith(message))
  expect(onOpened).not.toHaveBeenCalled()
})
