import type { AuthConnectionKey, AuthKeyReach } from "@/lib/db/auth-connections"
import {
  connectionKeyFit,
  ConnectionKeyUnavailable,
  normalizeKeyReach,
  selectConnectionKey,
  withConnectionKey,
  type ConnectionKeySet,
  type ConnectionKeyTarget,
} from "./connection-keys"

const LOGIN = "octo"
const key = (
  id: string,
  reach: AuthKeyReach,
  status: AuthConnectionKey["status"] = "valid"
): AuthConnectionKey => ({ id, reach, status, revision: 1, addedAt: 1, checkedAt: 1 })
const self = key("self", { kind: "self" })
const acme = key("acme", { kind: "owner", owner: "Acme" })
const all = key("all", { kind: "all" })
const old = key("old", { kind: "unknown" })
const refused = (value: AuthConnectionKey): AuthConnectionKey => ({ ...value, status: "rejected" })

const pick = (keys: AuthConnectionKey[], target: Partial<ConnectionKeyTarget>) => {
  try {
    return selectConnectionKey(keys, { access: "read", ...target }, LOGIN).id
  } catch (error) {
    if (error instanceof ConnectionKeyUnavailable) return `${error.reason}:${error.keyId ?? "-"}`
    throw error
  }
}

describe("selectConnectionKey", () => {
  it.each<[string, AuthConnectionKey[], Partial<ConnectionKeyTarget>, string]>([
    ["the owner's key", [self, all, acme], { owner: "acme" }, "acme"],
    ["the person's own key for their repositories", [acme, all, self], { owner: "OCTO" }, "self"],
    ["the wide key for an owner without one", [self, acme, all], { owner: "other" }, "all"],
    ["an unstated key before borrowing", [self, old], { owner: "other" }, "old"],
    ["a borrowed key for a read", [acme], { owner: "other" }, "acme"],
    ["nothing for a write", [acme], { owner: "other", access: "write" }, "no-key-for-owner:-"],
    ["an unstated key for a write", [self, old], { owner: "other", access: "write" }, "old"],
    ["the wide key without an owner", [self, all], {}, "all"],
    ["the person's own key without an owner", [acme, self], { access: "write" }, "self"],
    ["any key for a read without an owner", [acme], {}, "acme"],
    ["nothing for a write without an owner", [acme], { access: "write" }, "no-key-for-owner:-"],
  ])("takes %s", (_name, keys, target, expected) => {
    expect(pick(keys, target)).toBe(expected)
  })

  it.each<[string, AuthConnectionKey[], Partial<ConnectionKeyTarget>, string]>([
    ["the owner's key", [refused(acme), all, self], { owner: "acme" }, "key-rejected:acme"],
    ["the wide key", [refused(all), self], { owner: "acme" }, "key-rejected:all"],
    ["the only key", [refused(old)], { owner: "acme" }, "key-rejected:old"],
    ["every key", [refused(self), refused(acme)], {}, "key-rejected:self"],
  ])("does not go around a refusal of %s", (_name, keys, target, expected) => {
    expect(pick(keys, target)).toBe(expected)
    expect(pick(keys, { ...target, access: "write" })).toBe(expected)
  })

  it("prefers the named key only among keys that fit equally", () => {
    const second = key("old-2", { kind: "unknown" })
    expect(pick([old, second], { owner: "x", preferKeyId: "old-2" })).toBe("old-2")
    expect(pick([old, second, all], { owner: "x", preferKeyId: "old-2" })).toBe("all")
    expect(pick([old, refused(second)], { owner: "x", preferKeyId: "old-2" })).toBe("old")
  })
})

it("ranks connections by how well their keys fit an owner", () => {
  expect(connectionKeyFit([self, refused(acme), all], "acme", LOGIN)).toBe(0)
  expect(connectionKeyFit([self], "Octo", LOGIN)).toBe(0)
  expect(connectionKeyFit([self, all, old], "globex", LOGIN)).toBe(1)
  expect(connectionKeyFit([self, old], "globex", LOGIN)).toBe(2)
  expect(connectionKeyFit([self, acme], "globex", LOGIN)).toBe(3)
  expect(connectionKeyFit([self], undefined, LOGIN)).toBe(3)
})

