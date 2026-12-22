import { classifyHealthz, relayHealthUrl, relayProtocolMatches } from "./relay-health"
import * as relayProbe from "./relay-probe"

// The parser's own behaviour is tested beside it in cognia-services; these pin
// the app to it.
describe("relay-health (shared with the status service)", () => {
  it("is the same implementation the platform probe re-exports", () => {
    expect(relayProbe.classifyHealthz).toBe(classifyHealthz)
    expect(relayProbe.relayHealthUrl).toBe(relayHealthUrl)
    expect(relayProbe.relayProtocolMatches).toBe(relayProtocolMatches)
  })
})
