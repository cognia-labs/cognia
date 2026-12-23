import { remoteSessionChangesHref, remoteSessionHref } from "./remote-session-link"

it("opens one conversation, with its id encoded", () => {
  expect(remoteSessionHref("s 1&x")).toBe("/remote-sessions?session=s+1%26x")
})

it("opens the Changes tab, on the run's turn when there is one", () => {
  expect(remoteSessionChangesHref("s-1")).toBe("/remote-sessions?session=s-1&tab=changes")
  expect(remoteSessionChangesHref("s-1", "exec:chat:1")).toBe(
    "/remote-sessions?session=s-1&tab=changes&run=exec%3Achat%3A1"
  )
})
