import { controlKindOf } from "./control-roles"

it.each([
  ["AXButton", "button"],
  ["Button", "button"],
  ["push button", "button"],
  ["AXPopUpButton", "comboBox"],
  ["AXSearchField", "textField"],
  ["Hyperlink", "link"],
  ["page tab", "tab"],
])("knows %s", (role, kind) => {
  expect(controlKindOf(role)).toBe(kind)
})

it.each([undefined, "", "AX", "AXSomethingNew"])("does not guess what %s is", (role) => {
  expect(controlKindOf(role)).toBeUndefined()
})
