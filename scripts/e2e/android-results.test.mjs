import assert from "node:assert/strict"
import { test } from "node:test"
import { verifyAndroidResults } from "./android-results.mjs"

const journey =
  'classname="com.cognia.mobile.CogniaFirstRunTest" name="offlineShareDraftSurvivesActivityRelaunch"'
const passed = `<testcase ${journey} time="0.3" />`
const resolver =
  '<testcase classname="com.cognia.mobile.CogniaShareIntentTest" name="shareSheetResolvesTextToCognia" />'
const delivery =
  '<testcase classname="com.cognia.mobile.CogniaShareIntentTest" name="coldShareSurvivesRecreationAndIdenticalWarmSharesGetFreshIds" />'
const suite = (cases, counts = 'tests="1"') =>
  `<testsuite name="pixel7Api35" ${counts}><properties />${cases}</testsuite>`

test("requires the three named journeys even across multiple reports", () => {
  const other = suite('<testcase name="other" classname="com.cognia.mobile.OtherTest" />')
  assert.equal(
    verifyAndroidResults([other, suite(passed), suite(resolver + delivery, 'tests="2"')]),
    4
  )
  assert.throws(
    () => verifyAndroidResults([suite(passed), other]),
    /shareSheetResolvesTextToCognia/
  )
  assert.throws(
    () => verifyAndroidResults([suite(passed), suite(resolver), suite(resolver)]),
    /coldShareSurvivesRecreationAndIdenticalWarmSharesGetFreshIds/
  )
  assert.throws(
    () =>
      verifyAndroidResults([
        suite(passed),
        suite(resolver.replace("CogniaShareIntentTest", "OtherTest")),
        suite(delivery),
      ]),
    /shareSheetResolvesTextToCognia/
  )
  for (const documents of [
    [],
    [suite("", 'tests="0"')],
    [other],
    [suite(passed.replace("CogniaFirstRunTest", "OtherTest"))],
  ]) {
    assert.throws(
      () => verifyAndroidResults(documents),
      /offlineShareDraftSurvivesActivityRelaunch/
    )
  }
})

test("rejects failed, skipped, or incomplete reports even alongside a passing journey", () => {
  for (const report of [
    suite(`<testcase ${journey}><skipped /></testcase>`),
    suite(`<testcase ${journey}><failure>failed</failure></testcase>`),
    suite(passed, 'tests="1" errors="1"'),
    suite(passed, 'tests="2"'),
    suite(passed).replace("</testsuite>", ""),
    suite(passed.replace("/>", ">")),
    suite(`<!-- ${passed} -->`),
  ]) {
    assert.throws(
      () => verifyAndroidResults([suite(passed), suite(resolver), suite(delivery), report]),
      /Failed or incomplete/
    )
  }
})
