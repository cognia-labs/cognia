import { BRIEFING_REPORT_PARAM, briefingHref } from "./briefing-link"

it("names the report in a way the page reads back", () => {
  const url = new URL(briefingHref("r/1 &2"), "https://app.invalid")
  expect(url.pathname).toBe("/inbox/needs-me")
  expect(url.searchParams.get(BRIEFING_REPORT_PARAM)).toBe("r/1 &2")
})