describe("withConnectionKey", () => {
  const set: ConnectionKeySet = {
    keys: [{ ...self, revision: 3 }, refused(acme)],
    secrets: { self: "s-self", acme: "s-acme" },
  }
  const reaches = (value: ConnectionKeySet) =>
    value.keys.map((item) => [item.id, item.reach.kind, item.status, item.revision])

  it("renews the key of the same owner in place", () => {
    const next = withConnectionKey(
      set,
      { reach: { kind: "owner", owner: "acme" }, secret: "new", format: "classic" },
      LOGIN,
      9
    )
    expect(next.keyId).toBe("acme")
    expect(reaches(next)).toEqual([
      ["self", "self", "valid", 3],
      ["acme", "owner", "valid", 2],
    ])
    expect(next.keys[1]).toMatchObject({ addedAt: 1, checkedAt: 9, format: "classic" })
    expect(next.secrets).toEqual({ self: "s-self", acme: "new" })
  })

  it("adds a key for another owner and treats the login as the person's own", () => {
    const next = withConnectionKey(
      set,
      { reach: { kind: "owner", owner: "globex" }, secret: "g" },
      LOGIN,
      9
    )
    expect(next.keys).toHaveLength(3)
    expect(next.secrets[next.keyId]).toBe("g")
    expect(normalizeKeyReach({ kind: "owner", owner: " Octo " }, LOGIN)).toEqual({ kind: "self" })
    expect(() => normalizeKeyReach({ kind: "owner", owner: " " }, LOGIN)).toThrow("owner's name")
  })

  it("keeps the revision when the same token is confirmed again", () => {
    const next = withConnectionKey(
      set,
      { reach: { kind: "owner", owner: "acme" }, secret: "s-acme" },
      LOGIN,
      9
    )
    expect(reaches(next)[1]).toEqual(["acme", "owner", "valid", 1])
  })

  it("replaces a named key and drops whatever it supersedes", () => {
    const next = withConnectionKey(
      set,
      { reach: { kind: "self" }, secret: "new", replaceKeyId: "acme" },
      LOGIN,
      9
    )
    expect(reaches(next)).toEqual([["acme", "self", "valid", 2]])
    expect(next.secrets).toEqual({ acme: "new" })
    expect(() =>
      withConnectionKey(
        set,
        { reach: { kind: "self" }, secret: "x", replaceKeyId: "gone" },
        LOGIN,
        9
      )
    ).toThrow("no longer part")
  })

  it("takes over existing tokens without losing or relabelling one", () => {
    const add = (current: ConnectionKeySet, secret: string, kind: "unknown" | "all") =>
      withConnectionKey(current, { reach: { kind }, secret, onSameReach: "keep" }, LOGIN, 9)
    const first = add({ keys: [], secrets: {} }, "a", "unknown")
    const second = add(first, "b", "unknown")
    expect(second.keys).toHaveLength(2)
    expect(add(second, "a", "unknown").keyId).toBe(first.keyId)
    expect(reaches(add(set, "s-acme", "unknown"))[1]).toEqual(["acme", "owner", "valid", 1])
  })

  it.each(["unknown", "all"] as const)(
    "renews one of several tokens taken over as %s and keeps the others",
    (kind) => {
      const taken = ["a", "b"].reduce<ConnectionKeySet>(
        (current, secret) =>
          withConnectionKey(current, { reach: { kind }, secret, onSameReach: "keep" }, LOGIN, 9),
        { keys: [], secrets: {} }
      )
      const [first, second] = taken.keys
      const next = withConnectionKey(
        taken,
        { reach: { kind }, secret: "new", replaceKeyId: first.id },
        LOGIN,
        9
      )
      expect(next.secrets).toEqual({ [first.id]: "new", [second.id]: "b" })
    }
  )

  it("adds a token without a stated owner beside another one", () => {
    const one = withConnectionKey(
      { keys: [], secrets: {} },
      { reach: { kind: "unknown" }, secret: "a" },
      LOGIN,
      9
    )
    const two = withConnectionKey(one, { reach: { kind: "unknown" }, secret: "b" }, LOGIN, 9)
    expect(Object.values(two.secrets)).toEqual(["a", "b"])
  })
})
