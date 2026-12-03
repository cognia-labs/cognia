import { toReportableRoute } from "./reportable-route"

it.each([
  ["/chat?token=secret#private", "/chat"],
  ["/settings/appearance/deeper", "/settings/appearance"],
  ["/chat/123456789", "other"],
  ["/", "/"],
  [null, "other"],
])("normalizes reportable route %s", (input, expected) => {
  expect(toReportableRoute(input)).toBe(expected)
})

it.each([
  ["/status.html", "/status"],
  ["/status", "/status"],
  ["/index.html", "/"],
  ["/share/view.html?c=abc#k=key", "/share/view"],
  ["/settings/appearance.html", "/settings/appearance"],
])("counts the static export's %s spelling as the route itself", (input, expected) => {
  // The audit saw `/status` reported as `/status` and `/status.html` as `other`.
  expect(toReportableRoute(input)).toBe(expected)
})
