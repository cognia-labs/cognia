/** @jest-environment jsdom */

import {
  hasWorkspaceDialogHost,
  onWorkspaceDialogRequest,
  requestWorkspaceDialog,
  subscribeWorkspaceDialogHost,
  type WorkspaceDialogKind,
} from "./workspace-dialog-request"

describe("workspace dialog request", () => {
  it("delivers the requested editor to a listener", () => {
    const seen: WorkspaceDialogKind[] = []
    const stop = onWorkspaceDialogRequest(({ kind }) => seen.push(kind))
    requestWorkspaceDialog("newWorkspace")
    requestWorkspaceDialog("manage")
    stop()
    expect(seen).toEqual(["newWorkspace", "manage"])
  })

  it("carries the workspace a manage request is about, and only for manage", () => {
    const seen: unknown[] = []
    const stop = onWorkspaceDialogRequest((detail) => seen.push(detail))
    requestWorkspaceDialog("manage", { workspaceId: "p1" })
    requestWorkspaceDialog("adopt", { workspaceId: "p1" })
    requestWorkspaceDialog("manage")
    stop()
    expect(seen).toEqual([
      { kind: "manage", workspaceId: "p1" },
      { kind: "adopt" },
      { kind: "manage" },
    ])
  })

  it("stops delivering once unsubscribed", () => {
    const seen: WorkspaceDialogKind[] = []
    const stop = onWorkspaceDialogRequest(({ kind }) => seen.push(kind))
    stop()
    requestWorkspaceDialog("adopt")
    expect(seen).toEqual([])
  })

  /**
   * The seam is a bare `window` event, so anything on the page can dispatch it.
   * A malformed detail must not reach a handler that will index into it.
   */
  it("ignores an event carrying no kind", () => {
    const handler = jest.fn()
    const stop = onWorkspaceDialogRequest(handler)
    window.dispatchEvent(new CustomEvent("cognia:workspace-dialog:request", { detail: {} }))
    window.dispatchEvent(new CustomEvent("cognia:workspace-dialog:request"))
    stop()
    expect(handler).not.toHaveBeenCalled()
  })

  /**
   * The compact shell mounts no dialog host, so a recovery step that asks for
   * an editor there would be a dead click. Surfaces read the presence first.
   */
  it("reports whether a host is listening, and notifies on change", () => {
    const changed = jest.fn()
    const stopWatching = subscribeWorkspaceDialogHost(changed)
    expect(hasWorkspaceDialogHost()).toBe(false)
    const stopFirst = onWorkspaceDialogRequest(() => undefined)
    const stopSecond = onWorkspaceDialogRequest(() => undefined)
    expect(hasWorkspaceDialogHost()).toBe(true)
    stopFirst()
    // A second unsubscribe of the same host must not count twice.
    stopFirst()
    expect(hasWorkspaceDialogHost()).toBe(true)
    stopSecond()
    expect(hasWorkspaceDialogHost()).toBe(false)
    expect(changed).toHaveBeenCalledTimes(4)
    stopWatching()
  })
})
