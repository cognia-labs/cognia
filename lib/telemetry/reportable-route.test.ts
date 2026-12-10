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

it.each([
  ["/me/external-agents", "/me/external-agents"],
  ["/me/external-agents/detail?id=agent-1", "/me/external-agents/detail"],
  ["/me/external-agents/new", "/me/external-agents/new"],
  ["/me/external-agents/new/configure", "/me/external-agents/new/configure"],
  ["/me/external-agents/new/configure.html?step=2", "/me/external-agents/new/configure"],
])("preserves distinct deep static route %s (audit UI05)", (input, expected) => {
  expect(toReportableRoute(input)).toBe(expected)
})

it.each([
  ["/unknown-route", "other"],
  ["/unknown-tenant/private-slug", "other"],
  ["/me/not-a-real-subpage", "other"],
  ["/chat/arbitrary-slug", "other"],
  ["/settings/secret-tenant-slug", "other"],
])(
  "collapses unknown path %s to other even when lowercase-shaped (audit A08)",
  (input, expected) => {
    expect(toReportableRoute(input)).toBe(expected)
  }
)
