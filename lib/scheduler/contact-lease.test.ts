import {
  CONTACT_WINDOWS_MS,
  contactLeaseLapsed,
  isContactWindow,
  parseStoredContactLease,
} from "./contact-lease"

const HOUR = 3_600_000
const NOW = 1_800_000_000_000

it("lapses only after the whole window without a renewal", () => {
  const lease = { windowMs: HOUR, renewedAt: NOW }
  expect(contactLeaseLapsed(undefined, NOW)).toBe(false)
  expect(contactLeaseLapsed(lease, NOW + HOUR)).toBe(false)
  expect(contactLeaseLapsed(lease, NOW + HOUR + 1)).toBe(true)
})

it("does not let a clock set back stretch a lease", () => {
  const lease = { windowMs: HOUR, renewedAt: NOW }
  expect(contactLeaseLapsed(lease, NOW - 30_000)).toBe(false)
  expect(contactLeaseLapsed(lease, NOW - 2 * HOUR)).toBe(true)
})

it("accepts every window it offers and refuses nonsense", () => {
  expect(CONTACT_WINDOWS_MS.every(isContactWindow)).toBe(true)
  for (const bad of [0, 1_000, -HOUR, NaN, Infinity, HOUR + 0.5, "3600000", null])
    expect(isContactWindow(bad)).toBe(false)
})

it("reads back a stored lease, and a damaged one as lapsed", () => {
  const lease = { windowMs: HOUR, renewedAt: NOW }
  expect(parseStoredContactLease(JSON.stringify(lease))).toEqual(lease)
  expect(parseStoredContactLease(undefined)).toBeUndefined()
  const off = { windowMs: null, renewedAt: NOW, sentAt: 7 }
  expect(parseStoredContactLease(JSON.stringify(off))).toEqual(off)
  expect(contactLeaseLapsed(off, NOW + 1_000 * HOUR)).toBe(false)
  for (const bad of ["{", "null", '{"windowMs":1}'])
    expect(contactLeaseLapsed(parseStoredContactLease(bad), NOW)).toBe(true)
})
