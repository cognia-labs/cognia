// What the settings shell and the phone page import.

import * as appearance from "./index"

it("exports the section and the file menu, and nothing else", () => {
  expect(Object.keys(appearance).sort()).toEqual(["AppearanceConfigMenu", "AppearanceSection"])
})
