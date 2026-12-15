import { isOwnedElsewhere, parseStoredItemOwner } from "./item-owner"

it("only fences stored schedules with a complete remote owner", () => {
  const owner = {
    kind: "remote-host",
    hostId: "host",
    hostLabel: "Desktop",
    remoteItemId: "task",
    operationId: "move",
    movedAt: 0,
  }
  expect(isOwnedElsewhere(parseStoredItemOwner(JSON.stringify(owner)))).toBe(true)
  for (const invalid of ["{", JSON.stringify({ ...owner, operationId: "" }), undefined]) {
    expect(isOwnedElsewhere(parseStoredItemOwner(invalid))).toBe(false)
  }
})
