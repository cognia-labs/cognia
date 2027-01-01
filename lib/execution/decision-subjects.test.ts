import { CHANGESET_DECISION_SUBJECT, CHANGESET_PUBLISH_SUBJECT } from "./decision-subjects"

it("keeps the kinds stored decisions and plugins already use, apart from each other", () => {
  expect(CHANGESET_DECISION_SUBJECT).toBe("changeset")
  expect(CHANGESET_PUBLISH_SUBJECT).toBe("changeset-publish")
})
