/**
 * @jest-environment jsdom
 *
 * The recording half of the injected overlay as the Chromium service installs
 * it: in a world of its own, where every step goes straight to the host. Apart
 * from `overlay.injected.record.test.ts` because the listeners install once per
 * window.
 */
import fs from "node:fs"
import path from "node:path"

const CODE = fs.readFileSync(path.join(__dirname, "overlay.injected.js"), "utf8")

type RecordingWindow = {
  __cogniaIsolatedRecording: boolean
  __cogniaRecordStep: jest.Mock
  __cogniaRecordingControl: (action: string) => string
}

const page = window as unknown as RecordingWindow
page.__cogniaIsolatedRecording = true
page.__cogniaRecordStep = jest.fn()
;(0, eval)(CODE)
const control = (action: string) => page.__cogniaRecordingControl(action)

const click = () =>
  document
    .querySelector("button")!
    .dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))

beforeEach(() => {
  document.body.innerHTML = `<button>Go</button><input id="q" />`
  page.__cogniaRecordStep.mockClear()
  control("start")
})

afterEach(() => {
  control("stop")
})

it("hands each step to the host once and keeps nothing", () => {
  const stringify = jest.spyOn(JSON, "stringify")
  try {
    for (let i = 0; i < 20; i++) click()
    expect(page.__cogniaRecordStep).toHaveBeenCalledTimes(20)
    expect(stringify.mock.calls.filter(([value]) => Array.isArray(value))).toEqual([])
  } finally {
    stringify.mockRestore()
  }
  expect(control("drain")).toBe("[]")
  expect(window.sessionStorage).toHaveLength(0)
})

it("sends typing that is still open when the host reads", () => {
  const field = document.querySelector("input")!
  field.value = "apple"
  field.dispatchEvent(new Event("input", { bubbles: true }))
  expect(page.__cogniaRecordStep).not.toHaveBeenCalled()
  control("drain")
  expect(JSON.parse(page.__cogniaRecordStep.mock.calls[0][0])).toMatchObject({
    act: "fill",
    value: "apple",
  })
})

it("bounds what one read can bring, not the whole take", () => {
  for (let i = 0; i < 510; i++) click()
  expect(page.__cogniaRecordStep).toHaveBeenCalledTimes(500)
  control("drain")
  click()
  expect(page.__cogniaRecordStep).toHaveBeenCalledTimes(501)
})
