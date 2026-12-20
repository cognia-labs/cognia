import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MicrophoneSelector } from "./microphone-selector"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

const original = Object.getOwnPropertyDescriptor(navigator, "mediaDevices")
const desk = { deviceId: "usb", kind: "audioinput", label: "Desk microphone" }
const enumerateDevices = jest.fn()
const getUserMedia = jest.fn()
const onValueChange = jest.fn()

beforeEach(() => {
  jest.resetAllMocks()
  enumerateDevices.mockResolvedValue([])
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: Object.assign(new EventTarget(), { enumerateDevices, getUserMedia }),
  })
})

afterEach(() => {
  if (original) Object.defineProperty(navigator, "mediaDevices", original)
  else Reflect.deleteProperty(navigator, "mediaDevices")
})

it("requests access only on explicit consent, stops the probe and refreshes labels", async () => {
  const user = userEvent.setup()
  const stop = jest.fn()
  getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop }] })
  render(<MicrophoneSelector showPermissionHint onValueChange={onValueChange} />)
  const trigger = screen.getByRole("button", { name: "selectMicAria" })
  expect(trigger).toHaveTextContent("systemDefault")
  await user.click(trigger)
  expect(enumerateDevices).toHaveBeenCalledTimes(1)
  expect(getUserMedia).not.toHaveBeenCalled()
  enumerateDevices.mockResolvedValueOnce([desk])
  await user.click(screen.getByRole("button", { name: "grantMicAccess" }))
  expect(getUserMedia).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(1)
  expect(await screen.findByRole("option", { name: desk.label })).toBeVisible()
  expect(screen.queryByText("micPermissionHint")).toBeNull()
  expect(onValueChange).not.toHaveBeenCalled()
})

it("searches by label and only persists a selection on confirmation", async () => {
  const user = userEvent.setup()
  enumerateDevices.mockResolvedValue([
    { deviceId: "default", kind: "audioinput", label: "Default alias" },
    { deviceId: "", kind: "audioinput", label: "" },
    { deviceId: "cam", kind: "videoinput", label: "Camera" },
    desk,
  ])
  render(<MicrophoneSelector onValueChange={onValueChange} />)
  await user.click(screen.getByRole("button", { name: "selectMicAria" }))
  expect(screen.getAllByRole("option")).toHaveLength(2)
  await user.hover(screen.getByRole("option", { name: desk.label }))
  const input = screen.getByRole("combobox")
  expect(input).toHaveAttribute("placeholder", "selectMicAria")
  await user.type(input, "Desk")
  expect(screen.getAllByRole("option")).toHaveLength(1)
  expect(onValueChange).not.toHaveBeenCalled()
  await user.keyboard("{Enter}")
  expect(onValueChange).toHaveBeenCalledTimes(1)
  expect(onValueChange).toHaveBeenCalledWith("usb")
  expect(getUserMedia).not.toHaveBeenCalled()
})

it("refreshes the current label after hot-plug without changing the user's choice", async () => {
  enumerateDevices.mockResolvedValue([desk])
  render(<MicrophoneSelector value="usb" onValueChange={onValueChange} />)
  const trigger = screen.getByRole("button", { name: "selectMicAria" })
  await waitFor(() => expect(trigger).toHaveTextContent(desk.label))
  enumerateDevices.mockResolvedValue([{ ...desk, label: "New label" }])
  await act(async () => {
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"))
  })
  expect(trigger).toHaveTextContent("New label")
  enumerateDevices.mockResolvedValue([{ ...desk, deviceId: "another" }])
  await act(async () => {
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"))
  })
  expect(trigger).toHaveTextContent("noMicFound")
  expect(onValueChange).not.toHaveBeenCalled()
  expect(getUserMedia).not.toHaveBeenCalled()
})
