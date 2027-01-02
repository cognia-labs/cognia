import { DOMParser } from "@xmldom/xmldom"
import { readJUnitDocuments } from "../ci/report/build-report.mjs"

const journeys = [
  "com.cognia.mobile.CogniaFirstRunTest.offlineShareDraftSurvivesActivityRelaunch",
  "com.cognia.mobile.CogniaShareIntentTest.shareSheetResolvesTextToCognia",
  "com.cognia.mobile.CogniaShareIntentTest.coldShareSurvivesRecreationAndIdenticalWarmSharesGetFreshIds",
]

export function verifyAndroidResults(documents) {
  const invalid = "Failed or incomplete Android instrumentation report"
  const parser = new DOMParser({
    onError() {
      throw new Error(invalid)
    },
  })
  const tests = documents.flatMap((xml) => {
    const suite = parser.parseFromString(xml, "application/xml").documentElement
    const cases = Array.from(suite.children).filter((item) => item.tagName === "testcase")
    if (
      suite.tagName !== "testsuite" ||
      suite.getAttribute("tests") !== String(cases.length) ||
      ["errors", "failures", "skipped"].some((key) => Number(suite.getAttribute(key)) !== 0) ||
      ["error", "failure", "skipped"].some((tag) => suite.getElementsByTagName(tag).length > 0)
    ) {
      throw new Error(invalid)
    }
    return cases.map((item) => `${item.getAttribute("classname")}.${item.getAttribute("name")}`)
  })
  const missing = journeys.filter((journey) => !tests.includes(journey))
  if (missing.length) {
    throw new Error(`Missing Android instrumentation results for ${missing.join(", ")}`)
  }
  return tests.length
}

if (import.meta.main) {
  const count = verifyAndroidResults(readJUnitDocuments(process.argv[2]))
  console.log(`Verified ${count} Android instrumentation tests including ${journeys.join(", ")}`)
}
