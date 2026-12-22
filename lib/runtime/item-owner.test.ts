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

it("keeps a valid contact guard and drops a damaged one without dropping the owner", () => {
  const owner = {
    kind: "remote-host" as const,
    hostId: "host",
    hostLabel: "Desktop",
    remoteItemId: "task",
    operationId: "move",
    movedAt: 0,
  }
  const contactGuard = { windowMs: 3_600_000, sentAt: 5, state: "active" as const }
  expect(parseStoredItemOwner(JSON.stringify({ ...owner, contactGuard }))).toEqual({
    ...owner,
    contactGuard,
  })
  for (const damaged of [
    7,
    {},
    { ...contactGuard, state: "maybe" },
    { ...contactGuard, sentAt: "x" },
  ]) {
    expect(parseStoredItemOwner(JSON.stringify({ ...owner, contactGuard: damaged }))).toEqual(owner)
  }
})
