import {
  AbortError,
  ConstraintError,
  DataCloneError,
  DataError,
  InvalidAccessError,
  InvalidStateError,
  NotFoundError,
  ReadOnlyError,
  SqliteDOMStringList,
  SqliteEvent,
  SqliteEventTarget,
  SqliteIDBVersionChangeEvent,
  TransactionInactiveError,
  UnknownError,
  VersionError,
} from "./errors"

describe("sqlite-indexeddb errors, DOMStringList, and EventTarget", () => {
  it("constructs standard W3C DOMException subclasses with matching names", () => {
    const cases: Array<[DOMException, string]> = [
      [new AbortError(), "AbortError"],
      [new ConstraintError(), "ConstraintError"],
      [new DataCloneError(), "DataCloneError"],
      [new DataError(), "DataError"],
      [new InvalidAccessError(), "InvalidAccessError"],
      [new InvalidStateError(), "InvalidStateError"],
      [new NotFoundError(), "NotFoundError"],
      [new ReadOnlyError(), "ReadOnlyError"],
      [new TransactionInactiveError(), "TransactionInactiveError"],
      [new VersionError(), "VersionError"],
      [new UnknownError(), "UnknownError"],
    ]
    for (const [err, name] of cases) {
      expect(err).toBeInstanceOf(DOMException)
      expect(err.name).toBe(name)
    }
  })

  it("implements DOMStringList contains, item, and array behavior", () => {
    const list = new SqliteDOMStringList("a", "b", "c")
    expect(list.length).toBe(3)
    expect(list.contains("b")).toBe(true)
    expect(list.contains("z")).toBe(false)
    expect(list.item(1)).toBe("b")
    expect(list.item(-1)).toBeNull()
    expect(list.item(3)).toBeNull()
    expect(Array.from(list)).toEqual(["a", "b", "c"])
    expect(Object.prototype.toString.call(list)).toBe("[object DOMStringList]")
  })

  it("dispatches capture, target, bubble, once, preventDefault, and on* handlers", () => {
    const db = new SqliteEventTarget()
    const tx = new SqliteEventTarget()
    const req = new SqliteEventTarget() as SqliteEventTarget & {
      onerror?: (ev: SqliteEvent) => void
    }

    const order: string[] = []
    db.addEventListener("error", () => order.push("db:capture"), true)
    db.addEventListener("error", () => order.push("db:bubble"))
    tx.addEventListener("error", () => order.push("tx:bubble"), { once: true })
    req.addEventListener("error", () => order.push("req:listener"))
    req.onerror = (ev) => {
      order.push("req:onerror")
      ev.preventDefault()
    }

    const ev = new SqliteEvent("error", { bubbles: true, cancelable: true })
    ev._eventPath = [tx, db]
    const notCanceled = req.dispatchEvent(ev)
    expect(notCanceled).toBe(false)
    expect(ev.defaultPrevented).toBe(true)
    expect(order).toEqual(["db:capture", "req:listener", "req:onerror", "tx:bubble", "db:bubble"])

    // Second dispatch should not fire the `once` listener on tx.
    order.length = 0
    const ev2 = new SqliteEvent("error", { bubbles: true, cancelable: true })
    ev2._eventPath = [tx, db]
    req.dispatchEvent(ev2)
    expect(order).toEqual(["db:capture", "req:listener", "req:onerror", "db:bubble"])
  })

  it("builds IDBVersionChangeEvent with oldVersion and newVersion", () => {
    const ev = new SqliteIDBVersionChangeEvent("upgradeneeded", { oldVersion: 1, newVersion: 2 })
    expect(ev.oldVersion).toBe(1)
    expect(ev.newVersion).toBe(2)
    expect(Object.prototype.toString.call(ev)).toBe("[object IDBVersionChangeEvent]")
    const del = new SqliteIDBVersionChangeEvent("versionchange", {
      oldVersion: 2,
      newVersion: null,
    })
    expect(del.newVersion).toBeNull()
  })
})
