/**
 * Edit-and-resend of an earlier message, and where the edited text goes.
 *
 * Editing message N replaces it and every turn after it, so nothing changes
 * when the edit is submitted. The `editBranch` overlay first says what the edit
 * replaces, then the user picks:
 *
 * - **fork** (the default): a new session holding the history before message
 *   N opens in a pane of its own and the edit is sent there. This conversation
 *   stays exactly as it is, in its pane, listed in the sidebar and reachable
 *   through `/resume`.
 * - **cut**: message N and everything after it are dropped from this session,
 *   which goes on under the same id with the edit (the behaviour before the
 *   choice existed).
 * - **keep**: back to editing; the edited text returns to the composer.
 *
 * Neither branch reverts files: they stay as the latest turn left them, and
 * `/rewind files` in the original session undoes its changes.
 */
import { createCliTranslator, type CliLocale } from "../i18n"
import { bufferFromText } from "../input/buffer"
import type { Cell, TuiAction } from "../state/types"

/** The overlay's choices in the order it lists them; the first is the default. */
export const EDIT_BRANCH_CHOICES = ["fork", "cut", "keep"] as const
export type EditBranchChoice = (typeof EDIT_BRANCH_CHOICES)[number]

/** An edited earlier message waiting for its choice. */
export interface PendingEdit {
  /** The edited user cell's index in `cells`. */
  target: number
  /** The edited text. */
  text: string
}

type Dispatch = (action: TuiAction) => void

/** The saved-conversation turn of the user cell at `target`, or undefined when it has none. */
function editedTurn(cells: readonly Cell[], target: number): number | undefined {
  const cell = cells[target]
  return cell?.kind === "user" ? cell.turn : undefined
}

/** Drop the pending edit and hand its text back as an ordinary draft. */
function returnDraft(edit: PendingEdit, dispatch: Dispatch): void {
  dispatch({ type: "EDIT_CLEAR" })
  dispatch({ type: "INPUT_SET", buffer: bufferFromText(edit.text) })
}

/**
 * Ask where a submitted edit goes. A message that is no turn of this session's
 * saved conversation (a Host projection's, a turn that failed before it was
 * written) can be neither forked from nor cut back to: say so at once and hand
 * the text back rather than offer two choices that would both be refused.
 */
export function openEditBranch(
  cells: readonly Cell[],
  edit: PendingEdit,
  dispatch: Dispatch,
  locale: CliLocale | undefined
): void {
  if (editedTurn(cells, edit.target) === undefined) {
    const t = createCliTranslator(locale, "cliUiRewind")
    dispatch({ type: "NOTICE", message: t("editUnavailable"), severity: "warn" })
    returnDraft(edit, dispatch)
    return
  }
  dispatch({
    type: "OVERLAY_OPEN",
    overlay: { kind: "editBranch", target: edit.target, text: edit.text, index: 0 },
  })
}

export interface EditBranchDeps {
  /** The cells on screen when the choice was made. */
  cells: readonly Cell[]
  /** The session the edit was made in. */
  sessionId: string
  locale: CliLocale | undefined
  dispatch: Dispatch
  /**
   * Branch `sessionId` into a new session holding its first `keepUserTurns`
   * user turns, open it, and send `prompt` there. Says why when it cannot;
   * returns whether the new session opened.
   */
  fork: (sessionId: string, branch: { keepUserTurns: number; prompt: string }) => boolean
  /**
   * Cut this session back to before the user turn at `cells[index]`. Says why
   * when it cannot; resolves whether it was cut.
   */
  cut: (index: number, cells: Cell[]) => Promise<boolean>
  /** Send `text` as a fresh turn of this session. */
  send: (text: string) => Promise<void>
}

/** Carry out the choice made in the `editBranch` overlay (already closed). */
export async function applyEditBranch(
  choice: EditBranchChoice,
  edit: PendingEdit,
  deps: EditBranchDeps
): Promise<void> {
  const { dispatch } = deps
  if (choice === "keep") {
    // Still editing: the target stays, the text is back in the composer.
    dispatch({ type: "INPUT_SET", buffer: bufferFromText(edit.text) })
    return
  }
  const t = createCliTranslator(deps.locale, "cliUiRewind")
  const turn = editedTurn(deps.cells, edit.target)
  if (turn === undefined) {
    dispatch({ type: "NOTICE", message: t("editUnavailable"), severity: "warn" })
    returnDraft(edit, dispatch)
    return
  }
  if (choice === "fork") {
    if (!deps.fork(deps.sessionId, { keepUserTurns: turn, prompt: edit.text })) {
      returnDraft(edit, dispatch)
      return
    }
    // Seen on coming back to this conversation, which the edit left alone.
    dispatch({ type: "EDIT_CLEAR" })
    dispatch({ type: "NOTICE", message: t("editForked") })
    return
  }
  // Send only once the conversation was really cut there; otherwise the edit
  // would land after the very turn it means to replace.
  if (!(await deps.cut(edit.target, [...deps.cells]))) {
    returnDraft(edit, dispatch)
    return
  }
  dispatch({ type: "NOTICE", message: t("edited") })
  await deps.send(edit.text)
}
