/** @jest-environment jsdom */
import { useChatStore } from "@/stores/chat"
import {
  composerTeamInputsOf,
  useComposerTeamInputsStore,
} from "@/stores/chat/composer-team-inputs-store"
import type { ContextRef } from "@/lib/chat/mentions/types"
import type { ContextSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"
import type { TeamFileRunInput } from "@/types/team-files"
import type { MessageReplyTo } from "@cognia/agent-config-types"

import { captureComposerSubmission, settleComposerSubmission } from "./composer-submission"

const SESSION = "s1"

function fileChip(relPath: string): ContextSelectionRef {
  return {
    kind: "file",
    relPath,
    absolutePath: `/repo/${relPath}`,
    snapshot: `contents of ${relPath}`,
  } as unknown as ContextSelectionRef
}

function cited(id: string): ContextRef {
  return { id, kind: "memory", label: id } as unknown as ContextRef
}

function teamInput(path: string): TeamFileRunInput {
  return {
    workspaceId: "ws",
    workspaceName: "Team",
    entryId: `e-${path}`,
    versionId: `v-${path}`,
    path,
    byteLength: 1,
  } as TeamFileRunInput
}

const replyA = { messageId: "m-a", excerpt: "first" } as unknown as MessageReplyTo
const replyB = { messageId: "m-b", excerpt: "second" } as unknown as MessageReplyTo

beforeEach(() => {
  const chat = useChatStore.getState()
  chat.setReplyTo(null, SESSION)
  chat.clearContextSelections(SESSION)
  for (const ref of captureComposerSubmission(SESSION).citedRefs) {
    chat.removeCitedRef(ref.id, SESSION)
  }
  for (const path of captureComposerSubmission(SESSION).referencedPaths) {
    chat.removeReferencedPath(path.absolute, SESSION)
  }
  useComposerTeamInputsStore.getState().clear(SESSION)
})

describe("captureComposerSubmission", () => {
  it("reads what is staged for the session at the moment of the submit", () => {
    const chat = useChatStore.getState()
    chat.setReplyTo(replyA, SESSION)
    chat.addContextSelection(fileChip("a.ts"), SESSION)
    chat.addCitedRef(cited("mem-1"), SESSION)
    chat.addReferencedPath({ absolute: "/repo/x", relative: "x", isDir: false }, SESSION)
    useComposerTeamInputsStore.getState().add(SESSION, [teamInput("brief.md")])

    const submission = captureComposerSubmission(SESSION)
    // Staged afterwards: not part of this submission (F23).
    chat.setReplyTo(replyB, SESSION)
    chat.addContextSelection(fileChip("b.ts"), SESSION)

    expect(submission.replyTo).toBe(replyA)
    expect(submission.contextSelections).toEqual([fileChip("a.ts")])
    expect(submission.citedRefs.map((ref) => ref.id)).toEqual(["mem-1"])
    expect(submission.referencedPaths.map((path) => path.absolute)).toEqual(["/repo/x"])
    expect(submission.teamFileInputs.map((input) => input.path)).toEqual(["brief.md"])
  })
})

describe("settleComposerSubmission", () => {
  it("unstages what the submission carried and keeps what was staged for the next message (F23)", () => {
    const chat = useChatStore.getState()
    chat.setReplyTo(replyA, SESSION)
    chat.addContextSelection(fileChip("a.ts"), SESSION)
    chat.addCitedRef(cited("mem-1"), SESSION)
    useComposerTeamInputsStore.getState().add(SESSION, [teamInput("brief.md")])
    const submission = captureComposerSubmission(SESSION)

    // While the first message was being delivered the user prepared the next.
    chat.setReplyTo(replyB, SESSION)
    chat.addContextSelection(fileChip("b.ts"), SESSION)
    chat.addCitedRef(cited("mem-2"), SESSION)
    useComposerTeamInputsStore.getState().add(SESSION, [teamInput("notes.md")])

    settleComposerSubmission(SESSION, submission)

    expect(captureComposerSubmission(SESSION)).toMatchObject({
      replyTo: replyB,
      contextSelections: [fileChip("b.ts")],
      citedRefs: [expect.objectContaining({ id: "mem-2" })],
    })
    expect(composerTeamInputsOf(SESSION).map((input) => input.path)).toEqual(["notes.md"])
  })

  // C03: re-picking a reference while the first message was being delivered
  // replaces its chip in place (same identity, newer body). That newer chip was
  // not sent, so settling must not remove it.
  it("keeps a chip re-picked with a newer body while the message was delivered", () => {
    const chat = useChatStore.getState()
    chat.addContextSelection(fileChip("a.ts"), SESSION)
    const submission = captureComposerSubmission(SESSION)
    const newer = {
      ...fileChip("a.ts"),
      snapshot: "contents of a.ts, edited",
    } as ContextSelectionRef
    chat.addContextSelection(newer, SESSION)

    settleComposerSubmission(SESSION, submission)

    expect(captureComposerSubmission(SESSION).contextSelections).toEqual([newer])
  })

  // Being marked stale after it was sent does not make it a different chip.
  it("still unstages a sent chip that was only marked stale meanwhile", () => {
    const chat = useChatStore.getState()
    chat.addContextSelection(fileChip("a.ts"), SESSION)
    const submission = captureComposerSubmission(SESSION)
    const [staged] = captureComposerSubmission(SESSION).contextSelections
    chat.replaceContextSelection(staged!, { ...staged!, stale: true } as never, SESSION)

    settleComposerSubmission(SESSION, submission)

    expect(captureComposerSubmission(SESSION).contextSelections).toEqual([])
  })

  it("clears the reply target it sent when nothing replaced it", () => {
    useChatStore.getState().setReplyTo(replyA, SESSION)
    settleComposerSubmission(SESSION, captureComposerSubmission(SESSION))
    expect(captureComposerSubmission(SESSION).replyTo).toBeNull()
  })

  it("leaves live draft citations and selections untouched when settling an isolated submission (#03)", () => {
    const citation = { kind: "entity" as const, id: "cit-shared", label: "Doc" }
    useChatStore.getState().addCitedRef(citation, SESSION)
    useChatStore.getState().setReplyTo(replyA, SESSION)

    settleComposerSubmission(SESSION, {
      replyTo: replyA,
      contextSelections: [],
      citedRefs: [citation],
      carriedPreambles: [],
      teamFileInputs: [],
      referencedPaths: [],
      webSearchOn: false,
      isolated: true,
    })

    const remaining = captureComposerSubmission(SESSION)
    expect(remaining.citedRefs).toEqual([citation])
    expect(remaining.replyTo).toEqual(replyA)
  })
})
